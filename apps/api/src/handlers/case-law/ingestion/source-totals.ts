import { panic, Result, TaggedError } from "better-result";
import type { ReservedSQL } from "bun";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { isOptInAdapterInactive } from "@stll/case-law-ingestion-core/adapter-manifest";
import { SOURCE_TOTAL_BASIS } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  SourceTotalBasis,
  SourceTotalCount,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { HealthConfig, Signal } from "@stll/db-load-gate/health";
import { classifyFailure } from "@stll/errors";
import { rejectionCause } from "@stll/errors/rejection-cause";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { sha256Bytes } from "@stll/sha256/bun";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { IngestionScopedDb, ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawSources,
  SOURCE_TOTAL_ORIGIN,
  STORED_TOTAL_REFRESH_OUTCOME,
} from "@/api/db/schema";
import type {
  SourceTotalOrigin,
  StoredTotalRefreshOutcome,
} from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import type { RlsDatabase, TransactionOf } from "@/api/db/scoped";
import {
  setSharedLockTimeout,
  setSharedStatementTimeout,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { readIngestionAdapterActivation } from "@/api/env-ingestion";
import { loadGateHealthConfig } from "@/api/env-online-index";
import type { SafeId } from "@/api/lib/branded-types";
import {
  replayWrite,
  replayWriteOutcome,
} from "@/api/lib/case-law/replay-write";
import {
  claimCaseLawSourceRow,
  lockCaseLawReplaySource,
  lockCaseLawSourceRows,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { errorSystemFields } from "@/api/lib/errors/utils";
import {
  type CaseLawSourceIngestionLease,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  remainingCycleMs,
  startCycleDeadline,
} from "@/api/lib/legal-search/cycle-deadline";
import type { CycleDeadline } from "@/api/lib/legal-search/cycle-deadline";
import { openPublisherHoldUntilMs } from "@/api/lib/legal-search/publisher-refusal-hold-read";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isPgStatementTimeout, pgErrorFields } from "@/api/lib/pg-error";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

import {
  extendPublisherRefusalHold,
  settlePublisherRefusalHold,
} from "./publisher-refusal-hold";
import {
  createSourceStoredTotalAdmission,
  SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
  type SourceStoredTotalAdmission,
} from "./source-total-admission";
import {
  emitSourceStoredTotalHoldHeartbeats,
  SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
} from "./source-total-hold";

/**
 * Both halves of a source's coverage figure, and the only writer of either.
 *
 * The denominator is what a publisher reports holding. Several publishers
 * expose no count cheaply, so it is persisted rather than recomputed: polled
 * from the adapter where one implements `getTotalCount`, supplied by an
 * operator where none does. This module keeps `reportedTotal`,
 * `reportedTotalAsOf` and `reportedTotalOrigin` in the "all set" state — the
 * columns are nullable so a source that has never been measured reads as
 * unknown rather than as zero.
 *
 * The numerator is an exact count refreshed in a deterministic daily slot,
 * admitted and budgeted independently. Public readers read only the stored pair. A durable attempt timestamp bounds both successful and failed refreshes.
 */

/**
 * The sources table holds one row per registered adapter key, a set fixed in
 * code. The bound is the lint-visible statement of that.
 */
const SOURCE_READ_LIMIT = 100;

type SourceTotalValues = Pick<
  typeof caseLawSources.$inferInsert,
  | "reportedTotal"
  | "reportedTotalAsOf"
  | "reportedTotalOrigin"
  | "storedTotal"
  | "storedTotalAsOf"
  | "storedTotalAttemptedAt"
  | "storedTotalNextRefreshAt"
  | "storedTotalHeldSince"
  | "storedTotalWarnedSlot"
  | "reportedTotalReadAt"
  | "reportedTotalUnreadableSince"
  | "reportedTotalErrorTag"
  | "storedTotalLastOutcome"
  | "storedTotalLastOutcomeSince"
>;

type SourceTotalsWrite = {
  values: { [Key in keyof SourceTotalValues]?: SourceTotalValues[Key] | SQL };
  where: SQL | undefined;
};

type WriteSourceTotalsOptions = SourceTotalsWrite & {
  tx: Transaction;
  /**
   * `one` tells an unchanged row from a lost fence; `many` writes a batch,
   * where rows already holding the values simply stay as they are.
   */
  rows?: "one" | "many";
};

const sourceTotalsPredicate = (where: SQL | undefined) =>
  where ?? panic("Source total writes require an explicit source predicate");

/** The statement a source-total write issues, built apart so its plan can be read. */
const sourceTotalsUpdate = (
  tx: Transaction,
  { values, where }: SourceTotalsWrite,
) => {
  const predicate = sourceTotalsPredicate(where);
  const write = replayWrite(caseLawSources, values);
  // audit: skip — public case-law corpus bookkeeping, no workspace data
  return tx
    .update(caseLawSources)
    .set(write.set)
    .where(and(predicate, write.setWhere))
    .returning({ id: caseLawSources.id });
};

/** One mutation owner for public coverage figures and their refresh state. */
const writeSourceTotals = async ({
  tx,
  values,
  where,
  rows = "one",
}: WriteSourceTotalsOptions) => {
  const matched = await lockCaseLawReplaySource({
    tx,
    where: sourceTotalsPredicate(where),
  });
  const written = await sourceTotalsUpdate(tx, { values, where });
  if (rows === "many") {
    return written;
  }
  const outcome = replayWriteOutcome(written, matched);
  switch (outcome.status) {
    case "written":
    case "unchanged":
      return outcome.row;
    case "ownership-lost":
      return [];
    default:
      outcome satisfies never;
      return panic("Unhandled source-total write outcome");
  }
};

const UNKNOWN_HOLD_CAUSE = "indicators_unavailable";

type RecordSourceHoldOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  slot: Date;
  admission: Exclude<SourceStoredTotalAdmission, "granted">;
};

/** Persist every due gate hold; a row lock deduplicates UNKNOWN warnings. */
export const recordSourceStoredTotalHold = async ({
  scopedDb,
  sourceId,
  now,
  slot,
  admission,
}: RecordSourceHoldOptions) => {
  const warn = await scopedDb(async (tx) => {
    await lockCaseLawSourceRows({
      tx,
      sourceIds: [sourceId],
      strength: "update",
    });
    const row = (
      await tx
        .select({
          due: caseLawSources.storedTotalNextRefreshAt,
          heldSince: caseLawSources.storedTotalHeldSince,
          warnedSlot: caseLawSources.storedTotalWarnedSlot,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0);
    if (
      row === undefined ||
      (row.due?.getTime() ?? 0) !== slot.getTime() ||
      (row.due !== null && row.due.getTime() > now.getTime())
    ) {
      return false;
    }
    const shouldWarn =
      admission === "unknown" && row.warnedSlot?.getTime() !== slot.getTime();
    if (row.heldSince !== null && !shouldWarn) {
      return false;
    }
    await writeSourceTotals({
      tx,
      values: {
        storedTotalHeldSince: row.heldSince ?? now,
        storedTotalWarnedSlot: shouldWarn ? slot : row.warnedSlot,
      },
      where: eq(caseLawSources.id, sourceId),
    });
    return shouldWarn;
  });
  if (warn) {
    logger.warn("case_law.source_stored_total.held_unknown", {
      sourceId,
      holdCause: UNKNOWN_HOLD_CAUSE,
      slot: slot.toISOString(),
    });
  }
};

const sourceStoredTotalSelectionFailure = failureSink({
  event: "case_law.source_stored_total.selection_unavailable",
  expected: [],
});

/**
 * `reportedTotal` is a PostgreSQL `integer`. A larger value is rejected here
 * so the caller gets the same `SourceReportedTotalError` as any other unusable
 * number, instead of a numeric-overflow raised mid-transaction by the
 * database, which a batched caller cannot attribute to one source.
 */
const POSTGRES_INTEGER_MAX = 2_147_483_647;

/** A reported total the sources table cannot hold or the domain cannot mean. */
export class SourceReportedTotalError extends TaggedError(
  "SourceReportedTotalError",
)<{
  message: string;
}> {}

/** Every origin but a figure recorded by hand: a read of the publisher. */
export type SourceTotalReadOrigin = Exclude<
  SourceTotalOrigin,
  typeof SOURCE_TOTAL_ORIGIN.OPERATOR
>;

type SetSourceReportedTotalOptions = {
  scopedDb: ScopedDb;
  adapterKey: string;
  total: number;
  /** The day the figure describes. */
  asOf: Date;
} & (
  | { origin: typeof SOURCE_TOTAL_ORIGIN.OPERATOR }
  | {
      origin: SourceTotalReadOrigin;
      /**
       * When the publisher was read. Reads apply in this order whatever order
       * they commit in; a census over a past range reads now.
       */
      readAt: Date;
    }
);

/**
 * The one place a count's basis becomes the label stored beside it. Every
 * writer of a source's total goes through here, so a count taken from the
 * source's own listing is stored as such whichever path wrote it last, and is
 * never presented as a number the publisher stated.
 */
export const sourceTotalOriginOf = (
  basis: SourceTotalBasis,
): SourceTotalReadOrigin => {
  switch (basis) {
    case SOURCE_TOTAL_BASIS.PUBLISHER_STATED:
      return SOURCE_TOTAL_ORIGIN.ADAPTER_POLL;
    case SOURCE_TOTAL_BASIS.OWN_LISTING:
      return SOURCE_TOTAL_ORIGIN.LISTING_CENSUS;
    default: {
      basis satisfies never;
      return panic(`Unhandled source total basis: ${String(basis)}`);
    }
  }
};

export type SourceReportedTotal = {
  adapterKey: string;
  reportedTotal: number | null;
  reportedTotalAsOf: Date | null;
  reportedTotalOrigin: SourceTotalOrigin | null;
  /** The source's open publisher hold, which the poll waits out. */
  publisherHeldUntilMs?: number | undefined;
};

/**
 * Record what a publisher reports holding for one source.
 *
 * This is the only place the number is judged, so it rejects everything the
 * column cannot hold or the domain cannot mean: zero and below (no publisher
 * reports holding nothing, and storing it would read downstream as complete
 * coverage of an empty corpus), anything not a whole number (a parse that
 * yielded NaN or infinity, a fraction), and anything past the column's
 * range. Callers report the `SourceReportedTotalError` rather than restating
 * these rules.
 *
 * Returns false when no source carries `adapterKey`.
 */
export const setSourceReportedTotal = async (
  options: SetSourceReportedTotalOptions,
): Promise<boolean> => {
  const { scopedDb, adapterKey, total, asOf } = options;
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > POSTGRES_INTEGER_MAX
  ) {
    throw new SourceReportedTotalError({
      message: `reported total must be a positive integer no greater than ${POSTGRES_INTEGER_MAX}, got: ${total}`,
    });
  }
  const readAt =
    options.origin === SOURCE_TOTAL_ORIGIN.OPERATOR ? asOf : options.readAt;
  if (Number.isNaN(asOf.getTime()) || Number.isNaN(readAt.getTime())) {
    throw new SourceReportedTotalError({
      message: `reported total dates must be valid, got asOf: ${String(asOf)}, readAt: ${String(readAt)}`,
    });
  }

  const updatedSource = await scopedDb(async (tx) => {
    const updated = await writeSourceTotals({
      tx,
      // A figure recorded by hand is an explicit override: it always stands
      // and, being no read of the publisher, leaves the read's outcome as it
      // was. A read applies only when no newer read is stored; it then ends
      // any run of failed ones.
      values:
        options.origin === SOURCE_TOTAL_ORIGIN.OPERATOR
          ? {
              reportedTotal: total,
              reportedTotalAsOf: asOf,
              reportedTotalOrigin: options.origin,
            }
          : readValues({
              total,
              asOf,
              origin: options.origin,
              readAt: options.readAt,
            }),
      where: eq(caseLawSources.adapterKey, adapterKey),
    });

    return updated.at(0);
  });
  if (
    updatedSource !== undefined &&
    options.origin !== SOURCE_TOTAL_ORIGIN.OPERATOR
  ) {
    await settlePublisherRefusalHold({
      source: { id: updatedSource.id, adapterKey },
      scopedDb,
    });
  }
  return updatedSource !== undefined;
};

/**
 * Whether a read observed at `at` is at least as recent as the read the row
 * holds. Reads of one publisher can commit out of order (the standing sweep
 * beside an operator's poll), so each read-state column changes only for a
 * read no older than the stored one, and the stored read time only grows.
 */
const readIsLatest = (at: Date) =>
  sql`(${caseLawSources.reportedTotalReadAt} IS NULL OR ${caseLawSources.reportedTotalReadAt} <= ${at.toISOString()}::timestamptz)`;

const latestReadAt = (at: Date) =>
  sql`greatest(${caseLawSources.reportedTotalReadAt}, ${at.toISOString()}::timestamptz)`;

/** The columns a good read writes, each kept as stored for a stale read. */
const readValues = ({
  total,
  asOf,
  origin,
  readAt,
}: {
  total: number;
  asOf: Date;
  origin: SourceTotalReadOrigin;
  readAt: Date;
}) => {
  const latest = readIsLatest(readAt);
  return {
    reportedTotal: sql`CASE WHEN ${latest} THEN ${total} ELSE ${caseLawSources.reportedTotal} END`,
    reportedTotalAsOf: sql`CASE WHEN ${latest} THEN ${asOf.toISOString()}::timestamptz ELSE ${caseLawSources.reportedTotalAsOf} END`,
    reportedTotalOrigin: sql`CASE WHEN ${latest} THEN ${origin} ELSE ${caseLawSources.reportedTotalOrigin} END`,
    reportedTotalReadAt: latestReadAt(readAt),
    reportedTotalUnreadableSince: sql`CASE WHEN ${latest} THEN NULL ELSE ${caseLawSources.reportedTotalUnreadableSince} END`,
    reportedTotalErrorTag: sql`CASE WHEN ${latest} THEN NULL ELSE ${caseLawSources.reportedTotalErrorTag} END`,
  };
};

/** The longest error tag the source row keeps. */
const REPORTED_TOTAL_ERROR_TAG_LENGTH = 64;

type RecordSourceReportedTotalUnreadableOptions = {
  scopedDb: ScopedDb;
  adapterKey: string;
  at: Date;
  errorTag: string;
};

/**
 * Record that the publisher's total could not be read, leaving the last
 * good total standing. The run's first failure is kept, so a total that
 * keeps failing says since when.
 */
export const recordSourceReportedTotalUnreadable = async ({
  scopedDb,
  adapterKey,
  at,
  errorTag,
}: RecordSourceReportedTotalUnreadableOptions): Promise<void> => {
  await scopedDb(async (tx) => {
    await writeSourceTotals({
      tx,
      values: {
        reportedTotalReadAt: latestReadAt(at),
        reportedTotalUnreadableSince: sql`CASE WHEN ${readIsLatest(at)} THEN coalesce(${caseLawSources.reportedTotalUnreadableSince}, ${at.toISOString()}::timestamptz) ELSE ${caseLawSources.reportedTotalUnreadableSince} END`,
        reportedTotalErrorTag: sql`CASE WHEN ${readIsLatest(at)} THEN ${errorTag.slice(
          0,
          REPORTED_TOTAL_ERROR_TAG_LENGTH,
        )} ELSE ${caseLawSources.reportedTotalErrorTag} END`,
      },
      where: eq(caseLawSources.adapterKey, adapterKey),
    });
  });
};

/** Period of the normal source phase after a successful count. */
export const SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS = DAY_IN_MS;

const HOUR_IN_MS = DAY_IN_MS / 24;

/** Holds and restarts advance the clock without changing the last successful count. */
export const sourceStoredTotalRetryMs = ({
  due,
  now,
}: {
  due: Date;
  now: Date;
}) => {
  const late = now.getTime() - due.getTime();
  if (late < 4 * HOUR_IN_MS) {
    return 4 * HOUR_IN_MS;
  }
  return late < 12 * HOUR_IN_MS ? 8 * HOUR_IN_MS : DAY_IN_MS;
};

/** Stable source phases spread normal refreshes; overdue slots remain due. */
export const sourceStoredTotalNextRefreshAt = (
  sourceId: SafeId<"caseLawSource">,
  earliest: Date,
): Date => {
  const phase =
    sha256Bytes(sourceId).readUInt32BE(0) %
    SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS;
  const period = Math.ceil(
    (earliest.getTime() - phase) / SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS,
  );
  return new Date(period * SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS + phase);
};

export const SOURCE_STORED_TOTAL_GLOBAL_SPACING = 10 * 60_000;

/** The steps of one refresh, in order; a turn reports the last it reached. */
const STORED_TOTAL_REFRESH_STEP = {
  SELECT: "select",
  CANDIDATE: "candidate",
  ADMISSION: "admission",
  CLAIM: "claim",
  COUNT: "count",
  SETTLE: "settle",
} as const;
type StoredTotalRefreshStep =
  (typeof STORED_TOTAL_REFRESH_STEP)[keyof typeof STORED_TOTAL_REFRESH_STEP];

/**
 * Global stored-total claims serialize on this database-local bigint key,
 * hashed with seed 0. It is separate from db-load-gate's two-int lock namespace;
 * releasing the transaction ends ownership without clearing the durable spacing.
 */
const SOURCE_STORED_TOTAL_CLAIM_LOCK_KEY = "case-law-source-stored-total";

/** Selector and claim must agree on the deployment-wide start spacing. */
const sourceStoredTotalSpacingAvailable = (now: Date) =>
  sql`NOT EXISTS (SELECT 1 FROM case_law_sources AS recent WHERE recent.stored_total_attempted_at > ${new Date(now.getTime() - SOURCE_STORED_TOTAL_GLOBAL_SPACING).toISOString()}::timestamptz)`;

const STORED_TOTAL_STATEMENT_TIMEOUT_MS = 120_000;
const STORED_TOTAL_LOCK_TIMEOUT_MS = 1000;
const STORED_TOTAL_ABORT_TIMEOUT_MS = 130_000;

export type StoredTotalRefresh =
  | "refreshed"
  /** A recent measurement or attempt prevents another refresh. */
  | "fresh"
  /** The previous figure stands; a claimed attempt still backs off. */
  | "unavailable"
  /**
   * Admission held, or the refresh ran out of time. A refusal before SQL
   * starts moves the source's slot back by the hold backoff.
   */
  | "held"
  /**
   * The source was removed, or claimed again, while the count ran; the count
   * was set aside.
   */
  | "superseded";

/** How a refresh records a count admission refused before counting. */
const heldAdmissionOutcome = (
  admission: Exclude<SourceStoredTotalAdmission, "granted">,
): StoredTotalRefreshOutcome => {
  switch (admission) {
    case "held":
      return STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE;
    case "out_of_time":
      return STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE;
    case "unknown":
      return STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE;
    default:
      admission satisfies never;
      return panic("Unhandled stored-total admission");
  }
};

type RefreshSourceStoredTotalOptions = {
  scopedDb: IngestionScopedDb;
  sourceId: SafeId<"caseLawSource">;
  readDatabaseNow?: (tx: Transaction) => Promise<Date>;
  acquireAdmission: (
    phase?: "reserve" | "start",
  ) => Promise<SourceStoredTotalAdmission>;
  /** The time the refresh has; its signal ends the refresh early. */
  deadline: CycleDeadline;
  /**
   * The selection that read this source as due: when it was read and its
   * slot. A refresh that ends before its own read records its outcome by it.
   */
  selected?: { at: Date; slot: Date };
  /** Told each step as the refresh enters it. */
  onStep?: (step: StoredTotalRefreshStep) => void;
  countSource?: (
    sourceId: SafeId<"caseLawSource">,
    options?: SourceCountConnectionOptions,
  ) => Promise<number | Result<number, SourceStoredTotalAdmissionExpired>>;
};

/** The only recurring exact count: one admitted source snapshot per turn. */
export const sourceStoredTotalCountQuery = (
  sourceId: SafeId<"caseLawSource">,
) =>
  // sql-perf-allow: bounded by an index-served exact source snapshot, one per maintenance turn, 120s
  sql`SELECT count(*)::int AS total FROM case_law_decisions WHERE source_id = ${sourceId}`;

const storedTotalCountSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(POSTGRES_INTEGER_MAX),
);
const sourceCountRowsSchema = v.tuple([
  v.object({ total: storedTotalCountSchema }),
]);

class SourceStoredTotalAdmissionExpired extends TaggedError(
  "SourceStoredTotalAdmissionExpired",
)<{
  message: string;
  admission: Exclude<SourceStoredTotalAdmission, "granted">;
}> {}

type SourceCountConnectionOptions = {
  prepareConnection?: (connection: ReservedSQL) => Promise<void>;
  signal?: AbortSignal;
  remainingStartWaitMs?: () => number;
  validateStart?: () => Promise<SourceStoredTotalAdmission>;
  onCountStart?: () => void;
};

type SourceCountIngestionOptions = SourceCountConnectionOptions & {
  database: RlsDatabase;
  sourceId: SafeId<"caseLawSource">;
};

export const countSourceThroughIngestionRole = async ({
  database,
  sourceId,
  signal,
  remainingStartWaitMs,
  validateStart,
  onCountStart,
}: SourceCountIngestionOptions): Promise<
  Result<number, SourceStoredTotalAdmissionExpired>
> => {
  const ingestionDb = createIngestionDb(database, {
    laneWaitMs: Math.max(
      0,
      Math.ceil(remainingStartWaitMs?.() ?? STORED_TOTAL_STATEMENT_TIMEOUT_MS),
    ),
    ...(signal === undefined ? {} : { signal }),
  });
  return await ingestionDb(async (tx) => {
    signal?.throwIfAborted();
    const admission = await validateStart?.();
    if (admission !== undefined && admission !== "granted") {
      return Result.err(
        new SourceStoredTotalAdmissionExpired({
          message: "Stored-total count admission expired before SQL start",
          admission,
        }),
      );
    }
    signal?.throwIfAborted();
    onCountStart?.();
    return Result.ok(
      v.parse(
        sourceCountRowsSchema,
        executedRows(await tx.execute(sourceStoredTotalCountQuery(sourceId))),
      )[0].total,
    );
  });
};

export const countSourceOnDedicatedConnection = async (
  sourceId: SafeId<"caseLawSource">,
  {
    prepareConnection,
    signal: cycleSignal,
    remainingStartWaitMs,
    validateStart,
    onCountStart,
  }: SourceCountConnectionOptions = {},
): Promise<Result<number, SourceStoredTotalAdmissionExpired>> => {
  const { withLongRunningConnection } =
    await import("@/api/db/long-running-connection");
  const timeout = AbortSignal.timeout(STORED_TOTAL_ABORT_TIMEOUT_MS);
  const signal =
    cycleSignal === undefined
      ? timeout
      : AbortSignal.any([cycleSignal, timeout]);
  return await withLongRunningConnection(
    {
      statementTimeout: STORED_TOTAL_STATEMENT_TIMEOUT_MS,
      lockTimeout: STORED_TOTAL_LOCK_TIMEOUT_MS,
      signal,
    },
    async ({ db, connection }) => {
      await prepareConnection?.(connection);
      return await countSourceThroughIngestionRole({
        database: markRlsDatabase({
          transaction: async <T>(
            fn: (tx: TransactionOf<typeof db>) => Promise<T>,
          ): Promise<T> => await db.transaction(fn),
        }),
        sourceId,
        signal,
        ...(remainingStartWaitMs === undefined ? {} : { remainingStartWaitMs }),
        ...(onCountStart === undefined ? {} : { onCountStart }),
        ...(validateStart === undefined ? {} : { validateStart }),
      });
    },
  );
};

const readSourceRefreshDatabaseNow = async (tx: Transaction): Promise<Date> => {
  const row = executedRows(
    await tx.execute(
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS epoch_ms`,
    ),
  ).at(0);
  const clock = v.parse(
    v.object({ epoch_ms: v.pipe(v.number(), v.finite()) }),
    row,
  );
  return new Date(clock.epoch_ms);
};

type SourceStoredTotalRefreshClaimOptions = {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  now: Date;
};

const refreshClaimWrite = ({
  sourceId,
  now,
  due,
}: Omit<SourceStoredTotalRefreshClaimOptions, "tx"> & {
  due: Date;
}): SourceTotalsWrite => ({
  values: {
    storedTotalAttemptedAt: now,
    storedTotalHeldSince: null,
    storedTotalNextRefreshAt: new Date(
      now.getTime() + sourceStoredTotalRetryMs({ due, now }),
    ),
  },
  where: and(
    eq(caseLawSources.id, sourceId),
    sourceStoredTotalSpacingAvailable(now),
    or(
      isNull(caseLawSources.storedTotalNextRefreshAt),
      sql`${caseLawSources.storedTotalNextRefreshAt} <= ${now.toISOString()}::timestamptz`,
    ),
  ),
});

/** The claim's UPDATE, unexecuted, for reading its plan. */
export const sourceStoredTotalRefreshClaimStatement = ({
  tx,
  ...claim
}: SourceStoredTotalRefreshClaimOptions) =>
  sourceTotalsUpdate(tx, refreshClaimWrite({ ...claim, due: claim.now }));

/** Commit the retry time before counting; only a fenced success restores the normal phase. */
export const sourceStoredTotalRefreshClaim = async ({
  tx,
  sourceId,
  now,
}: SourceStoredTotalRefreshClaimOptions) => {
  await lockCaseLawSourceRows({
    tx,
    sourceIds: [sourceId],
    strength: "no key update",
  });
  const source = (
    await tx
      .select({
        createdAt: caseLawSources.createdAt,
        priorHeldSince: caseLawSources.storedTotalHeldSince,
        asOf: caseLawSources.storedTotalAsOf,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .limit(1)
  ).at(0);
  if (!source) {
    return [];
  }
  // Invalidation replaces the slot but leaves no durable origin once claimed.
  const due =
    source.asOf === null
      ? source.createdAt
      : sourceStoredTotalNextRefreshAt(
          sourceId,
          new Date(source.asOf.getTime() + 1),
        );
  const rows = await sourceTotalsUpdate(
    tx,
    refreshClaimWrite({ sourceId, now, due }),
  );
  return rows.map(({ id }) => ({ id, priorHeldSince: source.priorHeldSince }));
};

const initialSourceRefreshSlot = (
  sourceId: SafeId<"caseLawSource">,
  now: Date,
) => {
  const phase = sourceStoredTotalNextRefreshAt(sourceId, new Date(0)).getTime();
  return sql`to_timestamp((
    ${phase} + ceil((greatest(
      ${now.getTime() - SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS + 1},
      extract(epoch FROM greatest(${caseLawSources.storedTotalAttemptedAt}, ${caseLawSources.storedTotalAsOf})) * 1000 + 1
    ) - ${phase}) / ${SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS}) * ${SOURCE_STORED_TOTAL_REFRESH_INTERVAL_MS}
  ) / 1000)`;
};

/**
 * The outcome write waits this long for its lane, apart from the cycle's
 * time: an outcome at the cycle's end is the one most worth keeping.
 */
const STORED_TOTAL_OUTCOME_WAIT_MS = 1000;

const sourceStoredTotalOutcomeFailure = failureSink({
  event: "case_law.source_stored_total.outcome_unrecorded",
  expected: [],
});

class SourceStoredTotalOutcomeUnrecorded extends TaggedError(
  "SourceStoredTotalOutcomeUnrecorded",
)<{
  message: string;
  cause: unknown;
}> {}

/**
 * Observe an outcome write that did not land. The write's own statement
 * budget running out is a designed ending; any other cause, a cancel by
 * request included, stays a defect. A cycle's end never reaches an outcome
 * write: the corpus schema lane reads the cycle's signal only before its
 * transaction, and the writes after a cycle run without it.
 */
const observeOutcomeUnrecorded = (
  cause: unknown,
  { step, outcome }: { step: string; outcome: StoredTotalRefreshOutcome },
) => {
  const error = new SourceStoredTotalOutcomeUnrecorded({
    message: "The stored-total refresh outcome was not recorded",
    cause,
  });
  observeFailure(
    isPgStatementTimeout(cause)
      ? classifyFailure(error, "pg_statement_budget_exhausted")
      : error,
    { sink: sourceStoredTotalOutcomeFailure, ctx: { step, outcome } },
  );
};

/** A repeated outcome keeps the time it began; only a new one restarts it. */
const storedTotalOutcomeValues = (
  outcome: StoredTotalRefreshOutcome,
  at: SQL,
): Pick<
  SourceTotalsWrite["values"],
  "storedTotalLastOutcome" | "storedTotalLastOutcomeSince"
> => ({
  storedTotalLastOutcome: outcome,
  storedTotalLastOutcomeSince: sql`CASE WHEN ${caseLawSources.storedTotalLastOutcome} IS NOT DISTINCT FROM ${outcome} THEN ${caseLawSources.storedTotalLastOutcomeSince} ELSE ${at} END`,
});

type StoredTotalClaim = {
  type: "claim";
  claimed: Date;
  priorHeldSince: Date | null;
};

/**
 * What an outcome write must still find, as the hold write does: before the
 * claim, the slot the refresh read as due; after it, the refresh's own
 * claim. Another refresh that claimed or settled the source since has moved
 * both, so its outcome stands. A refusal moves the slot in the same write,
 * including when the final admission check runs after the claim.
 */
type StoredTotalOutcomeFence =
  { type: "slot"; slot: Date; deferTo?: Date } | StoredTotalClaim;

const storedTotalOutcomeFence = (fence: StoredTotalOutcomeFence) => {
  switch (fence.type) {
    case "slot":
      // The slot was read in milliseconds; a removal schedules in microseconds.
      return sql`date_trunc('milliseconds', coalesce(${caseLawSources.storedTotalNextRefreshAt}, to_timestamp(0))) = ${fence.slot.toISOString()}::timestamptz`;
    case "claim":
      return sql`${caseLawSources.storedTotalAttemptedAt} = ${fence.claimed.toISOString()}::timestamptz`;
    default:
      fence satisfies never;
      return panic("Unhandled stored-total outcome fence");
  }
};

/** Record how a refresh of a due source ended; a failed write is observed, not raised. */
const recordSourceStoredTotalOutcome = async ({
  scopedDb,
  sourceId,
  outcome,
  at,
  fence,
}: {
  scopedDb: IngestionScopedDb;
  sourceId: SafeId<"caseLawSource">;
  outcome: StoredTotalRefreshOutcome;
  /** The database time the refresh read the source as due. */
  at: Date;
  fence: StoredTotalOutcomeFence;
}): Promise<void> => {
  const atSql = sql`${at.toISOString()}::timestamptz`;
  const recorded = await Result.tryPromise(
    async () =>
      await scopedDb(
        async (tx) =>
          await writeSourceTotals({
            tx,
            values: {
              ...storedTotalOutcomeValues(outcome, atSql),
              ...(fence.type === "claim" &&
              (outcome === STORED_TOTAL_REFRESH_OUTCOME.HELD_GATE ||
                outcome === STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE ||
                outcome === STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE)
                ? {
                    storedTotalHeldSince: sql`coalesce(${caseLawSources.storedTotalHeldSince}, ${fence.priorHeldSince?.toISOString() ?? null}::timestamptz, ${atSql})`,
                    storedTotalNextRefreshAt: new Date(
                      at.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
                    ),
                  }
                : {}),
              ...(fence.type === "slot" && fence.deferTo !== undefined
                ? { storedTotalNextRefreshAt: fence.deferTo }
                : {}),
            },
            // A refresh that read the source before the latest recorded
            // outcome began is older news than that outcome.
            where: and(
              eq(caseLawSources.id, sourceId),
              storedTotalOutcomeFence(fence),
              or(
                isNull(caseLawSources.storedTotalLastOutcomeSince),
                sql`${caseLawSources.storedTotalLastOutcomeSince} <= ${atSql}`,
              ),
            ),
            rows: "many",
          }),
        { laneWaitMs: STORED_TOTAL_OUTCOME_WAIT_MS },
      ),
  );
  if (Result.isError(recorded)) {
    observeOutcomeUnrecorded(recorded.error, {
      step: "recordSourceStoredTotalOutcome",
      outcome,
    });
  }
};

/**
 * A source due for a refresh, with the database time it was read at, its
 * slot, and whether the global spacing lets a refresh start; nothing while
 * its next refresh is still ahead.
 */
const readSourceRefreshCandidate = async ({
  tx,
  sourceId,
  readDatabaseNow,
}: {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  readDatabaseNow: (tx: Transaction) => Promise<Date>;
}) => {
  const now = await readDatabaseNow(tx);
  const row = (
    await tx
      .select({
        due: caseLawSources.storedTotalNextRefreshAt,
        spacingOpen: sql<boolean>`${sourceStoredTotalSpacingAvailable(now)}`,
      })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, sourceId))
      .limit(1)
  ).at(0);
  if (
    row === undefined ||
    (row.due !== null && row.due.getTime() > now.getTime())
  ) {
    return undefined;
  }
  return { now, slot: row.due ?? new Date(0), spacingOpen: row.spacingOpen };
};

/**
 * The global refresh claim lock, held to the end of the transaction. A time
 * read after it is later than every claim committed before it.
 */
const takeSourceStoredTotalClaimLockTx = async (tx: Transaction) => {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${SOURCE_STORED_TOTAL_CLAIM_LOCK_KEY}, 0))`,
  );
};

/**
 * Take the source's refresh claim under the global claim lock: the claim's
 * time, a hold when admission no longer stands, `spaced` when the source is
 * still due but another source's claim closed the spacing, or nothing when
 * another worker claimed this source and records its own outcome.
 */
const claimSourceRefreshTx = async ({
  tx,
  sourceId,
  readDatabaseNow,
  validStart,
}: {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  readDatabaseNow: (tx: Transaction) => Promise<Date>;
  validStart: () => Promise<SourceStoredTotalAdmission>;
}) => {
  await takeSourceStoredTotalClaimLockTx(tx);
  const startAdmission = await validStart();
  if (startAdmission !== "granted") {
    return { type: "held", admission: startAdmission } as const;
  }
  const now = await readDatabaseNow(tx);
  const rows = await sourceStoredTotalRefreshClaim({ tx, sourceId, now });
  const row = rows.at(0);
  if (row) {
    return {
      type: "claim",
      claimed: now,
      priorHeldSince: row.priorHeldSince,
    } as const;
  }
  const after = await readSourceRefreshCandidate({
    tx,
    sourceId,
    readDatabaseNow,
  });
  return after !== undefined && !after.spacingOpen
    ? ({ type: "spaced" } as const)
    : undefined;
};

type RefreshProgress = {
  due?: { at: Date; slot: Date };
  claim?: StoredTotalClaim;
  countStarted?: true;
};

/**
 * Before the claim an outcome is dated by the due read and fenced by its slot,
 * and every one but the spacing's moves the slot back by the hold backoff;
 * after it, dated and fenced by the claim.
 */
const outcomeDateAndFence = (
  due: { at: Date; slot: Date },
  claim: StoredTotalClaim | undefined,
  outcome: StoredTotalRefreshOutcome,
): { at: Date; fence: StoredTotalOutcomeFence } =>
  claim === undefined
    ? {
        at: due.at,
        fence: {
          type: "slot",
          slot: due.slot,
          ...(outcome === STORED_TOTAL_REFRESH_OUTCOME.SPACED
            ? {}
            : {
                deferTo: new Date(
                  due.at.getTime() + SOURCE_STORED_TOTAL_HOLD_BACKOFF_MS,
                ),
              }),
        },
      }
    : { at: claim.claimed, fence: claim };

/** Admission precedes the durable claim; failed counts retain the claimed backoff. */
export const refreshSourceStoredTotal = async ({
  scopedDb,
  sourceId,
  acquireAdmission,
  deadline,
  readDatabaseNow = readSourceRefreshDatabaseNow,
  countSource,
  selected,
  onStep,
}: RefreshSourceStoredTotalOptions): Promise<StoredTotalRefresh> => {
  const { signal } = deadline;
  const startWaitMs = () => Math.max(0, Math.ceil(remainingCycleMs(deadline)));
  const boundedDb: IngestionScopedDb = async (fn) =>
    await scopedDb(fn, { laneWaitMs: startWaitMs(), signal });
  // An admission answer is recorded as a hold even when the turn's deadline
  // ends meanwhile, as its outcome is, so the hold gauge sees every hold.
  const holdDb: IngestionScopedDb = async (fn) =>
    await scopedDb(fn, { laneWaitMs: STORED_TOTAL_OUTCOME_WAIT_MS });
  // Where the refresh got to: an outcome is written only for a source read
  // as due (see outcomeDateAndFence). A claim still awaits final admission.
  const progress: RefreshProgress =
    selected === undefined ? {} : { due: selected };
  const recordOutcome = async (outcome: StoredTotalRefreshOutcome) => {
    if (progress.due !== undefined) {
      await recordSourceStoredTotalOutcome({
        scopedDb,
        sourceId,
        outcome,
        ...outcomeDateAndFence(progress.due, progress.claim, outcome),
      });
    }
  };
  const validStart = async () => {
    if (signal.aborted || remainingCycleMs(deadline) < 0) {
      return "out_of_time" as const;
    }
    return await acquireAdmission("start");
  };
  const attempt = await Result.tryPromise({
    try: async () => {
      signal.throwIfAborted();
      onStep?.(STORED_TOTAL_REFRESH_STEP.CANDIDATE);
      const candidate = await boundedDb(
        async (tx) =>
          await readSourceRefreshCandidate({ tx, sourceId, readDatabaseNow }),
      );
      if (candidate === undefined) {
        return "fresh" as const;
      }
      progress.due = { at: candidate.now, slot: candidate.slot };
      if (!candidate.spacingOpen) {
        // Due, but the global spacing holds it: not fresh, only waiting.
        await recordOutcome(STORED_TOTAL_REFRESH_OUTCOME.SPACED);
        return "fresh" as const;
      }
      onStep?.(STORED_TOTAL_REFRESH_STEP.ADMISSION);
      const admission = await acquireAdmission();
      if (admission !== "granted") {
        await recordSourceStoredTotalHold({
          scopedDb: holdDb,
          sourceId,
          now: candidate.now,
          slot: candidate.slot,
          admission,
        });
        // Written once the hold is: a failed hold write ends the refresh as
        // unavailable instead.
        await recordOutcome(heldAdmissionOutcome(admission));
        logger.info("case_law.source_stored_total.held", { sourceId });
        return "held" as const;
      }
      onStep?.(STORED_TOTAL_REFRESH_STEP.CLAIM);
      const claim = await boundedDb(async (tx) => {
        await setSharedStatementTimeout(tx, Math.max(1, startWaitMs()));
        await setSharedLockTimeout(
          tx,
          Math.max(1, Math.min(STORED_TOTAL_LOCK_TIMEOUT_MS, startWaitMs())),
        );
        return await claimSourceRefreshTx({
          tx,
          sourceId,
          readDatabaseNow,
          validStart,
        });
      });
      if (claim === undefined) {
        return "fresh" as const;
      }
      switch (claim.type) {
        case "spaced":
          await recordOutcome(STORED_TOTAL_REFRESH_OUTCOME.SPACED);
          return "fresh" as const;
        case "held":
          await recordSourceStoredTotalHold({
            scopedDb: holdDb,
            sourceId,
            now: candidate.now,
            slot: candidate.slot,
            admission: claim.admission,
          });
          await recordOutcome(STORED_TOTAL_REFRESH_OUTCOME.HELD_CLAIM);
          return "held" as const;
        case "claim":
          progress.claim = claim;
          break;
      }
      const { claimed } = claim;
      const start = await validStart();
      if (start !== "granted") {
        await recordOutcome(heldAdmissionOutcome(start));
        return "held" as const;
      }
      onStep?.(STORED_TOTAL_REFRESH_STEP.COUNT);
      // The dedicated connection can still decline admission before executing SQL.
      if (countSource !== undefined) {
        progress.countStarted = true;
      }
      const counted = await (countSource ?? countSourceOnDedicatedConnection)(
        sourceId,
        {
          onCountStart: () => {
            progress.countStarted = true;
          },
          signal,
          remainingStartWaitMs: startWaitMs,
          validateStart: validStart,
        },
      );
      if (typeof counted !== "number" && counted.isErr()) {
        await recordOutcome(heldAdmissionOutcome(counted.error.admission));
        return "held" as const;
      }
      const total = v.parse(
        storedTotalCountSchema,
        typeof counted === "number" ? counted : counted.value,
      );
      onStep?.(STORED_TOTAL_REFRESH_STEP.SETTLE);
      const settlementDb: IngestionScopedDb = async (fn) =>
        await scopedDb(fn, {
          laneWaitMs: Math.max(
            0,
            Math.ceil(deadline.expiresAt - performance.now()),
          ),
          signal,
        });
      return await settlementDb(async (tx) => {
        const written = await writeSourceTotals({
          tx,
          values: {
            storedTotal: total,
            storedTotalHeldSince: null,
            storedTotalAsOf: claimed,
            storedTotalNextRefreshAt: sourceStoredTotalNextRefreshAt(
              sourceId,
              new Date(claimed.getTime() + 1),
            ),
            ...storedTotalOutcomeValues(
              STORED_TOTAL_REFRESH_OUTCOME.REFRESHED,
              sql`${claimed.toISOString()}::timestamptz`,
            ),
          },
          where: and(
            eq(caseLawSources.id, sourceId),
            sql`${caseLawSources.storedTotalAttemptedAt} = ${claimed.toISOString()}::timestamptz`,
            or(
              isNull(caseLawSources.storedTotalAsOf),
              sql`${caseLawSources.storedTotalAsOf} <= ${claimed.toISOString()}::timestamptz`,
            ),
          ),
        });
        if (written.length > 0) {
          return "refreshed" as const;
        }
        // The source's removal reset the claimed row, or a newer claim took
        // it after this count outlasted the retry delay: either way the
        // row's own state stands, and this count is set aside.
        logger.info("case_law.source_stored_total.superseded", { sourceId });
        return "superseded" as const;
      });
    },
    catch: (error) => error,
  });
  if (Result.isError(attempt)) {
    if (signal.aborted) {
      await recordOutcome(
        progress.countStarted
          ? STORED_TOTAL_REFRESH_OUTCOME.COUNT_FAILED
          : STORED_TOTAL_REFRESH_OUTCOME.HELD_DEADLINE,
      );
      return "held";
    }
    if (CorpusSchemaLaneUnavailableError.is(attempt.error)) {
      // The lane also blocks restoring a hold after the claim.
      return "held";
    }
    logger.warn("case_law.source_stored_total.unavailable", {
      sourceId,
      ...errorSystemFields(attempt.error),
      ...pgErrorFields(attempt.error),
    });
    await recordOutcome(
      progress.countStarted
        ? STORED_TOTAL_REFRESH_OUTCOME.COUNT_FAILED
        : STORED_TOTAL_REFRESH_OUTCOME.UNAVAILABLE,
    );
    return "unavailable";
  }
  return attempt.value;
};

type RefreshNextSourceStoredTotalOptions = Omit<
  RefreshSourceStoredTotalOptions,
  "sourceId" | "selected"
>;

/**
 * Each of these sources still without a refresh slot gets its first one, on
 * its own phase; a source that has one keeps it.
 */
const scheduleUnscheduledSourcesTx = async ({
  tx,
  now,
  unscheduled,
}: {
  tx: Transaction;
  now: Date;
  unscheduled: readonly { id: SafeId<"caseLawSource"> }[];
}) => {
  if (unscheduled.length === 0) {
    return;
  }
  await writeSourceTotals({
    tx,
    values: {
      storedTotalNextRefreshAt: sqlCaseFragment({
        operand: sql`${caseLawSources.id}`,
        branches: unscheduled.map(
          (source) =>
            sql`WHEN ${source.id} THEN ${initialSourceRefreshSlot(source.id, now)}::timestamptz`,
        ),
        fallback: sql`${caseLawSources.storedTotalNextRefreshAt}`,
      }),
    },
    where: and(
      inArray(
        caseLawSources.id,
        unscheduled.map((source) => source.id),
      ),
      isNull(caseLawSources.storedTotalNextRefreshAt),
    ),
    rows: "many",
  });
};

/**
 * The most overdue due source, also while the global spacing is closed:
 * locked for this transaction, skipping rows another transaction holds, with
 * whether the spacing lets a refresh start. When `heldAs` names why the source
 * waits, that outcome is recorded on the locked row in a savepoint of this
 * transaction, and nothing is written while the row already says so; a failed
 * write is observed, and the scheduling and the selection stand.
 */
const selectMostOverdueSourceTx = async ({
  tx,
  now,
  heldAs,
}: {
  tx: Transaction;
  now: Date;
  heldAs: (due: {
    spacingOpen: boolean;
  }) => StoredTotalRefreshOutcome | undefined;
}) => {
  const dueWhere = sql`${caseLawSources.storedTotalNextRefreshAt} <= ${now.toISOString()}::timestamptz`;
  const claimed = await claimCaseLawSourceRow({
    tx,
    where: dueWhere,
    orderBy: [
      asc(caseLawSources.storedTotalNextRefreshAt),
      asc(caseLawSources.id),
    ],
  });
  // The claimed row is read again under its lock: still due, or not ours.
  const due =
    claimed === undefined
      ? undefined
      : (
          await tx
            .select({
              id: caseLawSources.id,
              slot: caseLawSources.storedTotalNextRefreshAt,
              spacingOpen: sql<boolean>`${sourceStoredTotalSpacingAvailable(now)}`,
            })
            .from(caseLawSources)
            .where(and(eq(caseLawSources.id, claimed), dueWhere))
            .limit(1)
        ).at(0);
  const outcome = due === undefined ? undefined : heldAs(due);
  if (due === undefined || outcome === undefined) {
    return due;
  }
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const recorded = await Result.tryPromise(
    async () =>
      await withAggregateSavepoint(
        tx,
        async (savepoint) =>
          await writeSourceTotals({
            tx: savepoint,
            values: {
              storedTotalLastOutcome: outcome,
              storedTotalLastOutcomeSince: nowSql,
            },
            where: and(
              eq(caseLawSources.id, due.id),
              sql`${caseLawSources.storedTotalLastOutcome} IS DISTINCT FROM ${outcome}`,
              or(
                isNull(caseLawSources.storedTotalLastOutcomeSince),
                sql`${caseLawSources.storedTotalLastOutcomeSince} <= ${nowSql}`,
              ),
            ),
            rows: "many",
          }),
      ),
  );
  if (Result.isError(recorded)) {
    observeOutcomeUnrecorded(recorded.error, {
      step: "selectMostOverdueSourceTx",
      outcome,
    });
  }
  return due;
};

/** The most overdue source's refresh, one per maintenance turn, including after a restart. */
export const refreshNextSourceStoredTotal = async (
  options: RefreshNextSourceStoredTotalOptions,
): Promise<StoredTotalRefresh> => {
  const {
    scopedDb: baseDb,
    readDatabaseNow = readSourceRefreshDatabaseNow,
    deadline,
  } = options;
  const { signal } = deadline;
  options.onStep?.(STORED_TOTAL_REFRESH_STEP.SELECT);
  const scopedDb: IngestionScopedDb = async (fn) =>
    await baseDb(fn, {
      laneWaitMs: Math.max(0, Math.ceil(remainingCycleMs(deadline))),
      signal,
    });
  const selected = await Result.tryPromise(
    async () =>
      await scopedDb(async (tx) => {
        const now = await readDatabaseNow(tx);
        await scheduleUnscheduledSourcesTx({
          tx,
          now,
          unscheduled: await tx
            .select({ id: caseLawSources.id })
            .from(caseLawSources)
            .where(isNull(caseLawSources.storedTotalNextRefreshAt))
            .limit(SOURCE_READ_LIMIT),
        });
        // Waiting on the spacing is recorded on the selected row.
        const due = await selectMostOverdueSourceTx({
          tx,
          now,
          heldAs: ({ spacingOpen }) =>
            spacingOpen ? undefined : STORED_TOTAL_REFRESH_OUTCOME.SPACED,
        });
        return due === undefined ? undefined : { ...due, now };
      }),
  );
  if (Result.isError(selected)) {
    if (
      CorpusSchemaLaneUnavailableError.is(rejectionCause(selected.error)) ||
      signal.aborted
    ) {
      return "held";
    }
    observeFailure(selected.error, {
      sink: sourceStoredTotalSelectionFailure,
      ctx: { step: "refreshNextSourceStoredTotal.select" },
    });
    return "unavailable";
  }
  // Nothing due, or due and waiting on the spacing: not fresh, only waiting.
  if (selected.value === undefined || !selected.value.spacingOpen) {
    return "fresh";
  }
  return await refreshSourceStoredTotal({
    ...options,
    sourceId: selected.value.id,
    // A slot read as due is never empty; the fence reads an empty one as 0.
    selected: {
      at: selected.value.now,
      slot: selected.value.slot ?? new Date(0),
    },
  });
};

/** Every source's reported total, for coverage reporting. */
export const readSourceReportedTotals = async (
  scopedDb: ScopedDb,
): Promise<SourceReportedTotal[]> => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          adapterKey: caseLawSources.adapterKey,
          reportedTotal: caseLawSources.reportedTotal,
          reportedTotalAsOf: caseLawSources.reportedTotalAsOf,
          reportedTotalOrigin: caseLawSources.reportedTotalOrigin,
          publisherHeldUntilMs: openPublisherHoldUntilMs,
        })
        .from(caseLawSources)
        .orderBy(caseLawSources.adapterKey)
        .limit(SOURCE_READ_LIMIT),
  );
  return rows.map(({ publisherHeldUntilMs, ...total }) =>
    publisherHeldUntilMs === null ? total : { ...total, publisherHeldUntilMs },
  );
};

/** Run an operator's count sweep, subject to opt-in for publishers that require it. */
export const pollActiveSourceTotals = async <T>(
  keys: readonly string[],
  poll: (key: string) => Promise<T>,
  activation = readIngestionAdapterActivation(),
) => {
  const active = keys.filter((key) => !isOptInAdapterInactive(key, activation));
  const pending: Promise<T>[] = [];
  // Invoke directly so a synchronous callback failure stops dispatch.
  for (const key of active) {
    pending.push(poll(key));
  }
  return await Promise.all(pending);
};

/**
 * Hold a source that refused its count, under its row alone: the poll asks
 * most publishers without the ingestion lease. A key no source carries holds
 * nothing.
 */
export const holdSourceRefusedTotal = async ({
  adapterKey,
  error,
  scopedDb,
}: {
  adapterKey: string;
  error: Error;
  scopedDb: ScopedDb;
}): Promise<void> => {
  const source = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            id: caseLawSources.id,
            adapterKey: caseLawSources.adapterKey,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.adapterKey, adapterKey))
          .limit(1),
    )
  ).at(0);
  if (source === undefined) {
    return;
  }
  await extendPublisherRefusalHold({
    error,
    source,
    minimumHoldMs: undefined,
    scopedDb,
  });
};

export type SourceTotalProbeLease = Pick<
  CaseLawSourceIngestionLease,
  "beforeRemoteEffect" | "publisherHeldUntilMs"
> & {
  extendHold: (error: unknown) => Promise<void>;
};

type SourceTotalProbeLeaseOptions = {
  isDraining: () => boolean;
  minimumHoldMs: number;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
};

/** Bind the scheduled count to the same leased source configuration as ingestion. */
export const withSourceTotalProbeLease = async (
  {
    isDraining,
    minimumHoldMs,
    scopedDb,
    sourceId,
  }: SourceTotalProbeLeaseOptions,
  work: (lease: SourceTotalProbeLease) => Promise<SourceTotalCount | null>,
): Promise<SourceTotalCount | null> =>
  await withCaseLawSourceIngestionLease(
    { scopedDb, sourceId },
    async (lease) =>
      lease.source.enabled && !isDraining()
        ? await work({
            publisherHeldUntilMs: lease.publisherHeldUntilMs,
            beforeRemoteEffect: lease.beforeRemoteEffect,
            extendHold: async (error) => {
              await extendPublisherRefusalHold({
                error,
                lease,
                minimumHoldMs,
                scopedDb,
              });
            },
          })
        : null,
  );

const sourceStoredTotalHeartbeatFailure = failureSink({
  event: "case_law.source_stored_total.heartbeat_failed",
  expected: [],
});

/** One bound refresh runtime shares its admission budget and hold telemetry across runner cycles. */
type SourceStoredTotalMaintenanceOptions = {
  clock?: () => number;
  readEbsSignal?: () => Promise<Signal>;
  config?: HealthConfig;
};

export const createSourceStoredTotalMaintenanceRuntime = (
  scopedDb: IngestionScopedDb,
  {
    clock = () => Temporal.Now.instant().epochMilliseconds,
    readEbsSignal,
    config = loadGateHealthConfig(),
  }: SourceStoredTotalMaintenanceOptions = {},
) => {
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: scopedDb },
    tableName: "case_law_decisions",
    clock,
    config,
    warn: logger.warn,
    ...(readEbsSignal === undefined ? {} : { readEbsSignal }),
  });
  const acquireAdmission = createSourceStoredTotalAdmission({
    config,
    readVerdict: async ({ deadline }) =>
      await readVerdict({
        laneWaitMs: Math.max(
          0,
          Math.ceil(Math.min(config.readTimeoutMs, remainingCycleMs(deadline))),
        ),
        signal: deadline.signal,
      }),
  });
  return {
    scopedDb,
    acquireAdmission,
    emitHoldHeartbeat: async () =>
      await emitSourceStoredTotalHoldHeartbeats(scopedDb),
    observeHeartbeatFailure: (error: unknown) => {
      observeFailure(error, { sink: sourceStoredTotalHeartbeatFailure });
    },
  };
};

type SourceStoredTotalMaintenanceRuntime = ReturnType<
  typeof createSourceStoredTotalMaintenanceRuntime
>;

/** The count's own budget plus the reads and writes around it. */
const SOURCE_STORED_TOTAL_TURN_BUDGET_MS =
  SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 20_000;

/**
 * How long past its budget a turn may still run. The deadline aborts every
 * step at the budget, so a turn this late is stuck on a wait that ignores the
 * abort, and says so.
 */
const SOURCE_STORED_TOTAL_TURN_OVERRUN_MS = 30_000;

/**
 * One refresh of the most overdue source on a deadline of its own, the only
 * path that counts a source. Every turn logs how it ended: its result, the
 * last step it reached, its admission, and how long it took; a turn that
 * outlives its bound is logged as it overruns, then again as it ends.
 */
export const runSourceStoredTotalMaintenanceTurn = async (
  runtime: SourceStoredTotalMaintenanceRuntime,
  {
    budgetMs = SOURCE_STORED_TOTAL_TURN_BUDGET_MS,
    boundMs = budgetMs + SOURCE_STORED_TOTAL_TURN_OVERRUN_MS,
    abortEarlyOn,
    countSource,
  }: {
    budgetMs?: number;
    /** When a turn still running is logged as overrunning. */
    boundMs?: number;
    abortEarlyOn?: readonly AbortSignal[];
    countSource?: RefreshSourceStoredTotalOptions["countSource"];
  } = {},
): Promise<StoredTotalRefresh> => {
  if (
    !Number.isFinite(budgetMs) ||
    budgetMs < SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS
  ) {
    return panic("A stored-count turn needs at least the count's own budget");
  }
  const startedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  const deadline = startCycleDeadline({
    budgetMs,
    ...(abortEarlyOn === undefined ? {} : { abortEarlyOn }),
  });
  const turn: {
    step: StoredTotalRefreshStep;
    /** The latest answer; null while none is in or one is awaited. */
    admission: SourceStoredTotalAdmission | null;
    admissionPhase?: "reserve" | "start";
    admittedAfterMs?: number;
  } = { step: STORED_TOTAL_REFRESH_STEP.SELECT, admission: null };
  const turnFields = () => ({
    "storedTotalTurn.step": turn.step,
    "storedTotalTurn.elapsedMs": elapsedMs(),
    "storedTotalTurn.admission": turn.admission,
    "storedTotalTurn.admissionPhase": turn.admissionPhase ?? null,
    "storedTotalTurn.admittedAfterMs": turn.admittedAfterMs ?? null,
  });
  const refresh = refreshNextSourceStoredTotal({
    scopedDb: runtime.scopedDb,
    deadline,
    ...(countSource === undefined ? {} : { countSource }),
    onStep: (step) => {
      turn.step = step;
    },
    acquireAdmission: async (phase) => {
      // Set before the answer, so a turn that stalls in it names the phase.
      turn.admissionPhase = phase ?? "reserve";
      turn.admission = null;
      const admission = await runtime.acquireAdmission({
        deadline,
        ...(phase === undefined ? {} : { phase }),
      });
      turn.admission = admission;
      if (admission === "granted") {
        turn.admittedAfterMs ??= elapsedMs();
      }
      return admission;
    },
  });
  const overrun = Promise.withResolvers<"overran">();
  const bound = setTimeout(() => {
    overrun.resolve("overran");
  }, boundMs);
  let result: StoredTotalRefresh | "failed" = "failed";
  try {
    if ((await Promise.race([refresh, overrun.promise])) === "overran") {
      logger.warn("case_law.source_stored_total.turn_overran", turnFields());
    }
    // Awaited still, so two turns never run at once.
    result = await refresh;
    return result;
  } finally {
    clearTimeout(bound);
    logger.info("case_law.source_stored_total.turn", {
      "storedTotalTurn.result": result,
      ...turnFields(),
    });
  }
};

/** Retire the snapshot and any claim that could publish a pre-removal count. */
export const invalidateSourceStoredTotalTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  // audit: skip — source-count invalidation belongs to the canonical removal audit.
  const write = replayWrite(caseLawSources, {
    storedTotal: null,
    storedTotalAsOf: null,
    storedTotalAttemptedAt: null,
    storedTotalNextRefreshAt: sql`clock_timestamp()`,
    storedTotalHeldSince: null,
    // No refresh has reached the source as it now stands.
    storedTotalLastOutcome: null,
    storedTotalLastOutcomeSince: null,
  });
  await tx
    .update(caseLawSources)
    .set(write.set)
    .where(and(write.setWhere, eq(caseLawSources.id, sourceId)));
};
