import { Result } from "better-result";

import type {
  ClaimedSubagentRun,
  SettledSubagentRunStatus,
  StoredSubagentDocumentScope,
  SubagentRunOwner,
} from "@/api/handlers/chat/subagent-runs";
import { storedDocumentScopeOf } from "@/api/handlers/chat/subagent-runs";
import type { SubagentRunStore } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { EntityTarget } from "@/api/lib/chat/ref-registry";
import type { ChatRefBinding } from "@/api/lib/chat/ref-token";

/** One run as the double keeps it: what the table row holds. */
export type RunStoreDoubleRow = {
  owner: SubagentRunOwner;
  status: "running" | SettledSubagentRunStatus;
  leaseToken: SafeId<"chatSubagentRunLease">;
  effort: ClaimedSubagentRun["effort"];
  modelId: string | null;
  documentScope: StoredSubagentDocumentScope;
  transcript: ChatMessage[];
  refBindings: ChatRefBinding[];
};

type RunStoreDoubleOptions = {
  /**
   * The documents the acting member can open now; every listed id the
   * double is asked about is checked against it.
   */
  readable?: (() => readonly EntityTarget[]) | undefined;
};

const sameOwner = (left: SubagentRunOwner, right: SubagentRunOwner) =>
  left.organizationId === right.organizationId &&
  left.userId === right.userId &&
  left.threadId === right.threadId;

/**
 * The run store over a map, with the table's owner, lease and fence rules,
 * for tool tests that do not need the database. The database store itself
 * is tested in `subagent-runs.db.test.ts`.
 */
export const createRunStoreDouble = ({
  readable = () => [],
}: RunStoreDoubleOptions = {}) => {
  const rows = new Map<SafeId<"chatSubagentRun">, RunStoreDoubleRow>();
  const store = {
    start: async ({ owner, effort, modelId, documentScope }) => {
      const run = {
        documentScope: storedDocumentScopeOf(documentScope),
        effort,
        id: createSafeId<"chatSubagentRun">(),
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        modelId,
        refBindings: [],
        transcript: [],
      } satisfies ClaimedSubagentRun;
      rows.set(run.id, {
        owner,
        status: "running",
        leaseToken: run.leaseToken,
        effort,
        modelId,
        documentScope: run.documentScope,
        transcript: [],
        refBindings: [],
      });
      return await Promise.resolve(Result.ok(run));
    },
    claim: async ({ owner, runId }) => {
      const row = rows.get(runId);
      if (row === undefined || !sameOwner(row.owner, owner)) {
        return await Promise.resolve(Result.ok({ type: "not_found" } as const));
      }
      if (row.status === "running") {
        return Result.ok({ type: "busy" } as const);
      }
      const leaseToken = createSafeId<"chatSubagentRunLease">();
      rows.set(runId, { ...row, status: "running", leaseToken });
      return Result.ok({
        type: "claimed",
        run: {
          documentScope: row.documentScope,
          effort: row.effort,
          id: runId,
          leaseToken,
          modelId: row.modelId,
          refBindings: row.refBindings,
          transcript: row.transcript,
        },
      } as const);
    },
    settle: async ({
      owner,
      run,
      status,
      documentScope,
      transcript,
      refRegistry,
    }) => {
      const row = rows.get(run.id);
      if (
        row === undefined ||
        !sameOwner(row.owner, owner) ||
        row.status !== "running" ||
        row.leaseToken !== run.leaseToken
      ) {
        return await Promise.resolve(Result.ok(false));
      }
      rows.set(run.id, {
        ...row,
        status,
        documentScope,
        transcript: [...transcript],
        refBindings: refRegistry.collectRefBindings({ values: transcript }),
      });
      return Result.ok(true);
    },
    readableDocuments: async ({ documentIds, workspaceIds }) => {
      const open = readable();
      return await Promise.resolve(
        Result.ok(
          documentIds.flatMap((id) =>
            open.filter(
              (target) =>
                target.entityId === id &&
                workspaceIds.includes(target.workspaceId),
            ),
          ),
        ),
      );
    },
  } satisfies SubagentRunStore;
  return { store, rows };
};
