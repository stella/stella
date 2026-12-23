import { panic } from "better-result";
import { and, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { documentProcessingRuns, entities } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { defineTransitions, transition } from "@/api/lib/db/transitions";
import { DOCUMENT_PROCESSING_MAX_ATTEMPTS } from "@/api/lib/document-processing-contract";

export { DOCUMENT_PROCESSING_MAX_ATTEMPTS } from "@/api/lib/document-processing-contract";

export const documentProcessingRetryDelayMs = (attemptCount: number): number =>
  backoffDelay(Math.max(0, attemptCount - 1), {
    baseMs: 30_000,
    maxMs: 30 * 60 * 1000,
  });

export const shouldRetryDocumentProcessing = (
  attemptCount: number,
  retryable: boolean,
) => retryable && attemptCount < DOCUMENT_PROCESSING_MAX_ATTEMPTS;

type ClaimDocumentProcessingAttemptOptions = {
  database: Transaction;
  runId: SafeId<"documentProcessingRun">;
  claimToken: string;
  now: Date;
  /** The kinds the claiming worker takes; a run of any other kind stays queued. */
  kinds: readonly (typeof documentProcessingRuns.$inferSelect)["kind"][];
};

export const DOCUMENT_PROCESSING_RETRY_TRANSITIONS = defineTransitions(
  documentProcessingRuns,
  {
    queued: ["running", "cancelled", "failed"],
    running: ["failed", "succeeded", "queued", "cancelled"],
    failed: ["queued"],
    succeeded: ["queued"],
    cancelled: ["queued"],
  },
  { terminal: [] },
);

type RunId = SafeId<"documentProcessingRun">;

const readRunDocument = async (tx: Transaction, runId: RunId) => {
  const [run] = await tx
    .select({
      entityId: documentProcessingRuns.entityId,
      workspaceId: documentProcessingRuns.workspaceId,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.id, runId))
    .limit(1);
  return run ?? null;
};

/**
 * Lock order: a document, then its versions, then its runs. Take this lock
 * before writing a version or a run, also when the write itself needs nothing
 * from the document: the trigger `entity_feature_gate_write` share-locks the
 * document inside every such write. A writer that starts with the version or
 * the run holds it while it waits for the document, against a dispatch or a
 * deletion that holds the document and waits for that row.
 *
 * Null when the run or its document is gone.
 */
export const lockRunDocument = async (tx: Transaction, runId: RunId) => {
  const run = await readRunDocument(tx, runId);
  if (run === null) {
    return null;
  }
  const document = await withAggregateRowQuery({
    tx,
    aggregate: "entity",
    id: { id: run.entityId, workspaceId: run.workspaceId },
    mode: "share",
    select: (lockTx) =>
      lockTx
        .select({ id: entities.id, workspaceId: entities.workspaceId })
        .from(entities),
  });
  return document.status === "locked" ? run : null;
};

type FailExhaustedQueuedRunOptions = {
  database: { transaction: ScopedDb };
  runId: RunId;
  now: Date;
};

/** Recheck the budget under the claim lock so a manual retry can reset it first. */
export const failExhaustedQueuedRun = async ({
  database,
  runId,
  now,
}: FailExhaustedQueuedRunOptions) =>
  await withAggregateTransaction(database, async (tx) => {
    const context = await lockRunDocument(tx, runId);
    if (context === null) {
      return null;
    }
    const locked = await withAggregateRowQuery({
      tx,
      aggregate: "processingClaim",
      id: { id: runId, workspaceId: context.workspaceId },
      mode: "update",
      select: (queryTx) => queryTx.select().from(documentProcessingRuns),
      where:
        and(
          eq(documentProcessingRuns.status, "queued"),
          gte(
            documentProcessingRuns.attemptCount,
            DOCUMENT_PROCESSING_MAX_ATTEMPTS,
          ),
        ) ?? panic("Missing exhausted document processing predicate"),
    });
    const owned = locked.rows.at(0);
    if (!owned) {
      return null;
    }
    const errorCode = owned.errorCode ?? "worker_lease_expired";
    const errorMessage =
      owned.errorMessage ?? "Document processing retry budget exhausted";
    const changed = await transition({
      tx,
      spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
      id: runId,
      options: {
        from: ["queued"],
        to: "failed",
        set: {
          claimedAt: null,
          claimedBy: null,
          errorAt: now,
          errorCode,
          errorMessage,
          finishedAt: now,
          nextAttemptAt: null,
          nextDeliveryAt: null,
          updatedAt: now,
        },
      },
      // Reconciliation repairs worker bookkeeping; the request owns its audit event.
      recordTransitionAuditEvent: async () => await Promise.resolve(),
    });
    switch (changed.type) {
      case "stale":
        return panic("Locked exhausted document processing run changed");
      case "transitioned":
        return { errorCode, errorMessage };
      default:
        changed satisfies never;
        return panic("Unknown document processing transition outcome");
    }
  });

/**
 * The final dispatch fence also covers duplicate and premature queue delivery.
 * The caller holds the run's document already: a worker that may touch only
 * its assigned run gets it from its dispatch function, every other caller from
 * {@link lockRunDocument}.
 */
export const claimDocumentProcessingAttempt = async ({
  database,
  runId,
  claimToken,
  now,
  kinds,
}: ClaimDocumentProcessingAttemptOptions) => {
  const tx = database;
  const contexts = await tx
    .select({ workspaceId: documentProcessingRuns.workspaceId })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.id, runId))
    .limit(1);
  const context = contexts.at(0);
  if (!context) {
    return null;
  }
  const locked = await withAggregateRowQuery({
    tx,
    aggregate: "processingClaim",
    id: { id: runId, workspaceId: context.workspaceId },
    mode: "update",
    select: (queryTx) => queryTx.select().from(documentProcessingRuns),
    where:
      and(
        eq(documentProcessingRuns.status, "queued"),
        inArray(documentProcessingRuns.kind, kinds),
        lt(
          documentProcessingRuns.attemptCount,
          DOCUMENT_PROCESSING_MAX_ATTEMPTS,
        ),
        or(
          isNull(documentProcessingRuns.nextAttemptAt),
          sql`${documentProcessingRuns.nextAttemptAt} <= ${now}::timestamptz`,
        ),
      ) ?? panic("Missing document processing claim predicate"),
  });
  const owned = locked.rows.at(0);
  if (!owned) {
    return null;
  }
  const changed = await transition({
    tx,
    spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
    id: runId,
    options: {
      from: ["queued"],
      to: "running",
      set: {
        attemptCount: owned.attemptCount + 1,
        claimedAt: now,
        claimedBy: claimToken,
        finishedAt: null,
        nextAttemptAt: null,
        nextDeliveryAt: null,
        progressCompleted: 0,
        progressTotal: null,
        startedAt: now,
        updatedAt: now,
      },
    },
    recordTransitionAuditEvent: async () => await Promise.resolve(),
  });
  switch (changed.type) {
    case "stale":
      return null;
    case "transitioned": {
      const rows = await tx
        .select()
        .from(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, runId))
        .limit(1);
      return rows.at(0) ?? panic("Claimed document processing run disappeared");
    }
    default:
      changed satisfies never;
      return panic("Unknown document processing transition outcome");
  }
};

/**
 * How a settlement treats the run's document. `lock` is the rule. A worker
 * with rights to its assigned run only cannot read the document, so it says
 * `out-of-reach`.
 */
export type RunDocumentAccess = "lock" | "out-of-reach";

type FailDocumentProcessingAttemptOptions = {
  document: RunDocumentAccess;
  database: { transaction: ScopedDb };
  runId: SafeId<"documentProcessingRun">;
  claimToken: string;
  errorCode: string;
  errorMessage: string;
  now: Date;
  retryable?:
    boolean | ((run: typeof documentProcessingRuns.$inferSelect) => boolean);
  staleBefore?: Date;
};

/** Exhausted failures are dead letters; search replay also recovers legacy null schedules. */
export const failDocumentProcessingAttempt = async ({
  document,
  database,
  runId,
  claimToken,
  errorCode,
  errorMessage,
  now,
  retryable = true,
  staleBefore,
}: FailDocumentProcessingAttemptOptions) =>
  await withAggregateTransaction(database, async (tx) => {
    const context =
      document === "lock"
        ? await lockRunDocument(tx, runId)
        : await readRunDocument(tx, runId);
    if (context === null) {
      return null;
    }
    const locked = await withAggregateRowQuery({
      tx,
      aggregate: "processingClaim",
      id: { id: runId, workspaceId: context.workspaceId },
      mode: "update",
      select: (queryTx) => queryTx.select().from(documentProcessingRuns),
      where:
        and(
          eq(documentProcessingRuns.status, "running"),
          eq(documentProcessingRuns.claimedBy, claimToken),
          staleBefore === undefined
            ? undefined
            : sql`${documentProcessingRuns.claimedAt} < ${staleBefore}::timestamptz`,
        ) ?? panic("Missing document processing failure predicate"),
    });
    const owned = locked.rows.at(0);
    if (!owned) {
      return null;
    }
    const retryScheduled = shouldRetryDocumentProcessing(
      owned.attemptCount,
      typeof retryable === "function" ? retryable(owned) : retryable,
    );
    const changed = await transition({
      tx,
      spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
      id: runId,
      options: {
        from: ["running"],
        to: "failed",
        set: {
          claimedAt: null,
          claimedBy: null,
          errorAt: now,
          errorCode,
          errorMessage: errorMessage.slice(0, 2000),
          finishedAt: retryScheduled ? null : now,
          nextAttemptAt: retryScheduled
            ? new Date(
                now.getTime() +
                  documentProcessingRetryDelayMs(owned.attemptCount),
              )
            : null,
          nextDeliveryAt: null,
          updatedAt: now,
        },
      },
      recordTransitionAuditEvent: async () => await Promise.resolve(),
    });
    switch (changed.type) {
      case "stale":
        return null;
      case "transitioned":
        break;
      default:
        changed satisfies never;
        return panic("Unknown document processing transition outcome");
    }
    return { attemptCount: owned.attemptCount, retryScheduled };
  });

/**
 * Return a claimed run to `queued` until `until`, without using the attempt
 * its claim counted: a run its action allowance refused for an exhausted
 * period has not tried yet, and retries once the period resets.
 */
export const deferDocumentProcessingAttempt = async ({
  database,
  runId,
  claimToken,
  errorCode,
  now,
  until,
}: {
  database: { transaction: ScopedDb };
  runId: SafeId<"documentProcessingRun">;
  claimToken: string;
  errorCode: string;
  now: Date;
  until: Date;
}): Promise<boolean> =>
  await withAggregateTransaction(database, async (tx) => {
    const context = await lockRunDocument(tx, runId);
    if (context === null) {
      return false;
    }
    const locked = await withAggregateRowQuery({
      tx,
      aggregate: "processingClaim",
      id: { id: runId, workspaceId: context.workspaceId },
      mode: "update",
      select: (queryTx) => queryTx.select().from(documentProcessingRuns),
      where:
        and(
          eq(documentProcessingRuns.status, "running"),
          eq(documentProcessingRuns.claimedBy, claimToken),
        ) ?? panic("Missing document processing deferral predicate"),
    });
    const owned = locked.rows.at(0);
    if (!owned) {
      return false;
    }
    const changed = await transition({
      tx,
      spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
      id: runId,
      options: {
        from: ["running"],
        to: "queued",
        set: {
          attemptCount: Math.max(0, owned.attemptCount - 1),
          claimedAt: null,
          claimedBy: null,
          errorAt: now,
          errorCode,
          errorMessage: null,
          nextAttemptAt: until,
          nextDeliveryAt: null,
          updatedAt: now,
        },
      },
      recordTransitionAuditEvent: async () => await Promise.resolve(),
    });
    switch (changed.type) {
      case "stale":
        return false;
      case "transitioned":
        return true;
      default:
        changed satisfies never;
        return panic("Unknown document processing transition outcome");
    }
  });

/** Periodic reconciliation remains bounded while sleeping through future retries. */
export const documentProcessingSleepMs = (
  nextAttemptAt: Date | null,
  now: Date,
): number =>
  nextAttemptAt === null
    ? 30_000
    : Math.max(1000, Math.min(30_000, nextAttemptAt.getTime() - now.getTime()));
