import { Result } from "better-result";

import { CHAT_SUBAGENT_RUN_RETENTION_MS } from "@/api/db/schema";
import type {
  ClaimedSubagentRun,
  SettledSubagentRunStatus,
  StoredSubagentDocumentScope,
  SubagentRunOwner,
  SubagentRunReads,
} from "@/api/handlers/chat/subagent-runs";
import {
  CHAT_SUBAGENT_RUN_LEASE_MS,
  storedDocumentScopeOf,
} from "@/api/handlers/chat/subagent-runs";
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
  reads: SubagentRunReads;
  transcript: ChatMessage[];
  refBindings: ChatRefBinding[];
  /** Milliseconds on the double's clock: the lease and retention clock. */
  updatedAt: number;
};

type RunStoreDoubleOptions = {
  /**
   * The documents the acting member can open now; every listed id the
   * double is asked about is checked against it.
   */
  readable?: (() => readonly EntityTarget[]) | undefined;
  /** The database's clock, in milliseconds. */
  now?: (() => number) | undefined;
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
  now = () => 0,
}: RunStoreDoubleOptions = {}) => {
  const rows = new Map<SafeId<"chatSubagentRun">, RunStoreDoubleRow>();
  const owned = (runId: SafeId<"chatSubagentRun">, owner: SubagentRunOwner) => {
    const row = rows.get(runId);
    return row !== undefined && sameOwner(row.owner, owner) ? row : undefined;
  };
  const store = {
    start: async ({ owner, effort, modelId, documentScope }) => {
      const run = {
        documentScope: storedDocumentScopeOf(documentScope),
        effort,
        id: createSafeId<"chatSubagentRun">(),
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        modelId,
        reads: { type: "attributed", documentIds: [], workspaceIds: [] },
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
        reads: run.reads,
        transcript: [],
        refBindings: [],
        updatedAt: now(),
      });
      return await Promise.resolve(Result.ok(run));
    },
    peek: async ({ owner, runIds }) =>
      await Promise.resolve(
        Result.ok(
          new Map(
            runIds.flatMap((runId) => {
              const row = owned(runId, owner);
              return row === undefined
                ? []
                : [[runId, { effort: row.effort, modelId: row.modelId }]];
            }),
          ),
        ),
      ),
    claim: async ({ owner, runId }) => {
      const row = owned(runId, owner);
      if (row === undefined) {
        return await Promise.resolve(Result.ok({ type: "not_found" } as const));
      }
      if (now() > row.updatedAt + CHAT_SUBAGENT_RUN_RETENTION_MS) {
        return Result.ok({ type: "expired" } as const);
      }
      if (
        row.status === "running" &&
        now() <= row.updatedAt + CHAT_SUBAGENT_RUN_LEASE_MS
      ) {
        return Result.ok({ type: "busy" } as const);
      }
      const leaseToken = createSafeId<"chatSubagentRunLease">();
      rows.set(runId, {
        ...row,
        status: "running",
        leaseToken,
        updatedAt: now(),
      });
      return Result.ok({
        type: "claimed",
        run: {
          documentScope: row.documentScope,
          effort: row.effort,
          id: runId,
          leaseToken,
          modelId: row.modelId,
          reads: row.reads,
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
      reads,
      transcript,
      refRegistry,
    }) => {
      const row = owned(run.id, owner);
      if (row?.status !== "running" || row.leaseToken !== run.leaseToken) {
        return await Promise.resolve(Result.ok(false));
      }
      rows.set(run.id, {
        ...row,
        status,
        documentScope,
        reads,
        transcript: [...transcript],
        refBindings: refRegistry.collectRefBindings({ values: transcript }),
        updatedAt: now(),
      });
      return Result.ok(true);
    },
    release: async ({ owner, run, status }) => {
      const row = owned(run.id, owner);
      if (row?.status !== "running" || row.leaseToken !== run.leaseToken) {
        return await Promise.resolve(Result.ok(false));
      }
      rows.set(run.id, { ...row, status, updatedAt: now() });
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
