import { panic, Result } from "better-result";
import { and, asc, eq, inArray, isNull, lt, lte, or } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
} from "@/api/db/schema";
import type { RootDatabase, Transaction } from "@/api/db/types";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { transition } from "@/api/lib/db/transitions";
import {
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
  VERSION_WORD_COUNT_WORKER_KINDS,
} from "@/api/lib/document-processing-contract";
import { markRunFailed } from "@/api/lib/document-processing-queue";
import {
  claimDocumentProcessingAttempt,
  DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
  failDocumentProcessingAttempt,
} from "@/api/lib/document-processing-retry";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import {
  countVersionDiffWords,
  type VersionDiffWordCounts,
} from "@/api/lib/entity-versions/version-diff-word-counts";
import {
  readVersionWordCountFiles,
  type VersionWordCountFiles,
} from "@/api/lib/entity-versions/version-word-count-request";
import { createFileKey } from "@/api/lib/file-key";
import { compareScannedDocxVersions } from "@/api/lib/file-scan/document-parsers";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

type WordCountRun = typeof documentProcessingRuns.$inferSelect;

/**
 * A count takes seconds: two bounded file reads and one bounded comparison.
 * One still claimed after this long lost its process.
 */
const WORD_COUNT_LEASE_MS = 10 * 60 * 1000;

const COUNTED_SCOPES = ["text"] as const;

type CountWordsOptions = {
  files: VersionWordCountFiles;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  signal: AbortSignal;
};

const countWords = async ({
  files,
  organizationId,
  workspaceId,
  signal,
}: CountWordsOptions): Promise<VersionDiffWordCounts> =>
  await withRunSource(async () => {
    const readSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(LIMITS.documentProcessingObjectReadTimeoutMs),
    ]);
    const read = async (fileId: string) =>
      await readTenantStoredFile({
        key: createFileKey({
          organizationId,
          workspaceId,
          fileId,
          mimeType: DOCX_MIME_TYPE,
        }),
        mimeType: DOCX_MIME_TYPE,
        scope: { organizationId, workspaceId },
        signal: readSignal,
      });
    const [previous, current] = await Promise.all([
      read(files.previous.id),
      read(files.current.file.id),
    ]);
    return countVersionDiffWords(
      await compareScannedDocxVersions(previous, current, {
        include: COUNTED_SCOPES,
      }),
    );
  });

type LockCountedDocumentOptions = {
  tx: Transaction;
  run: Pick<WordCountRun, "entityId" | "workspaceId">;
};

/**
 * Every writer of a document takes its row before a version or a run of it.
 * The feature gate share-locks the document whenever a version or a run is
 * written, so a count that wrote either first would hold it while waiting for
 * the document, against a dispatch that holds the document and waits for it.
 */
const lockCountedDocument = async ({ tx, run }: LockCountedDocumentOptions) =>
  await withAggregateRowQuery({
    tx,
    aggregate: "entity",
    id: { id: run.entityId, workspaceId: run.workspaceId },
    mode: "share",
    select: (lockTx) => lockTx.select({ id: entities.id }).from(entities),
  });

type SettleOptions = {
  tx: Transaction;
  runId: SafeId<"documentProcessingRun">;
  to: "succeeded" | "cancelled";
  now: Date;
};

const settleRun = async ({ tx, runId, to, now }: SettleOptions) => {
  const superseded = to === "cancelled";
  const settled = await transition({
    tx,
    spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
    id: runId,
    options: {
      from: ["running"],
      to,
      set: {
        claimedAt: null,
        claimedBy: null,
        errorAt: superseded ? now : null,
        errorCode: superseded ? "source_superseded" : null,
        errorMessage: null,
        finishedAt: now,
        nextAttemptAt: null,
        updatedAt: now,
      },
    },
    // A count derives numbers from two audited versions; it is no user change.
    recordTransitionAuditEvent: async () => await Promise.resolve(),
  });
  if (settled.type !== "transitioned") {
    panic("A locked word count run changed while it was settled");
  }
};

const waitOver = (now: Date) =>
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
  lte(documentProcessingRuns.nextAttemptAt, now);

/** A failed attempt with one left, whose wait is over at `now`. */
const retryDue = (now: Date) =>
  and(
    eq(documentProcessingRuns.status, "failed"),
    lt(documentProcessingRuns.attemptCount, DOCUMENT_PROCESSING_MAX_ATTEMPTS),
    waitOver(now),
  ) ?? panic("Missing word count retry predicate");

type RequeueOptions = {
  tx: Transaction;
  run: Pick<WordCountRun, "id" | "workspaceId">;
  now: Date;
};

/** A due retry goes back to its queue, from where the claim takes it. */
const requeueDueRetry = async ({ tx, run, now }: RequeueOptions) => {
  const due = await withAggregateRowQuery({
    tx,
    aggregate: "processingClaim",
    id: run,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({ id: documentProcessingRuns.id })
        .from(documentProcessingRuns),
    where:
      and(
        inArray(documentProcessingRuns.kind, VERSION_WORD_COUNT_WORKER_KINDS),
        retryDue(now),
      ) ?? panic("Missing word count retry predicate"),
  });
  if (due.rows.length === 0) {
    return;
  }
  const requeued = await transition({
    tx,
    spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
    id: run.id,
    options: {
      from: ["failed"],
      to: "queued",
      set: { nextDeliveryAt: null, updatedAt: now },
    },
    // A retry is worker bookkeeping; it is no user change.
    recordTransitionAuditEvent: async () => await Promise.resolve(),
  });
  if (requeued.type !== "transitioned") {
    panic("A locked word count run changed while it was requeued");
  }
};

type ClaimOptions = {
  database: RootDatabase;
  runId: SafeId<"documentProcessingRun">;
  claimToken: string;
  now: Date;
};

const claimWordCount = async ({
  database,
  runId,
  claimToken,
  now,
}: ClaimOptions) =>
  await withAggregateTransaction(database, async (tx) => {
    const [context] = await tx
      .select({
        id: documentProcessingRuns.id,
        entityId: documentProcessingRuns.entityId,
        workspaceId: documentProcessingRuns.workspaceId,
      })
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
      .limit(1);
    if (context === undefined) {
      return null;
    }
    const document = await lockCountedDocument({ tx, run: context });
    if (document.status !== "locked") {
      return null;
    }
    await requeueDueRetry({
      tx,
      run: { id: context.id, workspaceId: context.workspaceId },
      now,
    });
    const run = await claimDocumentProcessingAttempt({
      database: tx,
      runId,
      claimToken,
      now,
      kinds: VERSION_WORD_COUNT_WORKER_KINDS,
    });
    if (run === null) {
      return null;
    }
    const files = await readVersionWordCountFiles(tx, run);
    if (
      files === null ||
      files.current.fieldId !== run.fieldId ||
      files.current.file.sha256Hex !== run.sourceSha256Hex
    ) {
      await settleRun({ tx, runId, to: "cancelled", now });
      return null;
    }
    return { files, run };
  });

type StoreCountsOptions = {
  database: RootDatabase;
  run: WordCountRun;
  claimToken: string;
  counts: VersionDiffWordCounts;
  now: Date;
};

/** The numbers and the settled run commit together, so a replay finds both. */
const storeCounts = async ({
  database,
  run,
  claimToken,
  counts,
  now,
}: StoreCountsOptions): Promise<void> => {
  await withAggregateTransaction(database, async (tx) => {
    const document = await lockCountedDocument({ tx, run });
    if (document.status !== "locked") {
      return;
    }
    const claim = await withAggregateRowQuery({
      tx,
      aggregate: "processingClaim",
      id: { id: run.id, workspaceId: run.workspaceId },
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({ id: documentProcessingRuns.id })
          .from(documentProcessingRuns),
      where:
        and(
          eq(documentProcessingRuns.status, "running"),
          eq(documentProcessingRuns.claimedBy, claimToken),
        ) ?? panic("Missing word count claim predicate"),
    });
    if (claim.rows.length === 0) {
      return;
    }
    // audit: skip — derived numbers of an audited version, no user change
    const counted = await tx
      .update(entityVersions)
      .set({
        diffWordsAdded: counts.wordsAdded,
        diffWordsRemoved: counts.wordsRemoved,
      })
      .where(
        and(
          eq(entityVersions.id, run.entityVersionId),
          eq(entityVersions.workspaceId, run.workspaceId),
          isNull(entityVersions.deletedAt),
        ),
      )
      .returning({ id: entityVersions.id });
    await settleRun({
      tx,
      runId: run.id,
      to: counted.length === 0 ? "cancelled" : "succeeded",
      now,
    });
  });
};

type ProcessVersionWordCountOptions = {
  database: RootDatabase;
  runId: SafeId<"documentProcessingRun">;
  signal: AbortSignal;
  count?: typeof countWords;
  now?: () => Date;
};

/**
 * Count one version's words and settle its run. A failed attempt is scheduled
 * again until its attempts are used up, after which the run stays failed.
 */
export const processVersionWordCount = async ({
  database,
  runId,
  signal,
  count = countWords,
  now = () => new Date(),
}: ProcessVersionWordCountOptions): Promise<void> => {
  const claimToken = Bun.randomUUIDv7();
  const claimed = await claimWordCount({
    database,
    runId,
    claimToken,
    now: now(),
  });
  if (claimed === null) {
    return;
  }
  const { files, run } = claimed;
  const counted = await Result.tryPromise({
    try: async () => {
      const counts = await count({
        files,
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
        signal,
      });
      await storeCounts({
        database,
        run,
        claimToken,
        counts,
        now: now(),
      });
    },
    catch: (cause) => cause,
  });
  if (Result.isError(counted)) {
    await markRunFailed({
      claimToken,
      database,
      error: counted.error,
      run,
      now: now(),
    });
  }
};

type CountDueVersionWordsOptions = {
  database: RootDatabase;
  limit: number;
  signal: AbortSignal;
  now: Date;
  process?: typeof processVersionWordCount;
};

/** A claim whose process ended goes back through the retry schedule. */
const releaseLostClaims = async ({
  database,
  limit,
  now,
}: Pick<CountDueVersionWordsOptions, "database" | "limit" | "now">) => {
  const staleBefore = new Date(now.getTime() - WORD_COUNT_LEASE_MS);
  const lost = await database
    .select({
      id: documentProcessingRuns.id,
      claimedBy: documentProcessingRuns.claimedBy,
    })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.status, "running"),
        inArray(documentProcessingRuns.kind, VERSION_WORD_COUNT_WORKER_KINDS),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
        lt(documentProcessingRuns.claimedAt, staleBefore),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.claimedAt),
      asc(documentProcessingRuns.id),
    )
    .limit(limit);
  for (const { id, claimedBy } of lost) {
    if (claimedBy === null) {
      continue;
    }
    // db-await-in-loop: a bounded batch of claims lost to a stopped process
    await failDocumentProcessingAttempt({
      database,
      runId: id,
      claimToken: claimedBy,
      errorCode: "worker_lease_expired",
      errorMessage: "Worker lease expired",
      now,
      staleBefore,
    });
  }
};

/**
 * Count every version whose request is due: one the process that wrote it did
 * not get to, and one whose earlier attempt failed. One at a time, because
 * each holds two files in memory.
 */
export const countDueVersionWords = async ({
  database,
  limit,
  signal,
  now,
  process = processVersionWordCount,
}: CountDueVersionWordsOptions): Promise<{
  attempted: number;
  failed: number;
  moreDue: boolean;
}> => {
  await releaseLostClaims({ database, limit, now });
  const due = await database
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        inArray(documentProcessingRuns.kind, VERSION_WORD_COUNT_WORKER_KINDS),
        or(
          and(
            eq(documentProcessingRuns.status, "queued"),
            lt(
              documentProcessingRuns.attemptCount,
              DOCUMENT_PROCESSING_MAX_ATTEMPTS,
            ),
            or(isNull(documentProcessingRuns.nextAttemptAt), waitOver(now)),
          ),
          retryDue(now),
        ),
      ),
    )
    .orderBy(
      asc(documentProcessingRuns.createdAt),
      asc(documentProcessingRuns.id),
    )
    .limit(limit);
  let attempted = 0;
  let failed = 0;
  for (const { id } of due) {
    if (signal.aborted) {
      break;
    }
    attempted++;
    const outcome = await Result.tryPromise({
      // db-await-in-loop: one comparison at a time is the bound on memory
      try: async () => await process({ database, runId: id, signal }),
      catch: (cause) => cause,
    });
    if (Result.isError(outcome)) {
      // Not even the claim went through: the run is still due.
      failed++;
      captureError(
        outcome.error,
        handlerErrorContext("versionWordCount.countDue", { runId: id }),
      );
    }
  }
  return { attempted, failed, moreDue: due.length === limit };
};

/**
 * Count a new version's words as soon as it is stored. Only a head start: the
 * request committed with the version, so the scheduler counts whatever this
 * process does not.
 */
export const startVersionWordCount = (
  entityVersionId: SafeId<"entityVersion">,
): void => {
  afterCommit(() => {
    detached(async () => {
      const started = await Result.tryPromise({
        try: async () => {
          const [run] = await rootDb
            .select({ id: documentProcessingRuns.id })
            .from(documentProcessingRuns)
            .where(
              and(
                eq(documentProcessingRuns.entityVersionId, entityVersionId),
                inArray(
                  documentProcessingRuns.kind,
                  VERSION_WORD_COUNT_WORKER_KINDS,
                ),
                eq(documentProcessingRuns.status, "queued"),
              ),
            )
            .limit(1);
          if (run === undefined) {
            return;
          }
          await processVersionWordCount({
            database: rootDb,
            runId: run.id,
            signal: AbortSignal.timeout(WORD_COUNT_LEASE_MS),
          });
        },
        catch: (cause) => cause,
      });
      if (Result.isError(started)) {
        captureError(
          started.error,
          handlerErrorContext("versionWordCount.start", { entityVersionId }),
        );
      }
    }, "version-word-count.start");
  });
};
