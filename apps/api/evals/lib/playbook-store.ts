/**
 * An in-memory organization for the two playbook evals: the smallest
 * `McpRequestResources` the production `list_playbooks` and `save_playbook`
 * handlers run over. The eval calls `handleMcpToolCall`, so the schema parse,
 * the lenient value readers, the merge, the shared create and update paths,
 * and the error envelope are all production code; only the rows live here.
 */

import { panic } from "better-result";

import { maxOf } from "@stll/collections";

import { agentSkills, entities, playbookDefinitions } from "@/api/db/schema";
import {
  ORG_AI_CONFIG_STATUS,
  resolvePromptCachingPreference,
} from "@/api/lib/ai-config-loader-core";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import type { ReadablePositionSource } from "@/api/lib/workflow/playbook-position-sources";
import type {
  PlaybookPositions,
  PlaybookScope,
} from "@/api/lib/workflow/playbook-positions";
import type { McpRequestResources } from "@/api/mcp/context";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

export type StoredPlaybook = {
  id: string;
  name: string;
  description: string | null;
  scope: PlaybookScope | null;
  positions: PlaybookPositions;
  status: "draft" | "approved";
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type PlaybookStore = {
  context: McpRequestResources;
  playbooks: () => readonly StoredPlaybook[];
  /**
   * Move a playbook's `updatedAt` forward, as a person saving in the editor
   * would: the next save carrying the older token is a conflict.
   */
  touch: (playbookId: string) => void;
};

const STORE_EPOCH = new Date("2026-09-01T00:00:00.000Z");

const playbookIdOf = (where: unknown): string | undefined => {
  if (typeof where !== "object" || where === null || !("id" in where)) {
    return undefined;
  }
  const { id } = where;
  if (typeof id !== "object" || id === null || !("eq" in id)) {
    return undefined;
  }
  return typeof id.eq === "string" ? id.eq : undefined;
};

type CreatePlaybookStoreOptions = {
  seed: readonly StoredPlaybook[];
  /**
   * The organization's documents, as the user's scoped connection would
   * return them before the matter filter.
   */
  documents: readonly ReadablePositionSource[];
  /**
   * The matters the user can access: the request context's scope, and the
   * matter filter the source lookup applies to `documents`.
   */
  accessibleMatterIds: readonly SafeId<"workspace">[];
};

export const createPlaybookStore = ({
  seed,
  documents,
  accessibleMatterIds,
}: CreatePlaybookStoreOptions): PlaybookStore => {
  const accessible = new Set<string>(accessibleMatterIds);
  // What production's `readablePositionSources` returns: a document is
  // readable only in a matter the caller can access.
  const readableDocuments = documents.filter(({ workspaceId }) =>
    accessible.has(workspaceId),
  );
  const rows = new Map(seed.map((row) => [row.id, structuredClone(row)]));
  // Strictly increasing, so two writes in one millisecond still differ.
  let clock = maxOf([
    STORE_EPOCH.getTime(),
    ...seed.map((row) => row.updatedAt.getTime()),
  ]);
  const tick = () => {
    clock += 1000;
    return new Date(clock);
  };
  // The update path names its row in a drizzle condition this fake cannot
  // read. Every write is preceded by the handler's own detail read, whose
  // relational `where` it can, so the write addresses the row last read.
  let lastReadId: string | undefined;
  const lastRead = () =>
    lastReadId === undefined ? undefined : rows.get(lastReadId);

  const tx = {
    $count: () => rows.size,
    query: {
      playbookDefinitions: {
        findFirst: ({ where }: { where: unknown }) => {
          lastReadId = playbookIdOf(where);
          return lastRead();
        },
      },
      // Every eval scenario leaves `scope.document_type_key` unset.
      documentTypes: { findFirst: () => undefined },
    },
    select: () => ({
      from: (table: unknown) => {
        if (table === agentSkills) {
          // The organization's own skills (`findInstalledSkills`): it has
          // none, so the shipped playbook-builder skill is the one a run loads.
          return { where: () => ({ limit: () => [] }) };
        }
        if (table === entities) {
          // The scoped source lookup (`readablePositionSources`). This fake
          // cannot read the drizzle id filter, so it answers every document
          // in an accessible matter; each caller matches the rows to the
          // `workspaceId:entityId` keys it asked for.
          return {
            innerJoin: () => ({
              where: () => ({ limit: () => [...readableDocuments] }),
            }),
          };
        }
        if (table !== playbookDefinitions) {
          return panic(
            "the eval store answers selects on playbook definitions, agent skills, and entities only",
          );
        }
        const source = {
          // The listing joins each playbook's last editor; the eval's
          // playbooks name none.
          leftJoin: () => source,
          where: () => ({
            for: () => {
              const row = lastRead();
              return row === undefined ? [] : [{ updatedAt: row.updatedAt }];
            },
            orderBy: () => ({
              limit: () =>
                [...rows.values()].map((row) => ({
                  ...row,
                  updatedById: null,
                  updatedByName: null,
                  updatedByImage: null,
                })),
            }),
          }),
        };
        return source;
      },
    }),
    insert: () => ({
      values: (values: {
        id: string;
        name: string;
        description: string | null;
        scope: PlaybookScope | null;
        positions: PlaybookPositions;
      }) => ({
        returning: () => {
          const now = tick();
          rows.set(values.id, {
            ...values,
            status: "draft",
            approvedAt: null,
            createdAt: now,
            updatedAt: now,
          });
          return [{ id: values.id }];
        },
      }),
    }),
    update: () => ({
      set: (values: Partial<StoredPlaybook>) => ({
        where: () => ({
          returning: () => {
            const row = lastRead();
            if (row === undefined) {
              return [];
            }
            const updatedAt = tick();
            rows.set(row.id, { ...row, ...values, updatedAt });
            return [{ updatedAt }];
          },
        }),
      }),
    }),
  };

  const scopedDb: McpRequestResources["scopedDb"] = async (run) =>
    await run(transactionDouble(tx));

  return {
    context: {
      accessibleWorkspaceIds: [...accessibleMatterIds],
      accessibleWorkspaceIdSet: accessible,
      accessibleWorkspaceStatusById: new Map(
        accessibleMatterIds.map((id) => [id, "active"]),
      ),
      accessibleWorkspaces: [],
      grantedScopes: [],
      memberRole: "owner",
      organizationId: mintAuthProviderId<"organization">(),
      recordAuditEvent: asTestRaw<AuditRecorder>(() => undefined),
      testDependencies: {
        // The tool-contract eval has no organization provider and does not
        // admit instance model work, so saves skip automatic ask derivation.
        loadOrgSettingsForAuth: async () =>
          await Promise.resolve({
            desktopAIActions: "off",
            lawSuggestions: "off",
            orgAIConfig: null,
            orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ownKeyRequired,
            managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
            promptCachingEnabled: resolvePromptCachingPreference(undefined),
          }),
      },
      safeDb: toSafeDbMock(scopedDb),
      scopedDb,
      userEmail: "playbook-eval@example.test",
      userId: toSafeId<"user">("user_eval"),
    },
    playbooks: () => [...rows.values()],
    touch: (playbookId) => {
      const row = rows.get(playbookId);
      if (row !== undefined) {
        rows.set(playbookId, { ...row, updatedAt: tick() });
      }
    },
  };
};
