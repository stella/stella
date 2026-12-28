// The durable record of a delegated subagent run: who started it, in which
// chat, with which effort and documents, and its transcript, so a later
// `spawn_subagents` call of the same chat by the same member continues it.
// Every read and write goes through the caller's RLS-scoped handle; the
// query-level owner and thread filters repeat what the policy enforces.

import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { SubagentEffort } from "@stll/api-contract/spawn-subagents";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatSubagentRuns,
  entities,
} from "@/api/db/schema";
import type { StoredChatSubagentRunMessage } from "@/api/db/schema";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  isChatPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { CHAT_METERED_PROVIDER_TIMEOUT_MS } from "@/api/handlers/chat/chat-turn-persistence";
import type { SubagentDocumentScope } from "@/api/handlers/chat/tools/subagent-document-scope";
import type { SubagentReadSink } from "@/api/handlers/chat/tools/subagent-read-attribution";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createChatRefRegistry,
  rebindChatRefTokensInValue,
} from "@/api/lib/chat/ref-registry";
import type {
  ChatRefRegistry,
  EntityTarget,
} from "@/api/lib/chat/ref-registry";
import type { ChatRefBinding } from "@/api/lib/chat/ref-token";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import { lockChatThreadAgainstDeletionOnTx } from "@/api/lib/db/aggregate-lock";
import { CHAT_SUBAGENT_RUN_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionBatch } from "@/api/lib/db/transitions";
import { brandPersistedChatMessageId } from "@/api/lib/safe-id-boundaries";

/**
 * A `running` run whose turn died (a crashed task) is claimable again after
 * this long: no turn's provider calls outlive `CHAT_METERED_PROVIDER_TIMEOUT_MS`,
 * and the second interval covers its preflight and settlement.
 */
export const CHAT_SUBAGENT_RUN_LEASE_MS = 2 * CHAT_METERED_PROVIDER_TIMEOUT_MS;

export const CHAT_SUBAGENT_RUN_STATUS = {
  running: "running",
  completed: "completed",
  needsInput: "needs_input",
  budgetExhausted: "budget_exhausted",
  failed: "failed",
} as const;

export type SettledSubagentRunStatus = Exclude<
  (typeof CHAT_SUBAGENT_RUN_STATUS)[keyof typeof CHAT_SUBAGENT_RUN_STATUS],
  "running"
>;

/**
 * A run's stored document scope: the ids it was given, before this turn
 * checks which its member can still open (`readableSubagentDocuments`).
 */
export type StoredSubagentDocumentScope =
  | { type: "all" }
  | { type: "listed"; documentIds: readonly SafeId<"entity">[] };

/**
 * What a run read over all its turns (`subagent-read-attribution.ts`):
 * the documents a tool showed its model and the matters it read, each read
 * document's own matter included; or `unattributable` once a tool showed it
 * something no ref names, which no later turn undoes.
 */
export type SubagentRunReads =
  | {
      type: "attributed";
      documentIds: readonly SafeId<"entity">[];
      workspaceIds: readonly SafeId<"workspace">[];
    }
  | { type: "unattributable" };

const NO_SUBAGENT_READS = {
  type: "attributed",
  documentIds: [],
  workspaceIds: [],
} as const satisfies SubagentRunReads;

/** A run's reads, and the reads its current turn adds as they happen. */
export type SubagentReadLedger = SubagentReadSink & {
  reads: () => SubagentRunReads;
};

export const createSubagentReadLedger = (
  stored: SubagentRunReads,
): SubagentReadLedger => {
  let attributed = stored.type === "attributed";
  const documentIds = new Set(
    stored.type === "attributed" ? stored.documentIds : [],
  );
  const workspaceIds = new Set(
    stored.type === "attributed" ? stored.workspaceIds : [],
  );
  return {
    observe: (read) => {
      switch (read.kind) {
        case "entity":
          documentIds.add(read.target.entityId);
          workspaceIds.add(read.target.workspaceId);
          return;
        case "matter":
          workspaceIds.add(read.workspaceId);
          return;
        default:
          read satisfies never;
          panic(`Unhandled read: ${String(read)}`);
      }
    },
    markUnattributable: () => {
      attributed = false;
    },
    reads: () =>
      attributed
        ? {
            type: "attributed",
            documentIds: [...documentIds],
            workspaceIds: [...workspaceIds],
          }
        : { type: "unattributable" },
  };
};

const readColumnsOf = (reads: SubagentRunReads) => {
  switch (reads.type) {
    case "attributed":
      return {
        readAttribution: "attributed" as const,
        readDocumentIds: [...reads.documentIds],
        readWorkspaceIds: [...reads.workspaceIds],
      };
    case "unattributable":
      return {
        readAttribution: "unattributable" as const,
        readDocumentIds: [],
        readWorkspaceIds: [],
      };
    default:
      reads satisfies never;
      return panic(`Unhandled reads: ${String(reads)}`);
  }
};

const readsOf = (row: {
  readAttribution: "attributed" | "unattributable";
  readDocumentIds: readonly SafeId<"entity">[];
  readWorkspaceIds: readonly SafeId<"workspace">[];
}): SubagentRunReads => {
  switch (row.readAttribution) {
    case "attributed":
      return {
        type: "attributed",
        documentIds: row.readDocumentIds,
        workspaceIds: row.readWorkspaceIds,
      };
    case "unattributable":
      return { type: "unattributable" };
    default:
      row.readAttribution satisfies never;
      return panic(
        `Unhandled read attribution: ${String(row.readAttribution)}`,
      );
  }
};

/** Who is acting, in which chat: the only identity that may touch a run. */
export type SubagentRunOwner = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/** A run this turn holds: `leaseToken` fences its settlement. */
export type ClaimedSubagentRun = {
  documentScope: StoredSubagentDocumentScope;
  effort: SubagentEffort;
  id: SafeId<"chatSubagentRun">;
  leaseToken: SafeId<"chatSubagentRunLease">;
  modelId: string | null;
  reads: SubagentRunReads;
  /** What each chat ref in `transcript` named when it was stored. */
  refBindings: ChatRefBinding[];
  transcript: ChatMessage[];
};

const documentScopeOf = (row: {
  documentIds: readonly SafeId<"entity">[];
  documentScope: "all" | "listed";
}): StoredSubagentDocumentScope => {
  switch (row.documentScope) {
    case "all":
      return { type: "all" };
    case "listed":
      return { type: "listed", documentIds: row.documentIds };
    default:
      row.documentScope satisfies never;
      return panic(`Unhandled document scope: ${String(row.documentScope)}`);
  }
};

/** A scope as stored: the ids of the documents it was checked to hold. */
export const storedDocumentScopeOf = (
  scope: SubagentDocumentScope,
): StoredSubagentDocumentScope => {
  switch (scope.type) {
    case "all":
      return { type: "all" };
    case "listed":
      return {
        type: "listed",
        documentIds: scope.documents.map(({ entityId }) => entityId),
      };
    default:
      scope satisfies never;
      return panic(`Unhandled document scope: ${String(scope)}`);
  }
};

const documentColumnsOf = (scope: StoredSubagentDocumentScope) => {
  switch (scope.type) {
    case "all":
      return { documentScope: "all" as const, documentIds: [] };
    case "listed":
      return {
        documentScope: "listed" as const,
        documentIds: [...scope.documentIds],
      };
    default:
      scope satisfies never;
      return panic(`Unhandled document scope: ${String(scope)}`);
  }
};

const storedMessageOf = (
  message: ChatMessage,
): StoredChatSubagentRunMessage => {
  const persistable = toPersistableChatMessage({
    id: brandPersistedChatMessageId(message.id),
    role: message.role,
    parts: message.parts,
  });
  return {
    id: persistable.id,
    role: persistable.role,
    content: chatMessageContentFromMessage(persistable),
  };
};

const transcriptOf = (stored: StoredChatSubagentRunMessage[]): ChatMessage[] =>
  stored.map((message) => {
    const { id, role, parts } = chatMessageFromPersisted(message);
    return { id, role, parts };
  });

type StartSubagentRunArgs = {
  safeDb: SafeDb;
  owner: SubagentRunOwner;
  workspaceId: SafeId<"workspace"> | null;
  effort: SubagentEffort;
  modelId: string | null;
  documentScope: SubagentDocumentScope;
};

/** Record a new run, held by this turn until it settles. */
export const startSubagentRun = async ({
  safeDb,
  owner,
  workspaceId,
  effort,
  modelId,
  documentScope,
}: StartSubagentRunArgs): Promise<Result<ClaimedSubagentRun, SafeDbError>> => {
  const run = {
    documentScope: storedDocumentScopeOf(documentScope),
    effort,
    id: createSafeId<"chatSubagentRun">(),
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    modelId,
    reads: NO_SUBAGENT_READS,
    refBindings: [],
    transcript: [],
  } satisfies ClaimedSubagentRun;
  const inserted = await safeDb(async (tx) => {
    // audit: skip - the chat's own spawn_subagents tool call records the run it starts.
    await tx.insert(chatSubagentRuns).values({
      id: run.id,
      organizationId: owner.organizationId,
      userId: owner.userId,
      threadId: owner.threadId,
      workspaceId,
      effort,
      modelId,
      status: CHAT_SUBAGENT_RUN_STATUS.running,
      leaseToken: run.leaseToken,
      ...documentColumnsOf(run.documentScope),
      transcript: [],
    });
  });
  return inserted.map(() => run);
};

/** Why a run could not be claimed for a continuation. */
export type SubagentRunClaimRefusal =
  { type: "not_found" } | { type: "busy" } | { type: "expired" };

type ClaimSubagentRunArgs = {
  safeDb: SafeDb;
  owner: SubagentRunOwner;
  runId: SafeId<"chatSubagentRun">;
};

/** The run's own row of this member in this chat; the policy repeats it. */
const ownedRunPredicate = (owner: SubagentRunOwner): SQL =>
  sql`${chatSubagentRuns.organizationId} = ${owner.organizationId} AND ${chatSubagentRuns.userId} = ${owner.userId} AND ${chatSubagentRuns.threadId} = ${owner.threadId}`;

/** Settled, or `running` under a claimant whose lease lapsed. */
const claimablePredicate = sql`(${chatSubagentRuns.status} <> ${CHAT_SUBAGENT_RUN_STATUS.running} OR ${chatSubagentRuns.updatedAt} < now() - make_interval(secs => ${CHAT_SUBAGENT_RUN_LEASE_MS / 1000}))`;

/**
 * Untouched past its retention: the sweep deletes it on its next pass, so a
 * continuation must not revive it in between.
 */
const expiredPredicate = sql<boolean>`${chatSubagentRuns.updatedAt} < now() - make_interval(secs => ${CHAT_SUBAGENT_RUN_RETENTION_MS / 1000})`;

/**
 * Take an earlier run of this member's chat for a continuation. A run of
 * another member or another chat reads as `not_found` (the policy hides it
 * and the filters repeat that); one another turn still drives reads as
 * `busy` until its lease lapses; one untouched past its retention reads as
 * `expired`. A retention delete racing the claim leaves `not_found`, never
 * `busy`.
 */
export const claimSubagentRun = async ({
  safeDb,
  owner,
  runId,
}: ClaimSubagentRunArgs): Promise<
  Result<
    { type: "claimed"; run: ClaimedSubagentRun } | SubagentRunClaimRefusal,
    SafeDbError
  >
> =>
  await safeDb(async (tx) => {
    const row = (
      await tx
        .select()
        .from(chatSubagentRuns)
        .where(and(eq(chatSubagentRuns.id, runId), ownedRunPredicate(owner)))
        .limit(1)
    ).at(0);
    if (row === undefined) {
      return { type: "not_found" } as const;
    }
    const leaseToken = createSafeId<"chatSubagentRunLease">();
    const moved = await transitionBatch({
      tx,
      spec: CHAT_SUBAGENT_RUN_TRANSITIONS,
      ids: [row.id],
      options: {
        from: [row.status],
        to: CHAT_SUBAGENT_RUN_STATUS.running,
        fence: row.leaseToken,
        nextFence: leaseToken,
        guard: sql`${ownedRunPredicate(owner)} AND ${claimablePredicate} AND NOT ${expiredPredicate}`,
        set: { updatedAt: sql`clock_timestamp()` },
      },
      // The chat's own tool-call part records the continuation.
      recordTransitionAuditEvent: () => undefined,
    });
    if (moved.length === 0) {
      // The update waited on any delete of the row in flight; this read
      // sees it committed, so a swept run is gone rather than busy.
      const remaining = (
        await tx
          .select({ expired: expiredPredicate })
          .from(chatSubagentRuns)
          .where(and(eq(chatSubagentRuns.id, runId), ownedRunPredicate(owner)))
          .limit(1)
      ).at(0);
      if (remaining === undefined) {
        return { type: "not_found" } as const;
      }
      return remaining.expired
        ? ({ type: "expired" } as const)
        : ({ type: "busy" } as const);
    }
    // A run replays what its tools read: a case-law decision withdrawn since
    // reads back as the chat reads it, as its marker.
    const { projection, subjectByThread } = await readChatCopyProjection({
      tx,
      threadIds: [owner.threadId],
      values: row.transcript,
    });
    const subjectDecisionId = subjectByThread.get(owner.threadId);
    return {
      type: "claimed",
      run: {
        documentScope: documentScopeOf(row),
        effort: row.effort,
        id: row.id,
        leaseToken,
        modelId: row.modelId,
        reads: readsOf(row),
        refBindings: row.refBindings,
        transcript: transcriptOf(
          row.transcript.map((message) =>
            projection.chat(message, subjectDecisionId),
          ),
        ),
      },
    } as const;
  });

type SettleSubagentRunArgs = {
  safeDb: SafeDb;
  owner: SubagentRunOwner;
  run: Pick<ClaimedSubagentRun, "id" | "leaseToken">;
  status: SettledSubagentRunStatus;
  documentScope: StoredSubagentDocumentScope;
  /** Everything the run read, earlier turns included. */
  reads: SubagentRunReads;
  transcript: readonly ChatMessage[];
  refRegistry: Pick<ChatRefRegistry, "collectRefBindings">;
};

/**
 * Store how a run this turn holds ended. Fenced on the claim's lease
 * token: a turn whose lease lapsed and was taken over writes nothing
 * (`false`). Nor does one whose chat is gone, or no longer its member's to
 * write. The chat's row comes first: what the run read decides whether a
 * legal hold keeps the chat, and a deletion settles that under the row.
 */
export const settleSubagentRun = async ({
  safeDb,
  owner,
  run,
  status,
  documentScope,
  reads,
  transcript,
  refRegistry,
}: SettleSubagentRunArgs): Promise<Result<boolean, SafeDbError>> =>
  (
    await safeDb(async (tx) => {
      const { threadId } = owner;
      if (!(await lockChatThreadAgainstDeletionOnTx({ threadId, tx }))) {
        return [];
      }
      return await transitionBatch({
        tx,
        spec: CHAT_SUBAGENT_RUN_TRANSITIONS,
        ids: [run.id],
        options: {
          from: [CHAT_SUBAGENT_RUN_STATUS.running],
          to: status,
          fence: run.leaseToken,
          guard: ownedRunPredicate(owner),
          set: {
            ...documentColumnsOf(documentScope),
            ...readColumnsOf(reads),
            transcript: transcript.map(storedMessageOf),
            refBindings: refRegistry.collectRefBindings({
              values: transcript,
            }),
            updatedAt: sql`clock_timestamp()`,
          },
        },
        // The chat's own tool-result part records how the run ended.
        recordTransitionAuditEvent: () => undefined,
      });
    })
  ).map((moved) => moved.length === 1);

type ReleaseSubagentRunArgs = Pick<
  SettleSubagentRunArgs,
  "safeDb" | "owner" | "run" | "status"
>;

/**
 * Let go of a run this turn claimed but did not run: its scope, reads,
 * transcript and ref bindings stay as stored. Fenced like a settlement.
 */
export const releaseSubagentRun = async ({
  safeDb,
  owner,
  run,
  status,
}: ReleaseSubagentRunArgs): Promise<Result<boolean, SafeDbError>> =>
  (
    await safeDb(
      async (tx) =>
        await transitionBatch({
          tx,
          spec: CHAT_SUBAGENT_RUN_TRANSITIONS,
          ids: [run.id],
          options: {
            from: [CHAT_SUBAGENT_RUN_STATUS.running],
            to: status,
            fence: run.leaseToken,
            guard: ownedRunPredicate(owner),
            set: { updatedAt: sql`clock_timestamp()` },
          },
          // The chat's own tool-result part records the refusal.
          recordTransitionAuditEvent: () => undefined,
        }),
    )
  ).map((moved) => moved.length === 1);

type PeekSubagentRunsArgs = {
  safeDb: SafeDb;
  owner: SubagentRunOwner;
  runIds: readonly SafeId<"chatSubagentRun">[];
};

/** What a run runs on: fixed when it starts, kept by every continuation. */
export type SubagentRunModel = Pick<ClaimedSubagentRun, "effort" | "modelId">;

/**
 * The effort and model of this member's runs in this chat, without claiming
 * them, so a batch is priced before it holds anything. A run it cannot see
 * is left out; claiming it later refuses it.
 */
export const peekSubagentRuns = async ({
  safeDb,
  owner,
  runIds,
}: PeekSubagentRunsArgs): Promise<
  Result<ReadonlyMap<SafeId<"chatSubagentRun">, SubagentRunModel>, SafeDbError>
> => {
  if (runIds.length === 0) {
    return Result.ok(new Map());
  }
  const rows = await safeDb(
    async (tx) =>
      await tx
        .select({
          id: chatSubagentRuns.id,
          effort: chatSubagentRuns.effort,
          modelId: chatSubagentRuns.modelId,
        })
        .from(chatSubagentRuns)
        .where(
          and(
            inArray(chatSubagentRuns.id, [...runIds]),
            ownedRunPredicate(owner),
          ),
        ),
  );
  return rows.map(
    (found) =>
      new Map(
        found.map(({ id, effort, modelId }) => [id, { effort, modelId }]),
      ),
  );
};

type ReadableDocumentsArgs = {
  safeDb: SafeDb;
  documentIds: readonly SafeId<"entity">[];
  /** The turn's authorized tool workspaces: the parent's own read set. */
  workspaceIds: readonly SafeId<"workspace">[];
};

/**
 * The listed documents the acting member can open now, in the listed order:
 * a document in a matter outside the turn's authorized set, or one RLS hides
 * from them, is left out. Never more than the parent can read.
 */
export const readableSubagentDocuments = async ({
  safeDb,
  documentIds,
  workspaceIds,
}: ReadableDocumentsArgs): Promise<Result<EntityTarget[], SafeDbError>> => {
  if (documentIds.length === 0 || workspaceIds.length === 0) {
    return Result.ok([]);
  }
  const rows = await safeDb(
    async (tx) =>
      await tx
        .select({ entityId: entities.id, workspaceId: entities.workspaceId })
        .from(entities)
        .where(
          and(
            inArray(entities.id, [...documentIds]),
            inArray(entities.workspaceId, [...workspaceIds]),
          ),
        ),
  );
  return rows.map((found) => {
    const readable = new Map(found.map((row) => [row.entityId, row]));
    return documentIds.flatMap((id) => {
      const target = readable.get(id);
      return target === undefined ? [] : [target];
    });
  });
};

type RebindTranscriptArgs = {
  transcript: readonly ChatMessage[];
  refBindings: readonly ChatRefBinding[];
  refRegistry: ChatRefRegistry;
};

/**
 * A stored transcript as this turn's model reads it: each chat ref the run
 * was shown is spelled as this turn's registry names the same target, so a
 * ref minted in an earlier turn never reads as another document here.
 */
export const rebindSubagentTranscript = ({
  transcript,
  refBindings,
  refRegistry,
}: RebindTranscriptArgs): ChatMessage[] => {
  const from = createChatRefRegistry(refBindings);
  return transcript.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      const rebound = rebindChatRefTokensInValue({
        from,
        to: refRegistry,
        value: part,
      });
      // Only strings change, so a part stays the part it was.
      return isChatPart(rebound)
        ? rebound
        : panic("Rebinding refs changed a transcript part's shape");
    }),
  }));
};
