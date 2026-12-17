import { panic, Result } from "better-result";
import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  like,
  lte,
  max,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  ADAPTER_KEYS,
  CASE_LAW_SOURCE_ROWS_BOUND,
  CASE_LAW_SOURCE_ROWS_INVARIANT,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { DAY_IN_MS, Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCoverageSlices,
  caseLawIngestionEvents,
  caseLawIngestionFailures,
  caseLawReconciliationItems,
  caseLawReconciliationWalks,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
} from "@/api/db/schema";
import type { SourceTotalOrigin } from "@/api/db/schema";
import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import {
  adapterParkOf,
  readAdapterFailureRunsIn,
} from "@/api/handlers/case-law/ingestion/adapter-park";
import {
  SLICE_LISTING_UNFINISHED,
  SLICE_NEVER_READ_AT,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  PUBLICATION_OPEN_MARKERS,
  PUBLICATION_RANGE_FAILURE,
  PUBLICATION_RANGE_PREFIX,
  publicationRangeLabel,
} from "@/api/lib/case-law/publication-ranges";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { escapeLike } from "@/api/lib/escape-like";
import { removalReconciliationCountsQuery } from "@/api/lib/legal-search/removal-reconciliation-store";
import {
  createUnrecognizedSourceReporter,
  SOURCE_REPORT_FEATURE,
  sourceRegistryMembership,
} from "@/api/lib/legal-search/source-registry-membership";
import { withdrawalHoldCensusQuery } from "@/api/lib/legal-search/withdrawal-hold-store";

/**
 * Durable listing and removal reconciliation for one source.
 *
 * Null for a source it has never touched. The handler cannot see adapters, so
 * it cannot ask whether a source has the capability; the absence of both a
 * ledger row and a parked item is the same answer either way — nothing has
 * been reconciled here.
 */
type SourceReconciliationStatus = {
  /** Slices surveyed at least once. */
  slices: number;
  /** Of those, slices holding fewer identities than the publisher listed. */
  shortSlices: number;
  /** Active slices whose last listing walk failed, including unsurveyed ones. */
  failedSlices: number;
  /** Slices owed a listing that no walk has finished yet; not failed. */
  unreadSlices: number;
  /** Listed decisions never tried yet: owed, not failed. */
  owed: number;
  /** Listed decisions awaiting another attempt after a failed one. */
  parked: number;
  /** Listed decisions the retry schedule gave up on; accounted for, not held. */
  terminal: number;
  pendingRemovals: number;
  unprobeable: number;
  /** When the earliest erasure still at work is next retried. */
  nextErasureRetryAt: string | null;
  /** Decisions whose text is withdrawn from publication. */
  withdrawnDecisions: number;
  /** Withdrawn decisions no owner's hold names at their instant; expected 0. */
  unownedWithdrawals: number;
  /** Holds naming a decision not withdrawn at their instant; expected 0. */
  staleWithdrawalHolds: number;
  /**
   * Holds whose owner's work is unfinished, each retried by its owner. A
   * document written onto such a decision meanwhile is stored, not served.
   */
  pendingWithdrawalHolds: number;
  /**
   * Holds on judgments that cannot be rebuilt from what is stored (no stored
   * payload, or no adapter that rebuilds one): withdrawn, counted, not
   * retried.
   */
  cannotRebuildWithdrawalHolds: number;
  /**
   * Holds of absorptions refused because the decision takes no more rows:
   * withdrawn, counted, not retried on a schedule.
   */
  refusedWithdrawalHolds: number;
  /** When the earliest pending absorption is next retried. */
  nextAbsorptionRetryAt: string | null;
  lastCheckedAt: string | null;
  inProgress?: {
    slice: string;
    phase: "listing" | "verification" | "applying";
    pagesDone: number;
    totalPages: number | null;
  };
};

type SourceStatus = {
  adapterKey: string;
  /**
   * False when neither an adapter nor a bulk import is registered for
   * `adapterKey`: a retired source, or
   * a seeded/test row. The corpus figures below are still that row's own, but
   * nothing will ingest into it, which is not visible from the numbers alone.
   */
  adapterRegistered: boolean;
  name: string;
  enabled: boolean;
  syncCursor: string | null;
  /**
   * Decisions held, as last counted by the ingestion pipeline
   * (`ingestion/source-totals.ts`), and when. Null until a source has been
   * counted; the two move together. Counting here instead would scan the
   * whole corpus on every read.
   */
  totalDecisions: number | null;
  totalDecisionsAsOf: string | null;
  /**
   * What the publisher reports holding, when that was observed, and where
   * the number came from. Null until the source has been measured; the three
   * always move together (see `ingestion/source-totals.ts`).
   */
  reportedTotal: number | null;
  reportedTotalAsOf: string | null;
  reportedTotalOrigin: SourceTotalOrigin | null;
  insertedLastHour: number;
  inserted24h: number;
  failures24h: number;
  /**
   * The last ingestion run for this source. Deliberately no error text: a
   * failure message is verbatim publisher or driver output, so the failure is
   * reported as `status` here and as the classified `topErrors` below.
   */
  lastEvent:
    | (Pick<
        typeof caseLawIngestionEvents.$inferSelect,
        "status" | "pauseReason"
      > & {
        inserted: number;
        skipped: number;
        durationMs: number;
        finishedAt: string;
        failed: boolean;
      })
    | null;
  topErrors: { errorType: string; count: number }[];
  reconciliation: SourceReconciliationStatus | null;
  /**
   * Set while the source is parked: its last cycles failed the same way with
   * nothing stored for long enough that it asks its publisher only once a day,
   * so it ingests nothing in between. Null when it runs on its own cadence.
   * No error text, for the reason `lastEvent` carries none.
   */
  park: SourcePark | null;
};

type SourcePark = {
  /** When the run of identical failed cycles began. */
  failingSince: string;
  /** Cycles in that run, the daily attempts included. */
  sameFailureCycles: number;
  /** When the source next asks its publisher. */
  nextAttemptAt: string;
};

type IngestionStatus = {
  sources: SourceStatus[];
  /** Sum of the per-source counts; null while any source is uncounted. */
  totalDecisions: number | null;
  /** Planner estimate; table statistics can lag newly written events. */
  estimatedTotalEvents: number;
  failures24h: number;
};

/** Error types reported per source, ranked by occurrences in the last day. */
const TOP_ERROR_TYPES_PER_SOURCE = 3;
const STATUS_STATEMENT_TIMEOUT_MS = 30_000;

/**
 * Everything the report says about one source beyond its own row. Every field
 * has a zero value, so a source no grouped read matched still reports the
 * figures it had before: nothing, rather than a hole.
 */
type SourceAggregate = {
  insertedLastHour: number;
  inserted24h: number;
  failures24h: number;
  topErrors: SourceStatus["topErrors"];
  lastEvent: SourceStatus["lastEvent"];
  park: SourcePark | null;
  slices: number;
  shortSlices: number;
  failedSlices: number;
  unreadSlices: number;
  lastCheckedAt: string | null;
  owed: number;
  parked: number;
  terminal: number;
  pendingRemovals: number;
  unprobeable: number;
  nextErasureRetryAt: string | null;
  withdrawnDecisions: number;
  unownedWithdrawals: number;
  staleWithdrawalHolds: number;
  pendingWithdrawalHolds: number;
  cannotRebuildWithdrawalHolds: number;
  refusedWithdrawalHolds: number;
  nextAbsorptionRetryAt: string | null;
  inProgress?: SourceReconciliationStatus["inProgress"];
};

type SourceAggregates = Map<SafeId<"caseLawSource">, SourceAggregate>;

const emptyAggregate = (): SourceAggregate => ({
  insertedLastHour: 0,
  inserted24h: 0,
  failures24h: 0,
  topErrors: [],
  lastEvent: null,
  park: null,
  slices: 0,
  shortSlices: 0,
  failedSlices: 0,
  unreadSlices: 0,
  lastCheckedAt: null,
  owed: 0,
  parked: 0,
  terminal: 0,
  pendingRemovals: 0,
  unprobeable: 0,
  nextErasureRetryAt: null,
  withdrawnDecisions: 0,
  unownedWithdrawals: 0,
  staleWithdrawalHolds: 0,
  pendingWithdrawalHolds: 0,
  cannotRebuildWithdrawalHolds: 0,
  refusedWithdrawalHolds: 0,
  nextAbsorptionRetryAt: null,
});

/**
 * Every source the caller asked about has an entry, because the map is seeded
 * from the same id list the reads are filtered by. A miss is a defect in that
 * pairing rather than a state a caller could handle.
 */
const requireAggregate = (
  aggregates: SourceAggregates,
  sourceId: SafeId<"caseLawSource">,
): SourceAggregate =>
  aggregates.get(sourceId) ??
  panic(`Ingestion status read no aggregate slot for source ${sourceId}`);

/** Each source reads one event id from the covering source/time index. */
export const latestIngestionEventsQuery = (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
) => {
  const latest = db
    .select({
      id: caseLawIngestionEvents.id,
    })
    .from(caseLawIngestionEvents)
    .where(eq(caseLawIngestionEvents.sourceId, caseLawSources.id))
    .orderBy(
      caseLawIngestionEvents.sourceId,
      desc(caseLawIngestionEvents.finishedAt),
      desc(caseLawIngestionEvents.id),
    )
    .limit(1)
    .as("latest_ingestion_event_id");

  return db
    .select({
      sourceId: caseLawSources.id,
      status: caseLawIngestionEvents.status,
      pauseReason: caseLawIngestionEvents.pauseReason,
      inserted: caseLawIngestionEvents.inserted,
      skipped: caseLawIngestionEvents.skipped,
      durationMs: caseLawIngestionEvents.durationMs,
      finishedAt: caseLawIngestionEvents.finishedAt,
      errorMessage: caseLawIngestionEvents.errorMessage,
    })
    .from(caseLawSources)
    .innerJoinLateral(latest, sql`true`)
    .innerJoin(caseLawIngestionEvents, eq(caseLawIngestionEvents.id, latest.id))
    .where(inArray(caseLawSources.id, sourceIds));
};

/** Each durable lane supplies its own source-scoped health counts. */
export const reconciliationCountsQuery = (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
) => {
  const splits = alias(caseLawCoverageSlices, "retry_publication_splits");
  const counts = db
    .select({
      owed: sql<number>`count(*) filter (where ${caseLawReconciliationItems.status} = ${RECONCILIATION_ITEM_STATUS.OWED})::int`.as(
        "owed",
      ),
      parked:
        sql<number>`count(*) filter (where ${caseLawReconciliationItems.status} = ${RECONCILIATION_ITEM_STATUS.PARKED})::int`.as(
          "parked",
        ),
      terminal:
        sql<number>`count(*) filter (where ${caseLawReconciliationItems.status} = ${RECONCILIATION_ITEM_STATUS.TERMINAL})::int`.as(
          "terminal",
        ),
    })
    .from(caseLawReconciliationItems)
    .leftJoin(
      splits,
      and(
        eq(splits.sourceId, caseLawReconciliationItems.sourceId),
        eq(
          splits.slice,
          sql`${caseLawReconciliationItems.slice} || ${`:${PUBLICATION_RANGE_FAILURE.split}`}`,
        ),
      ),
    )
    .where(
      and(
        eq(caseLawReconciliationItems.sourceId, caseLawSources.id),
        or(
          ne(caseLawSources.adapterKey, ADAPTER_KEYS.CZ_US),
          and(
            like(
              caseLawReconciliationItems.slice,
              `${escapeLike(PUBLICATION_RANGE_PREFIX)}%`,
            ),
            isNull(splits.slice),
          ),
        ),
      ),
    )
    .as("reconciliation_counts");

  const removalCounts = removalReconciliationCountsQuery(db, sourceIds).as(
    "removal_reconciliation_counts",
  );
  const holdCensus = withdrawalHoldCensusQuery(db, sourceIds).as(
    "withdrawal_hold_census",
  );
  return db
    .select({
      sourceId: caseLawSources.id,
      owed: counts.owed,
      parked: counts.parked,
      terminal: counts.terminal,
      pendingRemovals: removalCounts.pendingRemovals,
      unprobeable: removalCounts.unprobeable,
      nextErasureRetryAt: removalCounts.nextErasureRetryAt,
      withdrawnDecisions: holdCensus.withdrawnDecisions,
      unownedWithdrawals: holdCensus.unownedWithdrawals,
      staleWithdrawalHolds: holdCensus.staleHolds,
      pendingWithdrawalHolds: holdCensus.pendingHolds,
      cannotRebuildWithdrawalHolds: holdCensus.cannotRebuildHolds,
      refusedWithdrawalHolds: holdCensus.refusedHolds,
      nextAbsorptionRetryAt: holdCensus.nextAbsorptionRetryAt,
    })
    .from(caseLawSources)
    .innerJoinLateral(counts, sql`true`)
    .innerJoin(removalCounts, eq(removalCounts.sourceId, caseLawSources.id))
    .innerJoin(holdCensus, eq(holdCensus.sourceId, caseLawSources.id))
    .where(inArray(caseLawSources.id, sourceIds));
};

/**
 * Per-source summaries use grouped reads for recent, indexed windows. The
 * lifetime reconciliation counts use an index-only per-source aggregate.
 *
 * The reads run one after another rather than concurrently: a scoped-db
 * callback holds a single transaction connection, which carries one in-flight
 * statement at a time.
 */
/**
 * The park of each source whose last event failed; any other source cannot be
 * parked, so only those read their failure run, all in one statement.
 */
const readSourceParks = async (
  db: Transaction,
  aggregates: SourceAggregates,
  now: Date,
): Promise<void> => {
  const failing = [...aggregates]
    .filter(([, aggregate]) => aggregate.lastEvent?.failed === true)
    .map(([sourceId]) => sourceId);
  const runs = await readAdapterFailureRunsIn(db, failing);
  for (const [sourceId, run] of runs) {
    const park = adapterParkOf(run.park, now.getTime());
    requireAggregate(aggregates, sourceId).park =
      park === null
        ? null
        : {
            failingSince: new Date(park.failingSinceMs).toISOString(),
            sameFailureCycles: park.cycles,
            nextAttemptAt: new Date(park.untilMs).toISOString(),
          };
  }
};

type ReconciliationCountsRow = Awaited<
  ReturnType<typeof reconciliationCountsQuery>
>[number];

/** One source's standing reconciliation counts onto its aggregate. */
const applyReconciliationCounts = (
  aggregate: SourceAggregate,
  row: ReconciliationCountsRow,
) => {
  aggregate.owed = row.owed;
  aggregate.parked = row.parked;
  aggregate.terminal = row.terminal;
  aggregate.pendingRemovals = row.pendingRemovals;
  aggregate.unprobeable = row.unprobeable;
  aggregate.nextErasureRetryAt = row.nextErasureRetryAt?.toISOString() ?? null;
  aggregate.withdrawnDecisions = row.withdrawnDecisions;
  aggregate.unownedWithdrawals = row.unownedWithdrawals;
  aggregate.staleWithdrawalHolds = row.staleWithdrawalHolds;
  aggregate.pendingWithdrawalHolds = row.pendingWithdrawalHolds;
  aggregate.cannotRebuildWithdrawalHolds = row.cannotRebuildWithdrawalHolds;
  aggregate.refusedWithdrawalHolds = row.refusedWithdrawalHolds;
  aggregate.nextAbsorptionRetryAt =
    row.nextAbsorptionRetryAt?.toISOString() ?? null;
};

const readActiveContinuations = async (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
  now: Date,
) =>
  await boundedAll({
    invariant: CASE_LAW_SOURCE_ROWS_INVARIANT,
    max: CASE_LAW_SOURCE_ROWS_BOUND,
    table: "case_law_reconciliation_walks",
    query: (limit) =>
      db
        .select({
          sourceId: caseLawReconciliationWalks.sourceId,
          slice: caseLawReconciliationWalks.slice,
          phase: caseLawReconciliationWalks.phase,
          pagesDone: caseLawReconciliationWalks.pagesDone,
          totalPages: caseLawReconciliationWalks.totalPages,
        })
        .from(caseLawReconciliationWalks)
        .where(
          and(
            inArray(caseLawReconciliationWalks.sourceId, sourceIds),
            gt(
              caseLawReconciliationWalks.expiresAt,
              sql`${now.toISOString()}::timestamptz`,
            ),
          ),
        )
        .limit(limit),
  });

const reconciliationCoverageQuery = async (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
  publicationSourceIds: SafeId<"caseLawSource">[],
) => {
  const splits = alias(caseLawCoverageSlices, "publication_splits");
  const proofs = alias(caseLawCoverageSlices, "publication_proofs");
  const suffix = sql<string>`split_part(${caseLawCoverageSlices.slice}, ':', 3)`;
  const failureMarker = and(
    like(
      caseLawCoverageSlices.slice,
      `${escapeLike(PUBLICATION_RANGE_PREFIX)}%`,
    ),
    inArray(
      suffix,
      Object.values(PUBLICATION_OPEN_MARKERS).map(
        ({ suffix: marker }) => marker,
      ),
    ),
  );
  const recheck = eq(suffix, PUBLICATION_OPEN_MARKERS.recheck.suffix);
  const range = sql`case when ${failureMarker}
    then split_part(${caseLawCoverageSlices.slice}, ':', 1) || ':' || split_part(${caseLawCoverageSlices.slice}, ':', 2)
    else ${caseLawCoverageSlices.slice} end`;

  return await db
    .select({
      sourceId: caseLawCoverageSlices.sourceId,
      // Surveyed means listed at least once; a row that only ever failed
      // is counted under `failedSlices` alone.
      slices: sql<number>`count(*) filter (where not (${failureMarker}) and ${caseLawCoverageSlices.reported} is not null)::int`,
      shortSlices: sql<number>`count(*) filter (where not (${failureMarker}) and ${caseLawCoverageSlices.collected} < ${caseLawCoverageSlices.reported})::int`,
      // A slice whose listing no walk has finished is owed, not failed.
      failedSlices: sql<number>`count(distinct ${range}) filter (where ${failureMarker} or (${caseLawCoverageSlices.walkError} is not null and ${caseLawCoverageSlices.walkError} <> ${SLICE_LISTING_UNFINISHED}))::int`,
      // One listed before, whose later walk is unfinished, counts as surveyed.
      unreadSlices: sql<number>`count(*) filter (where ${caseLawCoverageSlices.walkError} = ${SLICE_LISTING_UNFINISHED} and ${caseLawCoverageSlices.reported} is null)::int`,
      // The never-read stamp is a scheduling value, not a time anything was
      // read: a slice read before keeps that time beside the stamp.
      lastCheckedAt: max(sql`case when ${recheck}
        then coalesce(${caseLawCoverageSlices.proofObservedAt}, ${caseLawCoverageSlices.checkedAt})
        when ${caseLawCoverageSlices.checkedAt} <= ${SLICE_NEVER_READ_AT.toISOString()}::timestamptz then ${caseLawCoverageSlices.proofObservedAt}
        else ${caseLawCoverageSlices.checkedAt} end`).mapWith(
        caseLawCoverageSlices.checkedAt,
      ),
    })
    .from(caseLawCoverageSlices)
    .leftJoin(
      splits,
      and(
        eq(splits.sourceId, caseLawCoverageSlices.sourceId),
        eq(
          splits.slice,
          sql`${range} || ${`:${PUBLICATION_RANGE_FAILURE.split}`}`,
        ),
      ),
    )
    .leftJoin(
      proofs,
      and(
        failureMarker,
        eq(proofs.sourceId, caseLawCoverageSlices.sourceId),
        eq(proofs.slice, range),
      ),
    )
    .where(
      and(
        inArray(caseLawCoverageSlices.sourceId, sourceIds),
        publicationSourceIds.length === 0
          ? undefined
          : or(
              notInArray(caseLawCoverageSlices.sourceId, publicationSourceIds),
              and(
                like(
                  caseLawCoverageSlices.slice,
                  `${escapeLike(PUBLICATION_RANGE_PREFIX)}%`,
                ),
                or(
                  sql`${suffix} = ''`,
                  and(
                    failureMarker,
                    or(
                      isNull(proofs.reported),
                      gte(
                        caseLawCoverageSlices.checkedAt,
                        sql`${timestampCasToken(proofs.checkedAt)}::timestamptz`,
                      ),
                    ),
                  ),
                ),
                isNull(splits.slice),
              ),
            ),
      ),
    )
    .groupBy(caseLawCoverageSlices.sourceId);
};

const readSourceAggregates = async ({
  db,
  oneDayAgo,
  oneHourAgo,
  sourceIds,
  now,
  publicationSourceIds,
}: {
  db: Transaction;
  oneDayAgo: Date;
  oneHourAgo: Date;
  sourceIds: SafeId<"caseLawSource">[];
  now: Date;
  publicationSourceIds: SafeId<"caseLawSource">[];
}): Promise<SourceAggregates> => {
  if (sourceIds.length === 0) {
    return new Map();
  }

  // Both cutoffs are cast in SQL so the comparison happens at the column's own
  // precision rather than at the millisecond a JS Date carries.
  const dayCutoff = sql`${oneDayAgo}::timestamptz`;
  const hourCutoff = sql`${oneHourAgo}::timestamptz`;

  // The hour window is a subset of the day window, so one pass over the day's
  // events answers both: the filter narrows the sum, the row set stays shared.
  const insertedRows = await db
    .select({
      sourceId: caseLawIngestionEvents.sourceId,
      lastHour: sql<number>`coalesce(sum(${caseLawIngestionEvents.inserted}) filter (where ${caseLawIngestionEvents.finishedAt} >= ${hourCutoff}), 0)::int`,
      lastDay: sql<number>`coalesce(sum(${caseLawIngestionEvents.inserted}), 0)::int`,
    })
    .from(caseLawIngestionEvents)
    .where(
      and(
        inArray(caseLawIngestionEvents.sourceId, sourceIds),
        gte(caseLawIngestionEvents.finishedAt, dayCutoff),
      ),
    )
    .groupBy(caseLawIngestionEvents.sourceId);

  const failureRows = await db
    .select({ sourceId: caseLawIngestionFailures.sourceId, total: count() })
    .from(caseLawIngestionFailures)
    .where(
      and(
        inArray(caseLawIngestionFailures.sourceId, sourceIds),
        gte(caseLawIngestionFailures.createdAt, dayCutoff),
      ),
    )
    .groupBy(caseLawIngestionFailures.sourceId);

  // Ranking inside the database keeps "top N per source" one statement; a
  // plain group-by would have to ship every error type to rank it here.
  const rankedFailures = db
    .select({
      sourceId: caseLawIngestionFailures.sourceId,
      errorType: caseLawIngestionFailures.errorType,
      total: count().as("error_type_total"),
      rank: sql<number>`row_number() over (partition by ${caseLawIngestionFailures.sourceId} order by count(*) desc)`.as(
        "error_type_rank",
      ),
    })
    .from(caseLawIngestionFailures)
    .where(
      and(
        inArray(caseLawIngestionFailures.sourceId, sourceIds),
        gte(caseLawIngestionFailures.createdAt, dayCutoff),
      ),
    )
    .groupBy(
      caseLawIngestionFailures.sourceId,
      caseLawIngestionFailures.errorType,
    )
    .as("ranked_failures");

  const topErrorRows = await db
    .select({
      sourceId: rankedFailures.sourceId,
      errorType: rankedFailures.errorType,
      total: rankedFailures.total,
    })
    .from(rankedFailures)
    .where(lte(rankedFailures.rank, TOP_ERROR_TYPES_PER_SOURCE))
    .orderBy(rankedFailures.sourceId, rankedFailures.rank)
    .limit(sourceIds.length * TOP_ERROR_TYPES_PER_SOURCE);

  const lastEventRows = await latestIngestionEventsQuery(db, sourceIds);
  const coverageRows = await reconciliationCoverageQuery(
    db,
    sourceIds,
    publicationSourceIds,
  );

  const reconciliationCounts = await reconciliationCountsQuery(db, sourceIds);
  const continuations = await readActiveContinuations(db, sourceIds, now);

  const aggregates: SourceAggregates = new Map(
    sourceIds.map((sourceId) => [sourceId, emptyAggregate()]),
  );

  for (const row of insertedRows) {
    const aggregate = requireAggregate(aggregates, row.sourceId);
    aggregate.insertedLastHour = row.lastHour;
    aggregate.inserted24h = row.lastDay;
  }
  for (const row of failureRows) {
    requireAggregate(aggregates, row.sourceId).failures24h = row.total;
  }
  for (const row of topErrorRows) {
    requireAggregate(aggregates, row.sourceId).topErrors.push({
      errorType: row.errorType,
      count: row.total,
    });
  }
  for (const row of lastEventRows) {
    requireAggregate(aggregates, row.sourceId).lastEvent = {
      status: row.status,
      pauseReason: row.pauseReason,
      inserted: row.inserted,
      skipped: row.skipped,
      durationMs: row.durationMs,
      finishedAt: row.finishedAt.toISOString(),
      failed: row.errorMessage !== null,
    };
  }
  for (const row of coverageRows) {
    const aggregate = requireAggregate(aggregates, row.sourceId);
    aggregate.slices = row.slices;
    aggregate.shortSlices = row.shortSlices;
    aggregate.failedSlices = row.failedSlices;
    aggregate.unreadSlices = row.unreadSlices;
    aggregate.lastCheckedAt = row.lastCheckedAt?.toISOString() ?? null;
  }
  for (const row of reconciliationCounts) {
    applyReconciliationCounts(requireAggregate(aggregates, row.sourceId), row);
  }
  for (const { sourceId, slice, ...progress } of continuations) {
    requireAggregate(aggregates, sourceId).inProgress = {
      slice: publicationRangeLabel(slice),
      ...progress,
    };
  }

  return aggregates;
};

export const getIngestionStatus = async (
  scopedDb: ScopedDb,
  options?: { now?: Date },
): Promise<IngestionStatus> => {
  const now =
    options?.now ?? new Date(Temporal.Now.instant().epochMilliseconds);
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const oneDayAgo = new Date(now.getTime() - DAY_IN_MS);

  return await scopedDb(async (db) => {
    await setSharedStatementTimeout(db, STATUS_STATEMENT_TIMEOUT_MS);
    const sources = await boundedAll({
      invariant: CASE_LAW_SOURCE_ROWS_INVARIANT,
      max: CASE_LAW_SOURCE_ROWS_BOUND,
      table: "case_law_sources",
      query: (limit) =>
        db
          .select({
            id: caseLawSources.id,
            adapterKey: caseLawSources.adapterKey,
            name: caseLawSources.name,
            syncCursor: caseLawSources.syncCursor,
            enabled: caseLawSources.enabled,
            storedTotal: caseLawSources.storedTotal,
            storedTotalAsOf: caseLawSources.storedTotalAsOf,
            reportedTotal: caseLawSources.reportedTotal,
            reportedTotalAsOf: caseLawSources.reportedTotalAsOf,
            reportedTotalOrigin: caseLawSources.reportedTotalOrigin,
          })
          .from(caseLawSources)
          .orderBy(caseLawSources.adapterKey)
          .limit(limit),
    });

    const aggregates = await readSourceAggregates({
      db,
      oneDayAgo,
      oneHourAgo,
      sourceIds: sources.map((source) => source.id),
      now,
      publicationSourceIds: sources
        .filter(({ adapterKey }) => adapterKey === ADAPTER_KEYS.CZ_US)
        .map(({ id }) => id),
    });
    await readSourceParks(db, aggregates, now);

    const sourceStatuses: SourceStatus[] = [];
    const reportUnrecognizedSource = createUnrecognizedSourceReporter(
      SOURCE_REPORT_FEATURE.ingestionStatus,
    );

    for (const source of sources) {
      const aggregate = requireAggregate(aggregates, source.id);
      const reconciliation: SourceReconciliationStatus | null =
        aggregate.slices === 0 &&
        aggregate.failedSlices === 0 &&
        aggregate.unreadSlices === 0 &&
        aggregate.owed === 0 &&
        aggregate.parked === 0 &&
        aggregate.terminal === 0 &&
        aggregate.pendingRemovals === 0 &&
        aggregate.withdrawnDecisions === 0 &&
        aggregate.staleWithdrawalHolds === 0 &&
        aggregate.inProgress === undefined
          ? null
          : {
              slices: aggregate.slices,
              shortSlices: aggregate.shortSlices,
              failedSlices: aggregate.failedSlices,
              unreadSlices: aggregate.unreadSlices,
              owed: aggregate.owed,
              parked: aggregate.parked,
              terminal: aggregate.terminal,
              pendingRemovals: aggregate.pendingRemovals,
              unprobeable: aggregate.unprobeable,
              nextErasureRetryAt: aggregate.nextErasureRetryAt,
              withdrawnDecisions: aggregate.withdrawnDecisions,
              unownedWithdrawals: aggregate.unownedWithdrawals,
              staleWithdrawalHolds: aggregate.staleWithdrawalHolds,
              pendingWithdrawalHolds: aggregate.pendingWithdrawalHolds,
              cannotRebuildWithdrawalHolds:
                aggregate.cannotRebuildWithdrawalHolds,
              refusedWithdrawalHolds: aggregate.refusedWithdrawalHolds,
              nextAbsorptionRetryAt: aggregate.nextAbsorptionRetryAt,
              lastCheckedAt: aggregate.lastCheckedAt,
              ...(aggregate.inProgress === undefined
                ? {}
                : { inProgress: aggregate.inProgress }),
            };

      const membership = sourceRegistryMembership(source.adapterKey);
      if (membership.type === "unrecognized") {
        reportUnrecognizedSource(source.adapterKey);
      }

      sourceStatuses.push({
        adapterKey: source.adapterKey,
        adapterRegistered: membership.type !== "unrecognized",
        name: source.name,
        enabled: source.enabled,
        syncCursor: source.syncCursor,
        totalDecisions: source.storedTotal,
        totalDecisionsAsOf: source.storedTotalAsOf?.toISOString() ?? null,
        reportedTotal: source.reportedTotal,
        reportedTotalAsOf: source.reportedTotalAsOf?.toISOString() ?? null,
        reportedTotalOrigin: source.reportedTotalOrigin,
        insertedLastHour: aggregate.insertedLastHour,
        inserted24h: aggregate.inserted24h,
        failures24h: aggregate.failures24h,
        lastEvent: aggregate.lastEvent,
        topErrors: aggregate.topErrors,
        reconciliation,
        park: aggregate.park,
      });
    }

    const storedTotals = sources.map((source) => source.storedTotal);
    const totalDecisions = storedTotals.every(
      (total): total is number => total !== null,
    )
      ? storedTotals.reduce((sum, total) => sum + total, 0)
      : null;

    const [eventEstimate] = await db
      .select({
        total: sql<number>`greatest(0, round(reltuples))::int`,
      })
      .from(sql`pg_class`)
      .where(sql`oid = 'case_law_ingestion_events'::regclass`)
      .limit(1);
    const estimatedTotalEvents =
      eventEstimate?.total ??
      panic("Missing ingestion events table statistics");

    const [totalFailures] = await db
      .select({ total: count() })
      .from(caseLawIngestionFailures)
      .where(
        gte(caseLawIngestionFailures.createdAt, sql`${oneDayAgo}::timestamptz`),
      );

    return {
      sources: sourceStatuses,
      totalDecisions,
      estimatedTotalEvents,
      failures24h: totalFailures?.total ?? 0,
    };
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Report case-law corpus ingestion health for operators. Per source: " +
    "adapter key and whether an adapter is still registered for it, enabled " +
    "flag, sync cursor, decisions held against the total the publisher " +
    "reports, decisions inserted in the last hour and last day, failures and " +
    "the top error types in the last day, the last ingestion event, and " +
    "standing reconciliation counts (slices surveyed, short slices, parked " +
    "and terminal items, pending removals and unprobeable identities, " +
    "erasures holding judgments withdrawn until their retry rebuilds them " +
    "and when the earliest is next retried), and " +
    "whether the source is parked: failing the same way for so long that it " +
    "asks its publisher once a day, since when, and its next attempt. The fleet event total is an estimate from database " +
    "statistics and may lag recent writes. Requires organization audit-log access.",
  // Operator-only ingestion observability: `auditLog: ["read"]` is held solely
  // by owner/admin (see `packages/permissions`), matching the admin/owner gate
  // this route used to carry as a route-level `onBeforeHandle`. Declaring it in
  // the handler config means the safe-handler wrapper enforces it for BOTH the
  // REST route and the generic capability executors path, so neither bypasses the
  // gate. Keep this as the single source of the role check for this endpoint.
  permissions: { auditLog: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "public",
    reason: "legal_corpus_admin",
    consumesServices: true,
  },
  access: "read",
} satisfies HandlerConfig;

const getCaseLawIngestionStatus = createSafeRootHandler(
  config,
  async function* ({ scopedDb }) {
    const response = yield* Result.await(
      Result.tryPromise(async () => await getIngestionStatus(scopedDb)),
    );

    return Result.ok(response);
  },
);

export default getCaseLawIngestionStatus;
