import { panic, Result } from "better-result";
/**
 * One unit of listing reconciliation for one source.
 *
 * A forward-only crawl cursor is the only record of what it saw, so anything a
 * page dropped while the cursor moved past it is never revisited. Where a
 * publisher can be asked what it lists for a slice independently of that
 * cursor, the question becomes answerable: enumerate the slice, key each item
 * the way the ingest would key it, and compare against the identities already
 * held. The difference is the work.
 *
 * The hunt has to end. An item the publisher lists but never serves would
 * otherwise keep its slice short forever and be re-fetched on every visit, so
 * an unavailable item is parked on a widening schedule with capped backoff.
 * Only an explicit unkeyable outcome retires an item; repeated failure never
 * proves a listed document permanently absent. A retired item counts as
 * accounted for, which is what lets a slice settle and stay settled.
 *
 * Everything here runs under the source's ingestion lease, because it writes
 * through the same `processDecision` a crawl feeds and must not interleave
 * with one. Ledger semantics for a reconciled source are owned here:
 * `reported` is the distinct keyable identities the publisher listed for the
 * slice, `collected` is how many of those are held. Items with nothing to key
 * on are counted in the summary and excluded from both, since a slice that
 * counted them could never settle.
 */
import type { SQL } from "drizzle-orm";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  min,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type {
  HeldRowRules,
  IngestionResult,
  ListingIdentity,
  PendingReconciliationPart,
  ReconciliationListingItem,
  SourceAdapter,
  SourceReconciliation,
  StoredRawReparseInput,
  StoredRawResultReader,
  WholeSourceSlice,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  listingIdentityKey,
  parseListingIdentityKey,
  SOURCE_TOTAL_BASIS,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  heldDocumentFailureState,
  orderedDocumentHoldState,
  publisherPartHoldKey,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { sanitizeQueryErrorText } from "@stll/errors";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { abortableSleep } from "@/api/handlers/case-law/ingestion/abortable-sleep";
import {
  documentRequestsLeft,
  recordSliceCoverage,
  recordSliceWalkFailure,
  touchSliceCoverages,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  isHeldPublisherPartDeferral,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  createSourceContractResolver,
  type SourceContractResolver,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { readStoredRawFromS3 } from "@/api/handlers/case-law/ingestion/pipeline/stored-raw";
import { processSupplement } from "@/api/handlers/case-law/ingestion/pipeline/supplement";
import { writeOrderedDocumentHold } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import {
  planPublicationUnit,
  publicationFloorConfig,
} from "@/api/handlers/case-law/ingestion/publication-reconciliation";
import {
  extendPublisherRefusalHold,
  isPublisherRefusalHeld,
} from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import type {
  FailedSliceCandidate,
  LedgerSlice,
  ReconciliationWorkUnit,
  SliceWalkReason,
  WholeSourceLedger,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import {
  floorSliceWalk,
  partitionShortSliceCandidates,
  RECONCILIATION_FAILED_SLICE_RETRY_MS,
  RECONCILIATION_SETTLED_RECHECK_MS,
  RECONCILIATION_SLICE_STALE_MS,
  selectReconciliationWorkUnit,
  SLICE_WALK_REASON,
  tipWindowSlices,
  wholeSourceBacklogOf,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import {
  type ListedSlice,
  listReconciliationSlice,
  MAX_SLICE_PAGES,
  SLICE_LISTING_PASSES,
  SLICE_LISTING_PROOF,
} from "@/api/handlers/case-law/ingestion/slice-listing";
import {
  setSourceReportedTotal,
  sourceTotalOriginOf,
} from "@/api/handlers/case-law/ingestion/source-totals";
import type { SafeId } from "@/api/lib/branded-types";
import { censusScope } from "@/api/lib/case-law/completeness-census";
import { recordCompletenessCensus } from "@/api/lib/case-law/completeness-census-writer";
import { decisionAbsorptionSql } from "@/api/lib/case-law/decision-absorption";
import { selectAttachmentDocumentIds } from "@/api/lib/case-law/held-attachment-reads";
import {
  PUBLICATION_APPLY_MS,
  PUBLICATION_LISTING_MS,
  PUBLICATION_PAGE_ALLOWANCE_MS,
  PUBLICATION_RANGE_FAILURE,
  PUBLICATION_SETTLEMENT_MS,
  publicationFailureKey,
  publicationMonthWalk,
  publicationRange,
} from "@/api/lib/case-law/publication-ranges";
import {
  rowHoldsDocumentFor,
  supplementIsMergedFor,
} from "@/api/lib/case-law/stored-payload";
import {
  closeWholeSourceRequestDay,
  reserveWholeSourceDocumentRequests,
} from "@/api/lib/case-law/whole-source-request-ledger";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import {
  errorFingerprint,
  errorSystemFields,
  errorTag,
} from "@/api/lib/errors/utils";
import type {
  RenewingCaseLawSourceIngestionLease as ReconciliationLease,
  WaitForSourceLeaseTimer,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  SOURCE_LEASE_LOSS_MESSAGE,
  withRenewingCaseLawSourceIngestionLease,
  writeCaseLawSourceLeaseRenewal,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  storedObservationHasDetail,
  storedObservationIsListingOnly,
} from "@/api/lib/legal-search/partial-observation-sql";
import {
  fingerprintReconciliationPayload,
  reconciliationRevisionFingerprint,
} from "@/api/lib/legal-search/reconciliation-payload";
import {
  closeLegacyAnnualItems,
  countTerminalReconciliationItemsBySlice,
  countTrackedReconciliationItems,
  deferParkedSliceRetries,
  hasLegacyAnnualItems,
  isActiveReconciliationPartRetry,
  isolatedReconciliationPart,
  parkReconciliationItem,
  type ParkReconciliationItemResult,
  pruneUnlistedReconciliationItems,
  RECONCILIATION_PART_RETRY,
  refreshTrackedReconciliationItems,
  resolveReconciliationItem,
  resolveReconciliationItems,
  retireReconciliationItem,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { pgErrorFields } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

/** Parked items rebuilt in one unit; each costs a publisher fetch. */
const PARKED_RETRY_BATCH = 25;
/**
 * Decisions ingested per slice walk unless the unit says otherwise. A slice
 * the source barely stored can be missing hundreds; the cap keeps one unit
 * finite, and the slice records short afterwards, so it is selected again
 * rather than forgotten.
 */
const DEFAULT_SLICE_INGEST_BUDGET = 50;
/**
 * The most a unit may be asked to ingest. One walk holds the source lease for
 * its whole run, so the option is bounded here rather than trusted.
 *
 * A count is not a clock: this bounds how many documents a unit fetches, not
 * how long they take. `RECONCILIATION_INGEST_BUDGET_MS` is what keeps a unit
 * inside the caller's deadline.
 */
export const MAX_SLICE_INGEST_BUDGET = 1000;
/** Identity lookups per query, matching the publishers' own page size. */
const HELD_LOOKUP_CHUNK = 100;
/** Short ledger rows examined per unit when looking for an unsettled one. */
const SHORT_SLICE_CANDIDATES = 25;
/**
 * Politeness pause between listing requests. A slice is several requests and
 * a full history is thousands of them, so without a floor the survey would
 * hit a publisher harder than the crawl it reconciles.
 */
const LIST_DELAY_MS = 200;
/**
 * One listing request, wire time and queueing together.
 *
 * Behind a publisher request gate most of this is the queue: a Czech
 * Constitutional Court listing is three requests, each waiting its NALUS slot
 * at eighteen seconds. A timeout that did not clear the gate would abort every
 * listing of a gated source and leave it unreconcilable rather than merely
 * slow, which is the failure this walk's deliberately missing clock exists to
 * avoid.
 */
const LIST_TIMEOUT_MS = 5 * 60_000;
/** Tracked rows removed when pruning a completed listing walk. */
const PRUNE_ROW_LIMIT = 1000;
/**
 * One item's build; nothing in it should take longer. Sized like
 * {@link LIST_TIMEOUT_MS} for the same reason: a gated source's item is
 * several requests, and each waits its publisher slot behind whatever the
 * crawl has already reserved.
 */
const ITEM_FETCH_TIMEOUT_MS = 5 * 60_000;
/**
 * Wall-clock the INGEST phase may spend before it stops fetching documents.
 *
 * The count ceilings above bound requests, not time: every document may spend
 * `ITEM_FETCH_TIMEOUT_MS` before it settles, so a budget's worth of them is
 * hours of lawful work, not the minutes the politeness gap alone suggests. The
 * caller runs a unit under a hard deadline that exits the process on the theory
 * that anything slower is wedged, so work that can outlast that deadline while
 * progressing is indistinguishable from a hang, and the walk that would have
 * finished is killed along with every other loop sharing the process.
 *
 * Bounding the ingest phase is safe because stopping is already a modelled
 * state: what it did not reach is `deferred` exactly as when the count budget
 * runs out, the slice records short, and the next unit resumes there.
 *
 * The LISTING phase deliberately has no such budget. It has nowhere to resume
 * from: `walkSlice` always starts at page 0, no page cursor is persisted, and a
 * partial listing may not be written (see the page ceiling). Cutting listing
 * off on a clock would turn a slice that lists slowly into one that restarts,
 * throws at the same page, and is never reconciled at all -- strictly worse
 * than letting it finish. So listing is bounded by `MAX_SLICE_PAGES` alone, and
 * the caller's deadline is derived to sit above that, not underneath it.
 */
export const RECONCILIATION_INGEST_BUDGET_MS = 30 * 60_000;
/**
 * The longest a lawful listing can take: both passes of the identity proof,
 * every page of each spending its timeout, the politeness pause separating
 * pages and the two passes. Exported because the caller's hard
 * deadline has to clear it -- a backstop for a wedged await must sit above
 * everything a healthy unit can do, and a complete listing of a large slice is
 * the slowest of those things.
 */
export const RECONCILIATION_LISTING_WORST_CASE_MS =
  SLICE_LISTING_PASSES.identities *
    MAX_SLICE_PAGES *
    (LIST_DELAY_MS + LIST_TIMEOUT_MS) +
  LIST_DELAY_MS;
/**
 * Headroom on top of the phases above: the request already in flight when the
 * ingest budget runs out, plus the ledger writes that close the unit.
 * Comfortably above `ITEM_FETCH_TIMEOUT_MS`, which is the longest of them.
 */
export const RECONCILIATION_UNIT_SETTLE_MS = 15 * 60_000;

type ReconciliationUnitSummary = {
  unit: ReconciliationWorkUnit["type"];
  reason: SliceWalkReason | null;
  slice: string | null;
  /** Items the publisher listed, including repeats and unkeyable ones. */
  listed: number;
  /** Distinct keyable identities; this is what the ledger's `reported` is. */
  keyable: number;
  unidentifiable: number;
  duplicate: number;
  heldBefore: number;
  /**
   * Listed identities that are missing but already tracked, so this walk left
   * them to the due-retry path instead of re-fetching them.
   */
  scheduled: number;
  written: number;
  parked: number;
  terminal: number;
  resolved: number;
  failed: number;
  /** Misses left for the next visit because this unit's budget ran out. */
  deferred: number;
  /** Retired rows dropped because the slice no longer lists their identity. */
  pruned: number;
};

const emptySummary = (
  unit: ReconciliationWorkUnit["type"],
): ReconciliationUnitSummary => ({
  unit,
  reason: null,
  slice: null,
  listed: 0,
  keyable: 0,
  unidentifiable: 0,
  duplicate: 0,
  heldBefore: 0,
  scheduled: 0,
  written: 0,
  parked: 0,
  terminal: 0,
  resolved: 0,
  failed: 0,
  deferred: 0,
  pruned: 0,
});

/**
 * What one unit produced. `leased` is not a failure: another writer holds the
 * source, so this iteration has no work and the next one asks again.
 */
export type ReconciliationUnitOutcome =
  | { type: "worked"; summary: ReconciliationUnitSummary }
  | { type: "idle" }
  | { type: "leased" }
  | {
      type: "aborted";
      cause?:
        | {
            type: "lease-lost";
            reason: keyof typeof SOURCE_LEASE_LOSS_MESSAGE;
            adapterKey: string;
            sourceId: SafeId<"caseLawSource">;
            slice: string | null;
            message: string;
          }
        | {
            type: "cannot-fit";
            adapterKey: string;
            slice: string;
            split: boolean;
          }
        | {
            type: "needs-wider-budget" | "wide-listing-failed";
            adapterKey: string;
            slice: string;
          };
    }
  /**
   * The source states something no unit can act on — today, a sweep floor
   * that is no slice of this source. Nothing was walked, and nothing will be
   * until an operator changes the row: obeying the value would sweep a range
   * nobody chose, and ignoring it would sweep the range the source excluded
   * while every turn still reported success.
   */
  | { type: "misconfigured" };

/**
 * How long this process holds a slice whose walk threw before offering it
 * again. The ledger records the failure durably and re-tests it on its own
 * cadence (`RECONCILIATION_FAILED_SLICE_RETRY_MS`, and the tip's own
 * staleness for tip slices); this hold is the process's short memory of a
 * failure it has just seen, so a walk whose ledger write itself failed is not
 * handed straight back. An hour: short against the daily cadences, long
 * enough that a slice nothing can serve costs its source one turn an hour
 * instead of one a minute.
 */
const RECONCILIATION_SLICE_RETRY_MS = 60 * 60_000;

/** Longest `walk_error` text recorded; the ledger is a note, not a log. */
const WALK_ERROR_MAX_LENGTH = 500;

/** The failure as the ledger records it: its tag, then its message. */
const describeWalkError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return `${errorTag(error)}: ${message}`.slice(0, WALK_ERROR_MAX_LENGTH);
};

/**
 * When each slice whose walk threw may be tried again, by slice.
 *
 * Held by the caller, one map per source, for the same reason the loop holds
 * its per-source failure deadlines: the state is about this process's recent
 * attempts, not about the corpus, and a restart is entitled to try everything
 * once more.
 */
export type SliceRetrySchedule = Map<string, number>;

export type ReconciliationWorkUnitOptions = {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  reconciliation: SourceReconciliation;
  /**
   * The adapter's replay of a stored payload. A listed supplement is placed
   * by writing its judgment again from the judgment's stored payload, so a
   * source whose listing yields supplements needs it.
   */
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  now: () => Date;
  /** Gap between two document fetches; the loop's politeness contract. */
  fetchDelayMs: number;
  /**
   * Decisions one slice walk may ingest, at most `MAX_SLICE_INGEST_BUDGET`;
   * `DEFAULT_SLICE_INGEST_BUDGET` when absent. Deployment configuration like the fetch delay: a walk lists the
   * whole slice whatever the budget, so the budget sets how much of one
   * listing a unit turns into writes before its deadline.
   */
  sliceIngestBudget?: number | undefined;
  sleep: (ms: number) => Promise<void>;
  /** Read and updated in place; see `SliceRetrySchedule`. */
  sliceRetries: SliceRetrySchedule;
  /** Stored-raw reader; injectable for bounded repair work. */
  readStoredRaw?: StoredRawResultReader | undefined;
  signal?: AbortSignal | undefined;
  waitForLeaseTimer?: WaitForSourceLeaseTimer | undefined;
};

const isSignalAborted = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true;

type KeyedListingItem = ReconciliationListingItem & {
  identityKey: string;
  /** The slice this item was listed in; where a park records it. */
  slice: string;
};

/**
 * Run `visit` over the values in bounded chunks, one chunk at a time.
 *
 * The chunking is the point: a listing walk asks about as many identities as
 * the publisher paged, and one `IN` list of that size is an unbounded query.
 * Sequential rather than fanned out, so a walk cannot take the whole
 * connection pool from the crawl running beside it.
 */
const forEachChunk = async <T>(
  values: readonly T[],
  visit: (chunk: T[]) => Promise<void>,
): Promise<void> => {
  for (const itemBatch of chunkItems(values, HELD_LOOKUP_CHUNK)) {
    await visit(itemBatch);
  }
};

/**
 * The extra condition `heldRequiresDetail` adds to a held lookup, or nothing.
 *
 * Both halves of the identity index take it, and that is the point: a filter
 * applied to one query and not the other would make a source's heldness mean
 * two different things depending on whether the publisher happened to state a
 * document id for the item.
 */
const detailCondition = (
  requireDetail: boolean,
  rowRules: HeldRowRules | undefined,
): SQL | undefined => {
  const recheck = rowRules?.recheck;
  // A row stating a recheck value is asked for again, whatever it holds.
  const settledRecord =
    recheck === undefined
      ? undefined
      : notInArray(
          sql<string>`coalesce(jsonb_extract_path_text(${caseLawDecisions.metadata}, ${recheck.metadataKey}), '')`,
          [...recheck.values],
        );
  if (!requireDetail) {
    return settledRecord;
  }
  const withoutDocument = rowRules?.withoutDocument;
  const hasDetail = storedObservationHasDetail(caseLawDecisions.metadata);
  const held =
    withoutDocument === undefined
      ? hasDetail
      : or(
          hasDetail,
          inArray(
            sql<string>`jsonb_extract_path_text(${caseLawDecisions.metadata}, ${withoutDocument.metadataKey})`,
            [...withoutDocument.reasons],
          ),
        );
  return settledRecord === undefined ? held : and(held, settledRecord);
};

const MAX_TEXTLESS_DETAIL_RECHECKS_PER_WORK_UNIT = 200;

type TextlessHeldDueWhereOptions = {
  sourceId: SafeId<"caseLawSource">;
  before: Date;
  recheck: NonNullable<SourceReconciliation["textlessHeldRecheck"]>;
};

const textlessHeldDueWhere = ({
  sourceId,
  before,
  recheck,
}: TextlessHeldDueWhereOptions) =>
  and(
    eq(caseLawDecisions.sourceId, sourceId),
    isNull(caseLawDecisions.fulltext),
    storedObservationIsListingOnly(caseLawDecisions.metadata),
    inArray(
      sql<string>`jsonb_extract_path_text(${caseLawDecisions.metadata}, ${recheck.metadataKey})`,
      [...recheck.values],
    ),
    or(
      isNotNull(caseLawDecisions.sourceRawS3Key),
      isNotNull(caseLawDecisions.sourceRaw),
    ),
    isNull(caseLawDecisions.redactedAt),
    sql`${decisionAbsorptionSql(caseLawDecisions.metadata)} IS NULL`,
    lt(
      sql<Date>`coalesce(${caseLawDecisions.textlessDetailRecheckedAt}, ${caseLawDecisions.updatedAt})`,
      before,
    ),
  );

const textlessHeldRecheckCutoff = (
  now: Date,
  recheck: NonNullable<SourceReconciliation["textlessHeldRecheck"]>,
): Date => {
  if (!Number.isInteger(recheck.minimumAgeDays) || recheck.minimumAgeDays < 7) {
    panic(`textless detail minimum age must be at least seven days`);
  }
  if (
    !Number.isInteger(recheck.perWorkUnitLimit) ||
    recheck.perWorkUnitLimit < 1 ||
    recheck.perWorkUnitLimit > MAX_TEXTLESS_DETAIL_RECHECKS_PER_WORK_UNIT
  ) {
    panic(
      `textless detail recheck limit must be in 1..${MAX_TEXTLESS_DETAIL_RECHECKS_PER_WORK_UNIT}`,
    );
  }
  return new Date(now.getTime() - recheck.minimumAgeDays * DAY_IN_MS);
};

type TextlessHeldRecheckQueryOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  recheck: NonNullable<SourceReconciliation["textlessHeldRecheck"]>;
};

type TextlessHeldSelectionOptions = {
  sourceId: SafeId<"caseLawSource">;
  recheck: NonNullable<SourceReconciliation["textlessHeldRecheck"]>;
  tx: Transaction;
  before: Date;
  limit: number;
};

export const textlessHeldRecheckSelection = ({
  tx,
  sourceId,
  before,
  recheck,
  limit,
}: TextlessHeldSelectionOptions) =>
  tx
    .select({
      id: caseLawDecisions.id,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      caseNumber: caseLawDecisions.caseNumber,
      language: caseLawDecisions.language,
      court: caseLawDecisions.court,
      ecli: caseLawDecisions.ecli,
      decisionDate: caseLawDecisions.decisionDate,
      decisionType: caseLawDecisions.decisionType,
      sourceUrl: caseLawDecisions.sourceUrl,
      documentUrl: caseLawDecisions.documentUrl,
      metadata: caseLawDecisions.metadata,
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      sourceRawContentType: caseLawDecisions.sourceRawContentType,
      sourceRaw: caseLawDecisions.sourceRaw,
      updatedAt: caseLawDecisions.updatedAt,
    })
    .from(caseLawDecisions)
    .where(textlessHeldDueWhere({ sourceId, before, recheck }))
    .orderBy(
      asc(
        sql`coalesce(${caseLawDecisions.textlessDetailRecheckedAt}, ${caseLawDecisions.updatedAt})`,
      ),
      asc(caseLawDecisions.id),
    )
    .limit(limit);

const hasDueTextlessHeldRecheck = async ({
  scopedDb,
  sourceId,
  now,
  recheck,
}: TextlessHeldRecheckQueryOptions): Promise<boolean> => {
  const before = textlessHeldRecheckCutoff(now, recheck);
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(textlessHeldDueWhere({ sourceId, before, recheck }))
        .orderBy(
          asc(
            sql`coalesce(${caseLawDecisions.textlessDetailRecheckedAt}, ${caseLawDecisions.updatedAt})`,
          ),
          asc(caseLawDecisions.id),
        )
        .limit(1),
  );
  return rows.length > 0;
};

const selectDueTextlessHeldRechecks = async ({
  scopedDb,
  sourceId,
  now,
  recheck,
}: TextlessHeldRecheckQueryOptions) => {
  const before = textlessHeldRecheckCutoff(now, recheck);
  return await scopedDb(
    async (tx) =>
      await textlessHeldRecheckSelection({
        tx,
        sourceId,
        before,
        recheck,
        limit: recheck.perWorkUnitLimit,
      }),
  );
};

type ClaimTextlessHeldRecheckOptions = TextlessHeldRecheckQueryOptions & {
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

const claimTextlessHeldRechecks = async ({
  scopedDb,
  sourceId,
  now,
  recheck,
  decisionIds,
}: ClaimTextlessHeldRecheckOptions) => {
  if (decisionIds.length === 0) {
    return new Set(decisionIds);
  }
  const before = textlessHeldRecheckCutoff(now, recheck);
  const claimed = await scopedDb(
    async (tx) =>
      // audit: skip - durable per-row scheduler backoff bookkeeping
      await tx
        .update(caseLawDecisions)
        .set({
          textlessDetailRecheckedAt: now,
          updatedAt: sql`${caseLawDecisions.updatedAt}`,
        })
        .where(
          and(
            sql`${caseLawDecisions.id} = ANY(ARRAY[${sql.join(
              decisionIds.map((id) => sql`${id}`),
              sql`, `,
            )}]::uuid[])`,
            textlessHeldDueWhere({ sourceId, before, recheck }),
          ),
        )
        .returning({ id: caseLawDecisions.id }),
  );
  return new Set(claimed.map(({ id }) => id));
};

type HeldDocumentIdsOptions = {
  sourceId: SafeId<"caseLawSource">;
  documentIds: readonly string[];
  /** See `SourceReconciliation.heldRequiresDetail`. */
  requireDetail: boolean;
  /** See `SourceReconciliation.heldWithoutDocument` and `recheckHeld`. */
  rowRules?: HeldRowRules | undefined;
};

/**
 * Which of these publisher document ids this source already holds, placed
 * where it belongs: a decision row of its own, or a supplement its judgment's
 * document holds in its current version with no standalone row left beside
 * it. A merged supplement with no standalone row is held; one with an
 * unabsorbed, unredacted standalone row is listed again for absorption. A
 * supplement stored but not placed, with no held standalone row, is listed
 * again. So is an unmerged supplement with a textless, unmarked, unredacted
 * standalone row that was not intentionally stored as listing-only.
 *
 * An absorbed or redacted row counts as held whatever `requireDetail` says:
 * that is what took its detail, and a walk has nothing to place there.
 */
const selectHeldDocumentIds = async (
  scopedDb: ScopedDb,
  { documentIds, requireDetail, sourceId, rowRules }: HeldDocumentIdsOptions,
): Promise<string[]> => {
  if (documentIds.length === 0) {
    return [];
  }
  const detail = detailCondition(requireDetail, rowRules);
  const { decisions, supplements, attached } = await scopedDb(async (tx) => ({
    decisions: await tx
      .select({
        sourceDocumentId: caseLawDecisions.sourceDocumentId,
        hasDetail:
          detail === undefined ? sql<boolean>`true` : sql<boolean>`${detail}`,
        hasStoredDocument: rowHoldsDocumentFor(caseLawDecisions),
        hasStoredDetail: sql<boolean>`${storedObservationHasDetail(caseLawDecisions.metadata)}`,
        // Taken out of the corpus by absorption or by a takedown: either
        // way settled, and nothing a listing walk could place again.
        settled: sql<boolean>`${decisionAbsorptionSql(caseLawDecisions.metadata)} is not null or ${caseLawDecisions.redactedAt} is not null`,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          inArray(caseLawDecisions.sourceDocumentId, [...documentIds]),
        ),
      )
      .limit(documentIds.length),
    supplements: await tx
      .select({
        sourceDocumentId: caseLawDecisionSupplements.sourceDocumentId,
        merged: supplementIsMergedFor(caseLawDecisionSupplements),
      })
      .from(caseLawDecisionSupplements)
      .where(
        and(
          eq(caseLawDecisionSupplements.sourceId, sourceId),
          inArray(caseLawDecisionSupplements.sourceDocumentId, [
            ...documentIds,
          ]),
        ),
      )
      .limit(documentIds.length),
    attached: await selectAttachmentDocumentIds(tx, { sourceId, documentIds }),
  }));
  const supplementStateById = new Map(
    supplements.map(
      (row) =>
        [row.sourceDocumentId, row.merged ? "merged" : "unmerged"] as const,
    ),
  );
  const rowsById = new Map(
    decisions.flatMap((row) =>
      row.sourceDocumentId === null ? [] : [[row.sourceDocumentId, row]],
    ),
  );
  return documentIds.filter((sourceDocumentId) => {
    const row = rowsById.get(sourceDocumentId);
    // A record settled as an attachment to another source's decision.
    if (row === undefined && attached.has(sourceDocumentId)) {
      return true;
    }
    const supplementState = supplementStateById.get(sourceDocumentId);
    if (supplementState === "merged") {
      return row === undefined || row.settled;
    }
    if (
      row !== undefined &&
      supplementState === "unmerged" &&
      !row.settled &&
      row.hasStoredDetail &&
      !row.hasStoredDocument
    ) {
      return false;
    }
    return row !== undefined && (row.hasDetail || row.settled);
  });
};

type HeldCaseNumbersOptions = {
  sourceId: SafeId<"caseLawSource">;
  language: string;
  caseNumbers: readonly string[];
  /** See `SourceReconciliation.heldRequiresDetail`. */
  requireDetail: boolean;
  /** See `SourceReconciliation.heldWithoutDocument` and `recheckHeld`. */
  rowRules?: HeldRowRules | undefined;
};

/**
 * The same question for the fallback half of the identity index: rows stored
 * without a publisher document id are keyed on the docket and the language, so
 * only those rows can answer for a listing item that carries no id.
 */
const selectHeldCaseNumbers = async (
  scopedDb: ScopedDb,
  {
    caseNumbers,
    language,
    requireDetail,
    sourceId,
    rowRules,
  }: HeldCaseNumbersOptions,
): Promise<string[]> => {
  if (caseNumbers.length === 0) {
    return [];
  }
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({ caseNumber: caseLawDecisions.caseNumber })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            inArray(caseLawDecisions.caseNumber, [...caseNumbers]),
            eq(caseLawDecisions.language, language),
            isNull(caseLawDecisions.sourceDocumentId),
            detailCondition(requireDetail, rowRules),
          ),
        )
        .limit(caseNumbers.length),
  );
  return rows.map((row) => row.caseNumber);
};

/**
 * Record a held row under the same key its listing item would produce. The
 * key is never spelled out here: `listingIdentityKey` is the one rule, so a
 * held row and the item that asks about it cannot be keyed differently.
 */
const addHeldKey = (held: Set<string>, identity: ListingIdentity): void => {
  const key = listingIdentityKey(identity);
  if (key !== null) {
    held.add(key);
  }
};

type HeldIdentityKeysOptions = {
  sourceId: SafeId<"caseLawSource">;
  identities: readonly ListingIdentity[];
  /** See `SourceReconciliation.heldRequiresDetail`. */
  requireDetail: boolean;
  /** See `SourceReconciliation.heldWithoutDetail`. */
  heldWithoutDetail?: ((identity: ListingIdentity) => boolean) | undefined;
  /** See `SourceReconciliation.heldWithoutDocument` and `recheckHeld`. */
  rowRules?: HeldRowRules | undefined;
};

/**
 * The identity keys, out of the given ones, this source already holds. Where
 * the source requires detail, the identities it declares complete without a
 * document are asked about without that filter, and every other one with it.
 */
export const selectHeldIdentityKeys = async (
  scopedDb: ScopedDb,
  {
    heldWithoutDetail,
    identities,
    requireDetail,
    sourceId,
    rowRules,
  }: HeldIdentityKeysOptions,
): Promise<Set<string>> => {
  if (!requireDetail || heldWithoutDetail === undefined) {
    return await selectHeldIdentityKeysUniformly(scopedDb, {
      identities,
      requireDetail,
      sourceId,
      rowRules,
    });
  }
  const [exempt, detailed] = [
    identities.filter((identity) => heldWithoutDetail(identity)),
    identities.filter((identity) => !heldWithoutDetail(identity)),
  ];
  const held = await selectHeldIdentityKeysUniformly(scopedDb, {
    identities: detailed,
    requireDetail: true,
    sourceId,
    rowRules,
  });
  for (const key of await selectHeldIdentityKeysUniformly(scopedDb, {
    identities: exempt,
    requireDetail: false,
    sourceId,
  })) {
    held.add(key);
  }
  return held;
};

/** The same question with one detail filter for every identity asked about. */
const selectHeldIdentityKeysUniformly = async (
  scopedDb: ScopedDb,
  {
    identities,
    requireDetail,
    sourceId,
    rowRules,
  }: Omit<HeldIdentityKeysOptions, "heldWithoutDetail">,
): Promise<Set<string>> => {
  const documentIds = new Set<string>();
  const caseNumbersByLanguage = new Map<string, Set<string>>();
  for (const identity of identities) {
    if (identity.type === "document") {
      documentIds.add(identity.sourceDocumentId);
      continue;
    }
    if (identity.type === "case-number") {
      const forLanguage =
        caseNumbersByLanguage.get(identity.language) ?? new Set<string>();
      forLanguage.add(identity.caseNumber);
      caseNumbersByLanguage.set(identity.language, forLanguage);
    }
  }

  const held = new Set<string>();
  await forEachChunk([...documentIds], async (chunk) => {
    for (const sourceDocumentId of await selectHeldDocumentIds(scopedDb, {
      sourceId,
      documentIds: chunk,
      requireDetail,
      rowRules,
    })) {
      addHeldKey(held, { type: "document", sourceDocumentId });
    }
  });

  for (const [language, caseNumbers] of caseNumbersByLanguage) {
    await forEachChunk([...caseNumbers], async (chunk) => {
      for (const caseNumber of await selectHeldCaseNumbers(scopedDb, {
        sourceId,
        language,
        caseNumbers: chunk,
        requireDetail,
        rowRules,
      })) {
        addHeldKey(held, { type: "case-number", caseNumber, language });
      }
    });
  }
  return held;
};

type LedgerRow = {
  slice: string;
  reported: number | null;
  collected: number | null;
  checkedAt: Date;
};

/**
 * The counted shape of a ledger row. Every read below that hands rows to the
 * selection filters on `walk_error IS NULL`, and the table's counted-or-failed
 * check makes both counts present on such a row; a null here is a violated
 * invariant, not a case.
 */
const countedLedgerSlice = ({
  checkedAt,
  collected,
  reported,
  slice,
}: LedgerRow): LedgerSlice => {
  if (reported === null || collected === null) {
    panic(`coverage slice ${slice} is neither counted nor failed`);
  }
  return { slice, reported, collected, checkedAt };
};

type TipCheckedAt = { slice: string; checkedAt: Date };

/**
 * When each of the named slices was last walked, counted or failed alike.
 * Bounded by the tip window. A failed tip row keeps its `checkedAt` here on
 * purpose: the tip arm walks a slice once it is stale, so a tip slice whose
 * walk failed rests the tip's own day, on every replica and across restarts,
 * rather than being taken for never walked and offered straight back.
 */
const selectTipCheckedAt = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  slices: readonly string[],
): Promise<TipCheckedAt[]> => {
  if (slices.length === 0) {
    return [];
  }
  return await scopedDb(
    async (tx) =>
      await tx
        .select({
          slice: caseLawCoverageSlices.slice,
          checkedAt: caseLawCoverageSlices.checkedAt,
        })
        .from(caseLawCoverageSlices)
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            inArray(caseLawCoverageSlices.slice, [...slices]),
          ),
        )
        .limit(slices.length),
  );
};

/**
 * The whole-source slice's ledger row and its tracked items, or null before
 * its first walk.
 */
/** The UTC day a whole-source slice's document requests are counted in. */
const utcDayOf = (at: Date): string => at.toISOString().slice(0, 10);

const selectWholeSourceLedger = async (
  scopedDb: ScopedDb,
  {
    day,
    slice,
    sourceId,
    wholeSource,
  }: {
    day: string;
    slice: string;
    sourceId: SafeId<"caseLawSource">;
    wholeSource: WholeSourceSlice;
  },
): Promise<WholeSourceLedger | null> => {
  const [row, tracked] = await Promise.all([
    scopedDb(
      async (tx) =>
        await tx
          .select({
            reported: caseLawCoverageSlices.reported,
            collected: caseLawCoverageSlices.collected,
            walkError: caseLawCoverageSlices.walkError,
            documentRequestDay: caseLawCoverageSlices.documentRequestDay,
            documentRequests: caseLawCoverageSlices.documentRequests,
          })
          .from(caseLawCoverageSlices)
          .where(
            and(
              eq(caseLawCoverageSlices.sourceId, sourceId),
              eq(caseLawCoverageSlices.slice, slice),
            ),
          )
          .limit(1),
    ),
    countTrackedReconciliationItems(scopedDb, { sourceId, slice }),
  ]);
  const ledger = row.at(0);
  if (ledger === undefined) {
    return null;
  }
  const left = documentRequestsLeft({
    ceiling: wholeSource.dailyDocumentRequests,
    day,
    spentDay: ledger.documentRequestDay,
    spent: ledger.documentRequests,
  });
  if (ledger.walkError !== null) {
    return {
      slice,
      reported: 0,
      collected: 0,
      ...tracked,
      failed: true,
      documentRequestsLeft: left,
    };
  }
  if (ledger.reported === null || ledger.collected === null) {
    panic(`coverage slice ${slice} is neither counted nor failed`);
  }
  return {
    slice,
    reported: ledger.reported,
    collected: ledger.collected,
    ...tracked,
    failed: false,
    documentRequestsLeft: left,
  };
};

/** A committed crawl on this source saw the failed slice's entire listing. */
const readWholeSourceCrawlProof = async (
  tx: Pick<Transaction, "select">,
  sourceId: SafeId<"caseLawSource">,
  slice: string,
) =>
  await tx
    .select({
      observedAt: caseLawSources.lastCompleteListingAt,
      requestDay: caseLawCoverageSlices.documentRequestDay,
      requests: caseLawCoverageSlices.documentRequests,
    })
    .from(caseLawCoverageSlices)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, caseLawCoverageSlices.sourceId),
    )
    .where(
      and(
        eq(caseLawCoverageSlices.sourceId, sourceId),
        eq(caseLawCoverageSlices.slice, slice),
        isNotNull(caseLawCoverageSlices.walkError),
        sql`${caseLawSources.lastCompleteListingAt} > ${caseLawCoverageSlices.checkedAt}::timestamptz`,
      ),
    )
    .limit(1);

const wholeSourceCrawlProofIsUsable = (
  proofs: Awaited<ReturnType<typeof readWholeSourceCrawlProof>>,
  wholeSource: WholeSourceSlice,
  sliceRetries: SliceRetrySchedule,
  at: Date,
): boolean => {
  const proof = proofs.at(0);
  const retryAt = sliceRetries.get(wholeSource.slice);
  // If failure bookkeeping did not commit, still require evidence newer
  // than the failure this worker remembers on its millisecond clock.
  return (
    proof !== undefined &&
    proof.observedAt !== null &&
    documentRequestsLeft({
      ceiling: wholeSource.dailyDocumentRequests,
      day: utcDayOf(at),
      spentDay: proof.requestDay,
      spent: proof.requests,
    }) > 0 &&
    (retryAt === undefined ||
      proof.observedAt.getTime() > retryAt - RECONCILIATION_SLICE_RETRY_MS)
  );
};

/** Use the checkpoint once, in the same fence that rechecks eligibility. */
const consumeWholeSourceCrawlProof = async ({
  lease,
  sourceId,
  wholeSource,
  sliceRetries,
  at,
}: {
  lease: ReconciliationLease;
  sourceId: SafeId<"caseLawSource">;
  wholeSource: WholeSourceSlice;
  sliceRetries: SliceRetrySchedule;
  at: Date;
}): Promise<boolean> =>
  await lease.fencedDb(async (tx) => {
    const proofs = await readWholeSourceCrawlProof(
      tx,
      sourceId,
      wholeSource.slice,
    );
    if (!wholeSourceCrawlProofIsUsable(proofs, wholeSource, sliceRetries, at)) {
      return false;
    }
    return await writeCaseLawSourceLeaseRenewal(tx, {
      sourceId,
      leaseToken: lease.leaseToken,
      purpose: "ingestion",
      action: "consume-listing-proof",
    });
  });

type SelectStaleShortSlicesOptions = {
  sourceId: SafeId<"caseLawSource">;
  staleBefore: Date;
  /**
   * The source's effective first slice. Every read of the ledger's backlog
   * shares it: a row below the floor records history this deployment no
   * longer sweeps, and selecting one would re-list the range the floor
   * excluded — forever, since a short row below it can never settle.
   */
  fromSlice: string;
  /**
   * Slices held for retry, excluded in the query rather than by the caller.
   * The read is a bounded oldest-first window, so a held row filtered
   * afterwards still occupies a place in it: enough of them fill the window
   * and every short slice behind them becomes unreachable, which is the same
   * starvation the settled-row touch exists to prevent.
   */
  heldSlices: string[];
};

/**
 * Slices the ledger records as short and has not re-checked recently, oldest
 * first. This is the first reader of the ledger's short-slice partial index.
 */
const selectStaleShortSlices = async (
  scopedDb: ScopedDb,
  {
    fromSlice,
    heldSlices,
    sourceId,
    staleBefore,
  }: SelectStaleShortSlicesOptions,
): Promise<LedgerSlice[]> => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          slice: caseLawCoverageSlices.slice,
          reported: caseLawCoverageSlices.reported,
          collected: caseLawCoverageSlices.collected,
          checkedAt: caseLawCoverageSlices.checkedAt,
        })
        .from(caseLawCoverageSlices)
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            gte(caseLawCoverageSlices.slice, fromSlice),
            lt(caseLawCoverageSlices.collected, caseLawCoverageSlices.reported),
            // A short row whose later walk failed belongs to the retry arm.
            isNull(caseLawCoverageSlices.walkError),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- staleness cutoff derived from the clock, not a cursor boundary: a slice landing within a microsecond of it is walked one turn earlier or later, which the widening tip cadence already tolerates
            lt(caseLawCoverageSlices.checkedAt, staleBefore),
            heldSlices.length === 0
              ? undefined
              : notInArray(caseLawCoverageSlices.slice, heldSlices),
          ),
        )
        .orderBy(caseLawCoverageSlices.checkedAt)
        .limit(SHORT_SLICE_CANDIDATES),
  );
  return rows.map(countedLedgerSlice);
};

/**
 * The oldest-checked settled slice below the tip window, or null. Whether it
 * is old enough to walk is the selection's decision, not this query's.
 *
 * Settled here means `collected >= reported`: the row says the publisher's own
 * count was met. Nothing else in the loop ever looks at such a row again, so it
 * keeps stating what the publisher listed on the day of the walk however long
 * the publisher goes on adding to that slice.
 *
 * That predicate is also what keeps this from fighting the settled-row touch in
 * the assembly below. The two populations are disjoint by construction: the
 * touch only ever re-stamps rows that are *short* and settled by retirement, so
 * those rows are permanently young, while the rows read here are never touched
 * at all and age freely. Sharing a population would break both — an oldest-first
 * read over the union would be answered by whichever half was larger, and the
 * rows that genuinely went stale would sit behind rows something else is
 * already re-stamping every turn.
 *
 * The boundary that leaves: a slice settled by retired items stays short, so it
 * lives in the touch population and its age is unobservable from `checkedAt`,
 * which today means both "walked" and "rotated out of the candidate window".
 * Separating the two is a schema change, not a query.
 *
 * One row, ordered, limit 1. The source's rows are reachable through
 * `case_law_coverage_slices_source_slice_idx`; the short partial index is the
 * exact complement of this predicate and deliberately does not serve it.
 */
type SelectRecheckCandidateOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** The tip window's own start; slices at or above it are re-walked anyway. */
  belowSlice: string;
  /**
   * The source's effective first slice. Every read of the ledger's backlog
   * shares it: a row below the floor records history this deployment no
   * longer sweeps, and selecting one would re-list the range the floor
   * excluded — forever, since a short row below it can never settle.
   */
  fromSlice: string;
  /**
   * Held slices, excluded here for the same reason the backlog query excludes
   * them: this read is `LIMIT 1`, so a held row filtered afterwards is the
   * whole candidate set and the source reports idle while a later settled row
   * is due. Skipping one costs nothing, unlike the sweep — a settled slice
   * keeps its ledger row and stays selectable on a later turn.
   */
  heldSlices: string[];
};

const selectRecheckCandidate = async (
  scopedDb: ScopedDb,
  {
    belowSlice,
    fromSlice,
    heldSlices,
    sourceId,
  }: SelectRecheckCandidateOptions,
): Promise<LedgerSlice | null> => {
  const row = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            slice: caseLawCoverageSlices.slice,
            reported: caseLawCoverageSlices.reported,
            collected: caseLawCoverageSlices.collected,
            checkedAt: caseLawCoverageSlices.checkedAt,
          })
          .from(caseLawCoverageSlices)
          .where(
            and(
              eq(caseLawCoverageSlices.sourceId, sourceId),
              gte(caseLawCoverageSlices.slice, fromSlice),
              lt(caseLawCoverageSlices.slice, belowSlice),
              gte(
                caseLawCoverageSlices.collected,
                caseLawCoverageSlices.reported,
              ),
              isNull(caseLawCoverageSlices.walkError),
              heldSlices.length === 0
                ? undefined
                : notInArray(caseLawCoverageSlices.slice, heldSlices),
            ),
          )
          .orderBy(caseLawCoverageSlices.checkedAt)
          .limit(1),
    )
  ).at(0);
  return row === undefined ? null : countedLedgerSlice(row);
};

type SelectFailedSliceCandidateOptions = {
  sourceId: SafeId<"caseLawSource">;
  /**
   * The source's effective first slice. Every read of the ledger's backlog
   * shares it: a row below the floor records history this deployment no
   * longer sweeps, and selecting one would re-list the range the floor
   * excluded — forever, since a short row below it can never settle.
   */
  fromSlice: string;
  /** Held slices, excluded for the same reason the recheck excludes them. */
  heldSlices: string[];
};

/**
 * The oldest-checked slice whose last walk failed, or null. Whether it has
 * rested long enough is the selection's decision, not this query's. Served by
 * the ledger's failed partial index.
 */
const selectFailedSliceCandidate = async (
  scopedDb: ScopedDb,
  { fromSlice, heldSlices, sourceId }: SelectFailedSliceCandidateOptions,
): Promise<FailedSliceCandidate | null> =>
  (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            slice: caseLawCoverageSlices.slice,
            checkedAt: caseLawCoverageSlices.checkedAt,
          })
          .from(caseLawCoverageSlices)
          .where(
            and(
              eq(caseLawCoverageSlices.sourceId, sourceId),
              gte(caseLawCoverageSlices.slice, fromSlice),
              isNotNull(caseLawCoverageSlices.walkError),
              heldSlices.length === 0
                ? undefined
                : notInArray(caseLawCoverageSlices.slice, heldSlices),
            ),
          )
          .orderBy(caseLawCoverageSlices.checkedAt)
          .limit(1),
    )
  ).at(0) ?? null;

type SelectOldestLedgerSliceOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** The source's effective first slice; see the backlog reads above. */
  fromSlice: string;
};

/**
 * The oldest slice at or above the floor that this source has a ledger row for.
 *
 * The historical sweep fills downward and contiguously from the tip window, so
 * this single aggregate is its frontier: the slice below it is the newest one
 * never surveyed. Nothing else writes below the frontier, so the sweep cannot
 * skip a slice and call the source surveyed.
 */
const selectOldestLedgerSlice = async (
  scopedDb: ScopedDb,
  { fromSlice, sourceId }: SelectOldestLedgerSliceOptions,
): Promise<string | null> => {
  const row = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({ oldest: min(caseLawCoverageSlices.slice) })
          .from(caseLawCoverageSlices)
          .where(
            and(
              eq(caseLawCoverageSlices.sourceId, sourceId),
              gte(caseLawCoverageSlices.slice, fromSlice),
            ),
          )
          .limit(1),
    )
  ).at(0);
  return row?.oldest ?? null;
};

/**
 * The source's configuration as of this unit.
 *
 * Read per unit rather than handed in once: the floor it carries is operator
 * input, and a daemon that read it at startup would hold a narrowed sweep
 * open, or a widened one shut, until the process was replaced.
 */
const selectSourceConfig = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
): Promise<unknown> =>
  (
    await scopedDb(
      async (tx) =>
        await tx
          .select({ config: caseLawSources.config })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1),
    )
  ).at(0)?.config;

/** Whether any parked item for this source has come due. */
const hasDueParkedItems = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  now: Date,
  options: { exceptSlice?: string | undefined; publicationOnly?: boolean },
): Promise<boolean> =>
  (
    await selectDueReconciliationItems(scopedDb, {
      sourceId,
      now,
      limit: 1,
      ...options,
    })
  ).length > 0;

type Processed = Awaited<ReturnType<typeof processDecision>>;

/**
 * Write rows one after another, stopping at the first that cannot be written.
 * Each write takes the next observation order, so the order is the point and
 * the writes cannot be batched.
 */
const writeInOrder = async (
  rows: readonly IngestionResult[],
  write: (row: IngestionResult) => Promise<Processed>,
): Promise<Processed> => {
  const [first, ...rest] = rows;
  if (first === undefined) {
    return panic("writeInOrder needs a row to write");
  }
  const processed = await write(first);
  return processed.isErr() ||
    processed.value.status === PROCESS_DECISION_STATUS.RETRYABLE ||
    rest.length === 0
    ? processed
    : await writeInOrder(rest, write);
};

type IngestItemOptions = {
  adapterKey: string;
  item: KeyedListingItem;
  lease: ReconciliationLease;
  now: Date;
  buildDecision: SourceReconciliation["buildDecision"];
  reconciliation: SourceReconciliation;
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  resolveSourceContract: SourceContractResolver;
  slice: string;
  sourceId: SafeId<"caseLawSource">;
  summary: ReconciliationUnitSummary;
  failureDisposition?: "park" | "hold";
  listingObservedAt?: Date | undefined;
  signal: AbortSignal;
  isolatedPart?: CanaryPublisherPart | undefined;
};

type WriteListedDecisionOptions = Pick<
  IngestItemOptions,
  "lease" | "scopedDb" | "sourceId" | "now" | "resolveSourceContract" | "signal"
> & { input: IngestionResult };

const writeListedDecision = async ({
  input,
  lease,
  scopedDb,
  sourceId,
  now,
  resolveSourceContract,
  signal,
}: WriteListedDecisionOptions): Promise<Processed> => {
  await lease.beforeDatabaseMark();
  const observationOrder = await allocateSourceObservationOrder({
    leaseToken: lease.leaseToken,
    scopedDb: lease.fencedDb,
    sourceId,
  });
  return await processDecision(
    { input, sourceId, scopedDb, observedAt: now, observationOrder, signal },
    resolveSourceContract,
  );
};

const reportItemFailure = ({
  adapterKey,
  slice,
  identityKey,
  error,
}: Pick<IngestItemOptions, "adapterKey" | "slice"> & {
  identityKey: string;
  error: unknown;
}) => {
  logger.warn("case_law.reconciliation.item_failed", {
    adapterKey,
    slice,
    identityKey,
    // The park below keeps only the tag, which cannot separate a publisher
    // refusing one document from the corpus refusing to store it. These
    // carry that distinction as fixed vocabulary (driver and system codes,
    // the SQLSTATE, the schema identifiers Postgres names) rather than as
    // message text, which quotes the statement and can quote the row that
    // failed; the logger's sanitizer is a key denylist, so text this sink
    // emitted would reach telemetry verbatim.
    //
    // `errorFingerprint` is first so the two below keep the last word on
    // every key they state. It adds what the vocabulary above cannot
    // supply for a throw that carries no code at all — a bare `TypeError`
    // from a helper reports its tag and nothing else, which names the
    // class of defect but not the site. `error.frame` is the top stack
    // frame as `file:line:col`: code identity, not row data, and so inside
    // the same policy as the codes.
    ...errorFingerprint(error, "case-law"),
    ...errorSystemFields(error),
    ...pgErrorFields(error),
  });
};

export const countParkedItem = (
  summary: Pick<ReconciliationUnitSummary, "deferred" | "parked" | "terminal">,
  parked: ParkReconciliationItemResult,
) => {
  switch (parked.outcome) {
    // Main's superseded result is split by the store into these two outcomes.
    case "lease-lost":
    case "revision-mismatch":
      summary.deferred += 1;
      break;
    case "recorded":
      if (parked.status === RECONCILIATION_ITEM_STATUS.TERMINAL) {
        summary.terminal += 1;
      } else {
        summary.parked += 1;
      }
      break;
    default:
      parked satisfies never;
      panic("Unhandled reconciliation park disposition");
  }
};

const resolutionOf = ({
  sourceId,
  lease,
  item,
}: Pick<IngestItemOptions, "sourceId" | "lease" | "item">) => ({
  sourceId,
  leaseToken: lease.leaseToken,
  payload: item.payload,
  identityKey: item.identityKey,
});

/** A refusal from a source declaring a hold stops the unit, not the item. */
const holdsOnRefusal = (reconciliation: SourceReconciliation, error: unknown) =>
  reconciliation.publisherRefusalHoldMs !== undefined &&
  ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL;

const parkListedItem = async (
  {
    failureDisposition,
    lease,
    reconciliation,
    sourceId,
    slice,
    item,
    now,
    listingObservedAt,
    summary,
  }: IngestItemOptions,
  tag: string,
  partRetry?: {
    retryKind: "pending-part" | "unsettled-part";
    isolatedPart?: CanaryPublisherPart | null | undefined;
    unsettledPart?: CanaryPublisherPart | undefined;
    waitingOnPartHold?: string | undefined;
  },
): Promise<void> => {
  if (failureDisposition === "hold") {
    summary.failed += 1;
    return;
  }
  await lease.beforeDatabaseMark();
  const parked = await parkReconciliationItem(lease.fencedDb, {
    revisionOf: reconciliation.revisionOf,
    revisionCompatibility: reconciliation.revisionCompatibility,
    sourceId,
    leaseToken: lease.leaseToken,
    slice,
    identityKey: item.identityKey,
    payload: item.payload,
    errorTag: tag,
    ...partRetry,
    now,
    listingObservedAt,
  });
  countParkedItem(summary, parked);
};

const persistReconciliationPartHold = async (
  { item, lease, reconciliation, sourceId }: IngestItemOptions,
  pending: PendingReconciliationPart,
): Promise<string | null | undefined> => {
  if (item.identity.type !== "document") {
    return undefined;
  }
  const config = await selectSourceConfig(lease.fencedDb, sourceId);
  const existing = isRecord(config)
    ? orderedDocumentHoldState(config)
    : undefined;
  if (existing?.canaryPart !== undefined) {
    // The active marker owns its deadline until recovery. Another surface
    // remains eligible for its own retry schedule.
    return existing.canaryPart === pending.part
      ? publisherPartHoldKey(existing)
      : undefined;
  }
  const state = heldDocumentFailureState({
    prior: undefined,
    documentId: item.identity.sourceDocumentId,
    origin: "reconciliation",
    canaryPart: pending.part,
    error: pending.failure,
  });
  if (state === undefined) {
    return undefined;
  }
  await lease.beforeDatabaseMark();
  const partWaitKey = `${lease.leaseToken}|${state.documentId}|${pending.part}`;
  const written = await writeOrderedDocumentHold({
    scopedDb: lease.fencedDb,
    sourceId,
    leaseToken: lease.leaseToken,
    state: {
      ...state,
      partWaitKey,
      partProbeRevision: reconciliationRevisionFingerprint(
        reconciliation,
        item.payload,
      ),
      ...(pending.probeTarget === undefined
        ? {}
        : { partProbeTarget: pending.probeTarget }),
    },
  });
  return written ? partWaitKey : null;
};

const planPendingPart = async (
  options: IngestItemOptions,
  pending: PendingReconciliationPart | undefined,
): Promise<{
  retryKind: "pending-part" | "unsettled-part";
  isolatedPart: CanaryPublisherPart | null | undefined;
  unsettledPart?: CanaryPublisherPart;
  waitingOnPartHold?: string | undefined;
} | null> => {
  const isolatedPart =
    pending?.part === options.isolatedPart ? options.isolatedPart : undefined;
  if (pending !== undefined && isHeldPublisherPartDeferral(pending.failure)) {
    return {
      retryKind: "unsettled-part",
      isolatedPart,
      unsettledPart: pending.part,
      waitingOnPartHold: pending.failure.holdKey,
    };
  }
  if (
    pending === undefined ||
    pending.countsAttempt ||
    isolatedPart !== undefined
  ) {
    return { retryKind: "pending-part", isolatedPart };
  }
  const waitingOnPartHold = await persistReconciliationPartHold(
    options,
    pending,
  );
  return waitingOnPartHold === null
    ? null
    : {
        retryKind: "unsettled-part",
        isolatedPart: null,
        unsettledPart: pending.part,
        waitingOnPartHold,
      };
};

const failListedItem = async (options: IngestItemOptions, error: unknown) => {
  const {
    signal,
    reconciliation,
    summary,
    adapterKey,
    slice,
    item,
    failureDisposition,
  } = options;
  if (signal.aborted || holdsOnRefusal(reconciliation, error)) {
    throw error;
  }
  summary.failed += 1;
  reportItemFailure({
    adapterKey,
    slice,
    identityKey: item.identityKey,
    error,
  });
  if (failureDisposition !== "hold") {
    await parkListedItem(options, errorTag(error));
  }
};

/** Build and store one listed item, parking publisher and pipeline failures. */
const ingestListedItem = async (options: IngestItemOptions): Promise<void> => {
  const {
    item,
    lease,
    now,
    buildDecision,
    reconciliation,
    reparseStoredRaw,
    scopedDb,
    resolveSourceContract,
    slice,
    sourceId,
    summary,
    failureDisposition = "park",
    listingObservedAt,
    signal,
  } = options;
  const park = async (tag: string) => await parkListedItem(options, tag);

  try {
    await lease.beforePublisherRequest();
    signal.throwIfAborted();
    const build = async () =>
      await buildDecision(
        item.payload,
        AbortSignal.any([signal, AbortSignal.timeout(ITEM_FETCH_TIMEOUT_MS)]),
      );
    const built =
      reconciliation.deferredParts === true
        ? await withPublisherPartSource(lease.fencedDb, sourceId, build)
        : await build();
    const pending =
      built.type === "built" || built.type === "detail-unavailable"
        ? built.pendingPart
        : undefined;
    const pendingPlan = await planPendingPart(options, pending);
    if (pendingPlan === null) {
      return;
    }
    const parkPart = async () =>
      await parkListedItem(
        options,
        RECONCILIATION_PART_RETRY.PENDING,
        pendingPlan,
      );
    if (built.type === "detail-unavailable" && pending !== undefined) {
      await parkPart();
      return;
    }
    switch (built.type) {
      case "unkeyable": {
        if (failureDisposition === "hold") {
          await park("unkeyable");
          return;
        }
        // The identity rule keyed this item and the build cannot: the two
        // disagree, and no retry resolves that, so it is retired straight
        // away rather than spending the whole schedule proving it.
        await lease.beforeDatabaseMark();
        const retired = await retireReconciliationItem(lease.fencedDb, {
          revisionOf: reconciliation.revisionOf,
          revisionCompatibility: reconciliation.revisionCompatibility,
          sourceId,
          leaseToken: lease.leaseToken,
          slice,
          identityKey: item.identityKey,
          payload: item.payload,
          errorTag: built.type,
          now,
          listingObservedAt,
        });
        if (retired.outcome === "recorded") {
          summary.terminal += 1;
        } else {
          summary.deferred += 1;
        }
        return;
      }
      case "detail-unavailable": {
        // Deliberately not written: a listing-only row would make the
        // identity held, and the next walk would read the slice as
        // reconciled while the document stayed unread.
        await park("detail-unavailable");
        return;
      }
      case "built": {
        const write = async (input: IngestionResult) =>
          await writeListedDecision({
            input,
            lease,
            scopedDb,
            sourceId,
            now,
            resolveSourceContract,
            signal,
          });
        // The decision first, then what its page states beside it. A
        // companion that cannot be written parks the item: a rebuild writes
        // both again under the same identities.
        const processed = await writeInOrder(
          built.companions === undefined
            ? [built.decision]
            : [built.decision, ...built.companions],
          write,
        );
        if (processed.isErr()) {
          await failListedItem(options, processed.error);
          return;
        }
        if (processed.value.status === PROCESS_DECISION_STATUS.RETRYABLE) {
          await park(`retryable:${processed.value.reason}`);
          return;
        }
        if (
          built.decision.isListingOnly === true &&
          failureDisposition === "park" &&
          reconciliation.storedListingRevisionKey !== undefined &&
          (await listingRevisionStillOwed(scopedDb, {
            item,
            sourceId,
            reconciliation,
          }))
        ) {
          await park("listing-revision-not-applied");
          return;
        }
        summary.written += 1;
        if (built.pendingPart !== undefined) {
          await parkPart();
          return;
        }
        await lease.beforeDatabaseMark();
        await resolveReconciliationItem(
          lease.fencedDb,
          resolutionOf({ sourceId, lease, item }),
        );
        return;
      }
      case "built-supplement": {
        if (reparseStoredRaw === undefined) {
          panic(
            `Adapter ${options.adapterKey} lists supplements but cannot rebuild the judgments they join`,
          );
        }
        const nextObservationOrder = async (): Promise<bigint> => {
          await lease.beforeDatabaseMark();
          return await allocateSourceObservationOrder({
            leaseToken: lease.leaseToken,
            scopedDb: lease.fencedDb,
            sourceId,
          });
        };
        const placed = await processSupplement(
          {
            supplement: built.supplement,
            sourceId,
            scopedDb: lease.fencedDb,
            observedAt: now,
            nextObservationOrder,
            reparseStoredRaw,
            readStoredRaw: readStoredRawFromS3,
          },
          resolveSourceContract,
        );
        if (placed.isErr()) {
          await failListedItem(options, placed.error);
          return;
        }
        if (placed.value.status === PROCESS_DECISION_STATUS.RETRYABLE) {
          await park(`retryable:${placed.value.reason}`);
          return;
        }
        // A judgment can be unreadable and return COMPLETE without writing
        // the standalone row. Keep such an item on the retry schedule.
        const heldAfter = await selectHeldIdentityKeys(
          scopedDb,
          heldListingIdentityOptions({
            items: [item],
            sourceId,
            reconciliation,
          }),
        );
        if (!heldAfter.has(item.identityKey)) {
          await park("supplement-still-unheld");
          return;
        }
        summary.written += 1;
        await lease.beforeDatabaseMark();
        await resolveReconciliationItem(
          lease.fencedDb,
          resolutionOf({ sourceId, lease, item }),
        );
        return;
      }
      default: {
        built satisfies never;
        panic(
          `Unhandled reconciliation build outcome: ${JSON.stringify(built)}`,
        );
      }
    }
  } catch (error) {
    await failListedItem(options, error);
  }
};

/** What reserving one item's document requests came to. */
type ItemRequestReservation =
  /** No whole-source allowance applies, or the item makes no request. */
  | { type: "free" }
  | {
      type: "reserved";
      cost: number;
      day: string;
      slice: string;
    }
  /** The day cannot cover the item; the rest of it is now spent. */
  | { type: "spent" };

type ReserveItemDocumentRequestsOptions = {
  lease: ReconciliationLease;
  now: () => Date;
  payload: unknown;
  slice: string;
  sourceId: SafeId<"caseLawSource">;
  /** The source's whole-source declaration when the item is of that slice. */
  wholeSource: WholeSourceSlice | undefined;
};

/**
 * Reserve an item's document requests for the UTC day of the request, before
 * any is made. A refusal spends the rest of the day, so neither the walk nor
 * the parked arm takes another turn on the slice before the next UTC day.
 */
const reserveItemDocumentRequests = async ({
  lease,
  now,
  payload,
  slice,
  sourceId,
  wholeSource,
}: ReserveItemDocumentRequestsOptions): Promise<ItemRequestReservation> => {
  if (wholeSource === undefined) {
    return { type: "free" };
  }
  const cost = wholeSource.documentRequestsOf(payload);
  if (cost === 0) {
    return { type: "free" };
  }
  const day = utcDayOf(now());
  const request = {
    ceiling: wholeSource.dailyDocumentRequests,
    day,
    slice,
    sourceId,
  };
  await lease.beforeDatabaseMark();
  if (
    await reserveWholeSourceDocumentRequests(lease.fencedDb, {
      ...request,
      cost,
    })
  ) {
    return { type: "reserved", cost, day, slice };
  }
  await lease.beforeDatabaseMark();
  await closeWholeSourceRequestDay(lease.fencedDb, request);
  return { type: "spent" };
};

const WHOLE_SOURCE_REQUEST_CHARGE_FAILURE_SINK = failureSink({
  event: "case_law.reconciliation.request_charge_failed",
  expected: [],
});

/**
 * Fetch one item within its slice's daily document requests.
 *
 * Its requests are reserved for the UTC day of the request before any is
 * made; `spent` when the day cannot cover them, and nothing is fetched. A
 * build whose requests run past UTC midnight is charged to the new day as
 * well, whether it finished or threw, so the new day's allowance counts what
 * was asked on it. A charge that cannot be written is reported with what it
 * would have charged, and never replaces the build's own error.
 */
const ingestWithinRequestDay = async ({
  adapterKey,
  ingest,
  ...request
}: ReserveItemDocumentRequestsOptions & {
  adapterKey: string;
  ingest: () => Promise<void>;
}): Promise<"spent" | "ingested"> => {
  const { lease, now } = request;
  const reservation = await reserveItemDocumentRequests(request);
  if (reservation.type === "spent") {
    return "spent";
  }
  const ingested = await Result.tryPromise({
    try: ingest,
    catch: (error: unknown) => error,
  });
  const day = utcDayOf(now());
  if (reservation.type === "reserved" && day !== reservation.day) {
    const charged = await Result.tryPromise({
      try: async () => {
        await lease.chargeDocumentRequests({
          cost: reservation.cost,
          day,
          slice: reservation.slice,
        });
      },
      catch: (error: unknown) => error,
    });
    if (Result.isError(charged)) {
      observeFailure(charged.error, {
        sink: WHOLE_SOURCE_REQUEST_CHARGE_FAILURE_SINK,
        ctx: {
          adapterKey,
          step: `charge ${String(reservation.cost)} requests of ${reservation.slice} to ${day}`,
        },
      });
      if (Result.isOk(ingested)) {
        await Promise.reject.bind(Promise, charged.error)();
      }
    }
  }
  if (Result.isError(ingested)) {
    await Promise.reject.bind(Promise, ingested.error)();
  }
  return "ingested";
};

type IngestListedWithinRequestDayOptions = Omit<
  IngestItemOptions,
  "failureDisposition" | "now"
> & {
  holdOnRefusal: HoldOnRefusal | undefined;
  now: () => Date;
  wholeSource: WholeSourceSlice | undefined;
};

/**
 * Ingest one listed item within its slice's daily document requests: `spent`
 * when the day cannot cover it, `true` when a publisher refusal held the source.
 */
const ingestListedWithinRequestDay = async ({
  holdOnRefusal,
  now,
  wholeSource,
  ...listed
}: IngestListedWithinRequestDayOptions): Promise<
  "spent" | "ingested" | true
> => {
  const ingestion = ingestWithinRequestDay({
    adapterKey: listed.adapterKey,
    lease: listed.lease,
    now,
    payload: listed.item.payload,
    slice: listed.slice,
    sourceId: listed.sourceId,
    wholeSource,
    ingest: async () => {
      await ingestListedItem({ ...listed, now: now() });
    },
  });
  return holdOnRefusal === undefined
    ? await ingestion
    : await ingestion.catch(holdOnRefusal);
};

type WalkSliceOptions = {
  publisherScope: ReturnType<typeof censusScope>;
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal | undefined;
  ingestBudget: number;
  lease: ReconciliationLease;
  now: () => Date;
  reason: SliceWalkReason;
  reconciliation: SourceReconciliation;
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  resolveSourceContract: SourceContractResolver;
  slice: string;
  sleep: (ms: number) => Promise<void>;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
  publicationTurnStartedAt?: number | undefined;
  publicationListingMs: number;
};

const PUBLICATION_LISTING_CANNOT_FIT = Symbol("publication listing cannot fit");
const PUBLICATION_LISTING_TIMEOUT = Symbol("publication listing timeout");

const listSliceForReconciliation = async ({
  adapterKey,
  lease,
  now,
  reconciliation,
  slice,
  sleep,
  signal,
  publicationTurnStartedAt,
  publicationListingMs,
}: Pick<
  WalkSliceOptions,
  | "adapterKey"
  | "lease"
  | "now"
  | "reconciliation"
  | "slice"
  | "sleep"
  | "signal"
  | "publicationTurnStartedAt"
  | "publicationListingMs"
>) => {
  const listingEndsAt =
    publicationTurnStartedAt === undefined
      ? undefined
      : publicationTurnStartedAt + publicationListingMs;
  const listingTimeout =
    listingEndsAt === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(0, listingEndsAt - now().getTime()));
  const stopListing = new AbortController();
  const timeoutError = new AdapterFetchError({
    message: "Publication listing reached its time limit",
    adapterKey,
    cursor: slice,
    cause: PUBLICATION_LISTING_TIMEOUT,
  });
  let listingObservedAt: Date | undefined;
  const listing = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await listReconciliationSlice({
          adapterKey,
          proof: SLICE_LISTING_PROOF.IDENTITIES,
          useVerifiedPayload:
            reconciliation.storedListingRevisionKey !== undefined,
          listSlicePage: async (options) => {
            await lease.beforePublisherRequest();
            const requestAt = now();
            if (
              listingEndsAt !== undefined &&
              requestAt.getTime() >= listingEndsAt
            ) {
              stopListing.abort(timeoutError);
            }
            options.signal?.throwIfAborted();
            const isProbe =
              listingEndsAt !== undefined && listingObservedAt === undefined;
            listingObservedAt ??= requestAt;
            const page = await reconciliation.listSlicePage(options);
            if (
              listingEndsAt !== undefined &&
              now().getTime() >= listingEndsAt
            ) {
              stopListing.abort(timeoutError);
            }
            if (
              isProbe &&
              publicationListingMs === PUBLICATION_LISTING_MS &&
              page.publisherCount !== undefined &&
              Number.isSafeInteger(page.publisherCount) &&
              page.totalPages *
                SLICE_LISTING_PASSES.identities *
                (PUBLICATION_PAGE_ALLOWANCE_MS + LIST_DELAY_MS) >
                PUBLICATION_LISTING_MS
            ) {
              stopListing.abort(PUBLICATION_LISTING_CANNOT_FIT);
            }
            options.signal?.throwIfAborted();
            return page;
          },
          pageDelayMs: LIST_DELAY_MS,
          pageTimeoutMs: LIST_TIMEOUT_MS,
          slice,
          sleep,
          signal:
            listingTimeout === undefined
              ? signal
              : AbortSignal.any([signal, listingTimeout, stopListing.signal]),
        }),
      catch: (error) => error,
    }),
  );
  if (
    !signal.aborted &&
    (listingTimeout?.aborted || stopListing.signal.reason === timeoutError)
  ) {
    return Result.err(timeoutError);
  }
  if (Result.isError(listing)) {
    return Result.err(listing.error);
  }
  if (listingObservedAt === undefined) {
    return panic("A verified listing must have requested its first page");
  }
  return Result.ok({
    listing: listing.value,
    listingObservedAt,
    proofObservedAt:
      listingEndsAt === undefined ? undefined : listingObservedAt,
  });
};

const settleListedSlice = async ({
  publisherScope,
  adapterKey,
  lease,
  listing,
  listedIdentityKeys,
  now,
  reason,
  scopedDb,
  slice,
  sourceId,
  summary,
  wholeSource,
  proofObservedAt,
  listingObservedAt,
  listedAt,
  accountedByOwner,
}: Pick<
  WalkSliceOptions,
  | "publisherScope"
  | "adapterKey"
  | "lease"
  | "now"
  | "reason"
  | "scopedDb"
  | "slice"
  | "sourceId"
> & {
  listing: ListedSlice;
  listedIdentityKeys: string[];
  summary: ReconciliationUnitSummary;
  wholeSource: WholeSourceSlice | undefined;
  proofObservedAt: Date | undefined;
  listingObservedAt: Date;
  /** When the listing finished: the date of the total it states. */
  listedAt: Date;
  accountedByOwner: number;
}): Promise<ReconciliationUnitSummary> => {
  // Only a complete identity listing can prove withdrawal. A stand-in or
  // short enumeration can reach settlement, but leaves ownership intact.
  // Publisher counts may include repeats, so compare them with the raw list.
  // When absence is proved, prune in bounded batches before storing coverage.
  let pruned = 0;
  const canProveAbsence =
    listing.standIn !== true &&
    listing.unidentifiable === 0 &&
    (listing.publisherCount === undefined ||
      listing.listed >= listing.publisherCount);
  let batchRemoved = canProveAbsence ? PRUNE_ROW_LIMIT : 0;
  while (batchRemoved === PRUNE_ROW_LIMIT) {
    await lease.beforeDatabaseMark();
    // db-await-in-loop: bounded delete batches under the lease, until the slice holds no unlisted row
    const prune = await pruneUnlistedReconciliationItems(lease.fencedDb, {
      sourceId,
      leaseToken: lease.leaseToken,
      slice,
      listedIdentityKeys,
      limit: PRUNE_ROW_LIMIT,
      proofObservedAt: listingObservedAt,
    });
    if (prune.outcome === "superseded") {
      return summary;
    }
    batchRemoved = prune.removed;
    pruned += batchRemoved;
  }
  summary.pruned = pruned;

  if (
    wholeSource !== undefined &&
    reason === SLICE_WALK_REASON.BACKLOG &&
    summary.written === 0
  ) {
    await lease.beforeDatabaseMark();
    await closeWholeSourceRequestDay(lease.fencedDb, {
      ceiling: wholeSource.dailyDocumentRequests,
      day: utcDayOf(now()),
      slice,
      sourceId,
    });
  }

  // A slice that lists everything the publisher holds states its total: the
  // reported total follows the listing on every walk of it.
  if (wholeSource !== undefined && summary.keyable > 0) {
    await lease.beforeDatabaseMark();
    await setSourceReportedTotal({
      scopedDb: lease.fencedDb,
      adapterKey,
      total: summary.keyable,
      asOf: listedAt,
      origin: sourceTotalOriginOf(SOURCE_TOTAL_BASIS.OWN_LISTING),
      readAt: listedAt,
    });
  }
  await lease.beforeDatabaseMark();
  await recordCompletenessCensus(
    scopedDb,
    {
      adapterKey,
      sourceId,
      leaseToken: lease.leaseToken,
      slice,
      scope: publisherScope,
      identities: listing.censusIdentities,
      publisherCount: listing.publisherCount,
      observedAt: proofObservedAt ?? now(),
    },
    lease.fencedDb,
    async (tx) =>
      await recordSliceCoverage(async (write) => await write(tx), {
        sourceId,
        proofObservedAt,
        coverage: {
          slice,
          reported: summary.keyable,
          collected: summary.heldBefore + accountedByOwner + summary.written,
        },
      }),
  );
  return summary;
};

/** Verify the listing, then apply what fits and record the remaining gap. */
const walkSlice = async ({
  publisherScope,
  adapterKey,
  fetchDelayMs,
  holdOnRefusal,
  ingestBudget,
  lease,
  now,
  reason,
  reconciliation,
  reparseStoredRaw,
  scopedDb,
  resolveSourceContract,
  slice,
  sleep,
  sourceId,
  signal,
  publicationTurnStartedAt,
  publicationListingMs,
}: WalkSliceOptions): Promise<Result<ReconciliationUnitSummary, unknown>> => {
  const summary = emptySummary("slice");
  summary.reason = reason;
  summary.slice = slice;

  // A listing that throws leaves the slice's previous ledger row standing, and
  // the failure surfaces in the loop's tally.
  const proof = await listSliceForReconciliation({
    adapterKey,
    lease,
    now,
    reconciliation,
    slice,
    sleep,
    signal,
    publicationTurnStartedAt,
    publicationListingMs,
  });
  if (Result.isError(proof)) {
    return Result.err(proof.error);
  }
  // The listing is the read of the publisher: its total is dated by when the
  // listing finished, not by when the walk's ingestion behind it did.
  const listedAt = now();
  const { listing, listingObservedAt, proofObservedAt } = proof.value;
  const { keyed } = listing;
  summary.listed = listing.listed;
  summary.unidentifiable = listing.unidentifiable;
  summary.duplicate = listing.duplicate;

  const items = Array.from(keyed, ([identityKey, { identity, payload }]) => ({
    identity,
    payload,
    identityKey,
    slice,
  }));
  summary.keyable = items.length;
  const ingestEndsAtMs =
    publicationTurnStartedAt === undefined
      ? now().getTime() + RECONCILIATION_INGEST_BUDGET_MS
      : Math.min(
          now().getTime() + PUBLICATION_APPLY_MS,
          publicationTurnStartedAt +
            publicationListingMs +
            PUBLICATION_APPLY_MS,
        );
  const ingestTimeout =
    publicationTurnStartedAt === undefined
      ? undefined
      : AbortSignal.timeout(Math.max(0, ingestEndsAtMs - now().getTime()));
  const ingestSignal =
    ingestTimeout === undefined
      ? signal
      : AbortSignal.any([signal, ingestTimeout]);
  await lease.beforeDatabaseMark();
  const refresh = await refreshTrackedReconciliationItems(lease.fencedDb, {
    revisionOf: reconciliation.revisionOf,
    revisionCompatibility: reconciliation.revisionCompatibility,
    sourceId,
    leaseToken: lease.leaseToken,
    items,
    now: now(),
    listingObservedAt,
  });
  if (refresh.outcome === "superseded") {
    summary.deferred = items.length;
    return Result.ok(summary);
  }
  if (refresh.outcome === "revision-conflict") {
    return Result.err(refresh.error);
  }
  const tracked = refresh.trackedIdentityKeys;
  const held =
    reconciliation.storedListingRevisionKey === undefined
      ? await selectHeldIdentityKeys(
          scopedDb,
          heldListingIdentityOptions({ items, sourceId, reconciliation }),
        )
      : (
          await selectHeldListingItems(scopedDb, {
            items,
            sourceId,
            reconciliation,
          })
        ).held;
  const missing = items.filter(({ identityKey }) => !held.has(identityKey));
  summary.heldBefore = items.length - missing.length;
  const owed = missing.filter(
    ({ identityKey }) => !refresh.accountedByOwnerIdentityKeys.has(identityKey),
  );
  const accountedByOwner = missing.length - owed.length;

  // A tracked revision keeps its backoff; a changed revision was reopened
  // above and belongs to the bounded due-retry path, even when this walk's
  // ingest budget is exhausted.
  const untracked = owed.filter(({ identityKey }) => !tracked.has(identityKey));
  summary.scheduled = owed.length - untracked.length;

  const buildDecision =
    reconciliation.createSliceBuildDecision?.() ?? reconciliation.buildDecision;
  const fillable = untracked.slice(0, ingestBudget);
  summary.deferred = untracked.length - fillable.length;
  // Every walk of a whole-source slice spends the same daily allowance of
  // document requests, whatever armed it: the tip walk lists the same items
  // the backlog does.
  const wholeSource =
    reconciliation.wholeSource?.slice === slice
      ? reconciliation.wholeSource
      : undefined;
  for (const [index, item] of fillable.entries()) {
    signal.throwIfAborted();
    if (index > 0) {
      await abortableSleep(
        sleep,
        ingestTimeout === undefined
          ? fetchDelayMs
          : Math.min(
              fetchDelayMs,
              Math.max(0, ingestEndsAtMs - now().getTime()),
            ),
        signal,
      );
    }
    // After the pause, not before it: the pause can itself carry the unit past
    // the budget, and what has to stay inside it is the request, not the
    // decision to wait. Out of clock rather than out of count, and owed the
    // same way: what is left stays an untracked miss, so `collected` records
    // short below and the next unit resumes the walk here.
    if (now().getTime() >= ingestEndsAtMs || ingestTimeout?.aborted) {
      summary.deferred += fillable.length - index;
      break;
    }
    const fetched = await Result.tryPromise({
      try: async () =>
        // db-await-in-loop: paced publisher fetch per item, under a lease and a wall-clock budget
        await ingestListedWithinRequestDay({
          adapterKey,
          buildDecision,
          holdOnRefusal,
          item,
          lease,
          now,
          reconciliation,
          reparseStoredRaw,
          scopedDb,
          resolveSourceContract,
          slice,
          sourceId,
          summary,
          signal: ingestSignal,
          listingObservedAt,
          wholeSource,
        }),
      catch: (error) => error,
    });
    // Out of the day's requests, or held after a publisher refusal: what is
    // left is owed exactly as when the clock runs out.
    if (Result.isError(fetched)) {
      if (ingestTimeout?.aborted && !signal.aborted) {
        summary.deferred += fillable.length - index;
        break;
      }
      return Result.err(fetched.error);
    }
    if (fetched.value === "spent" || fetched.value === true) {
      summary.deferred += fillable.length - index;
      break;
    }
  }

  return Result.ok(
    await settleListedSlice({
      publisherScope,
      adapterKey,
      lease,
      listing,
      listedIdentityKeys: items.map(({ identityKey }) => identityKey),
      now,
      reason,
      scopedDb,
      slice,
      sourceId,
      summary,
      wholeSource,
      proofObservedAt,
      listingObservedAt,
      listedAt,
      accountedByOwner,
    }),
  );
};

const TEXTLESS_RECHECK_RAW_FAILURE_SINK = failureSink({
  event: "case_law.reconciliation.textless_recheck_raw_unavailable",
  expected: [],
});

const PUBLISHER_REFUSAL_SINK = failureSink({
  event: "case_law.reconciliation.publisher_refused",
  expected: [],
});

type HeldListingItemsOptions = {
  items: readonly KeyedListingItem[];
  sourceId: SafeId<"caseLawSource">;
  reconciliation: SourceReconciliation;
};

const heldListingIdentityOptions = ({
  items,
  sourceId,
  reconciliation,
}: HeldListingItemsOptions): HeldIdentityKeysOptions => ({
  sourceId,
  identities: items.map(({ identity }) => identity),
  requireDetail: reconciliation.heldRequiresDetail,
  heldWithoutDetail: reconciliation.heldWithoutDetail,
  rowRules: {
    withoutDocument: reconciliation.heldWithoutDocument,
    recheck: reconciliation.recheckHeld,
  },
});

const selectHeldListingItems = async (
  scopedDb: ScopedDb,
  { items, sourceId, reconciliation }: HeldListingItemsOptions,
) => {
  const held = await selectHeldIdentityKeys(
    scopedDb,
    heldListingIdentityOptions({ items, sourceId, reconciliation }),
  );
  const revised = new Set<string>();
  const revisionKey = reconciliation.storedListingRevisionKey;
  if (revisionKey === undefined) {
    return { held, revised };
  }
  const byDocumentId = new Map(
    items.flatMap((item) =>
      item.identity.type === "document" && held.has(item.identityKey)
        ? [[item.identity.sourceDocumentId, item] as const]
        : [],
    ),
  );
  await forEachChunk([...byDocumentId.keys()], async (ids) => {
    const stored = await scopedDb(
      async (tx) =>
        await tx
          .select({
            sourceDocumentId: caseLawDecisions.sourceDocumentId,
            revision: sql<unknown>`jsonb_extract_path(${caseLawDecisions.metadata}, ${revisionKey})`,
          })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              inArray(caseLawDecisions.sourceDocumentId, ids),
              isNull(caseLawDecisions.redactedAt),
              sql`${decisionAbsorptionSql(caseLawDecisions.metadata)} is null`,
            ),
          )
          .limit(ids.length),
    );
    for (const { sourceDocumentId, revision } of stored) {
      const item =
        sourceDocumentId === null
          ? undefined
          : byDocumentId.get(sourceDocumentId);
      if (item === undefined) {
        panic("Held listing revision does not match its document batch");
      }
      if (
        fingerprintReconciliationPayload(revision) !==
        fingerprintReconciliationPayload(
          reconciliation.revisionOf(item.payload),
        )
      ) {
        held.delete(item.identityKey);
        revised.add(item.identityKey);
      }
    }
  });
  return { held, revised };
};

const listingRevisionStillOwed = async (
  scopedDb: ScopedDb,
  {
    item,
    sourceId,
    reconciliation,
  }: Omit<HeldListingItemsOptions, "items"> & { item: KeyedListingItem },
) =>
  reconciliation.storedListingRevisionKey !== undefined &&
  (
    await selectHeldListingItems(scopedDb, {
      items: [item],
      sourceId,
      reconciliation,
    })
  ).revised.has(item.identityKey);

type RecheckTextlessHeldOptions = {
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal | undefined;
  lease: ReconciliationLease;
  now: () => Date;
  readStoredRaw: StoredRawResultReader;
  reconciliation: SourceReconciliation;
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  resolveSourceContract: SourceContractResolver;
  sleep: (ms: number) => Promise<void>;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
};

const recheckTextlessHeldRows = async ({
  adapterKey,
  fetchDelayMs,
  holdOnRefusal,
  lease,
  now,
  readStoredRaw,
  reconciliation,
  reparseStoredRaw,
  scopedDb,
  resolveSourceContract,
  sleep,
  sourceId,
  signal,
}: RecheckTextlessHeldOptions): Promise<ReconciliationUnitSummary> => {
  const summary = emptySummary("textless-detail-rechecks");
  const recheck = reconciliation.textlessHeldRecheck;
  if (recheck === undefined) {
    return summary;
  }
  const candidates = await selectDueTextlessHeldRechecks({
    scopedDb,
    sourceId,
    now: now(),
    recheck,
  });
  summary.keyable = candidates.length;
  await lease.beforeDatabaseMark();
  // Claim the page once before external I/O. If the run dies before reaching
  // a claimed row, that row retries after the seven-day backoff; this delay
  // is acceptable for a completeness sweep and prevents rapid retry loops.
  const claimed = await claimTextlessHeldRechecks({
    scopedDb: lease.fencedDb,
    sourceId,
    now: now(),
    recheck,
    decisionIds: candidates.map(({ id }) => id),
  });

  const rows = candidates.filter(({ id }) => claimed.has(id));
  const ingestEndsAtMs = now().getTime() + RECONCILIATION_INGEST_BUDGET_MS;
  for (const [index, row] of rows.entries()) {
    signal.throwIfAborted();
    if (index > 0) {
      await abortableSleep(sleep, fetchDelayMs, signal);
    }
    const attemptedAt = now();
    if (attemptedAt.getTime() >= ingestEndsAtMs) {
      summary.deferred += rows.length - index;
      break;
    }
    // Renew even when missing raw or unavailable detail causes no domain write.
    await lease.beforeDatabaseMark();
    let raw: Uint8Array;
    if (row.sourceRaw !== null) {
      raw = new TextEncoder().encode(row.sourceRaw);
    } else if (row.sourceRawS3Key !== null) {
      const stored = await readStoredRaw(row.sourceRawS3Key);
      if (Result.isError(stored) || stored.value === null) {
        summary.failed += 1;
        if (Result.isError(stored)) {
          observeFailure(stored.error, {
            sink: TEXTLESS_RECHECK_RAW_FAILURE_SINK,
            ctx: { adapterKey, decisionId: row.id },
          });
        } else {
          logger.warn(
            "case_law.reconciliation.textless_recheck_raw_unavailable",
            {
              adapterKey,
              decisionId: row.id,
              phase: "missing",
            },
          );
        }
        continue;
      }
      raw = stored.value;
    } else {
      summary.failed += 1;
      continue;
    }

    const identity: ListingIdentity =
      row.sourceDocumentId === null
        ? {
            type: "case-number",
            caseNumber: row.caseNumber,
            language: row.language,
          }
        : { type: "document", sourceDocumentId: row.sourceDocumentId };
    const identityKey = listingIdentityKey(identity);
    if (identityKey === null) {
      summary.failed += 1;
      continue;
    }
    const item: KeyedListingItem = {
      identity,
      identityKey,
      payload: null,
      slice: reconciliation.sliceOf(row.updatedAt),
    };
    const stored: StoredRawReparseInput = {
      raw,
      contentType: row.sourceRawContentType,
      caseNumber: row.caseNumber,
      sourceDocumentId: row.sourceDocumentId,
      language: row.language,
      court: row.court,
      ecli: row.ecli,
      decisionDate: row.decisionDate,
      decisionType: row.decisionType,
      sourceUrl: row.sourceUrl,
      documentUrl: row.documentUrl,
      metadata: row.metadata ?? {},
    };
    const ingestion = ingestListedItem({
      adapterKey,
      item,
      lease,
      now: attemptedAt,
      reconciliation,
      reparseStoredRaw,
      scopedDb,
      resolveSourceContract,
      slice: item.slice,
      sourceId,
      summary,
      buildDecision: async (_payload, buildSignal) =>
        await recheck.buildDecisionFromStored(stored, buildSignal),
      failureDisposition: "hold",
      signal,
    });
    if (holdOnRefusal === undefined) {
      await ingestion;
    } else if (await ingestion.catch(holdOnRefusal)) {
      summary.deferred += rows.length - index;
      break;
    }
  }
  return summary;
};

type RetryParkedOptions = {
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal | undefined;
  lease: ReconciliationLease;
  now: () => Date;
  reconciliation: SourceReconciliation;
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  resolveSourceContract: SourceContractResolver;
  sleep: (ms: number) => Promise<void>;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
  /**
   * The whole-source slice when its UTC day has no document requests left:
   * its due items wait, still due, for the next day.
   */
  spentWholeSourceSlice: string | undefined;
};

type VerifyParkedSliceOptions = Pick<
  RetryParkedOptions,
  | "adapterKey"
  | "holdOnRefusal"
  | "lease"
  | "now"
  | "signal"
  | "sleep"
  | "sourceId"
> & {
  listSlicePage: SourceReconciliation["listSlicePage"];
  slice: string;
};

type VerifiedParkedSlice = {
  keyed: ListedSlice["keyed"];
  /** When the listing's first page was requested. */
  listingObservedAt: Date;
};

const verifyParkedSlice = async ({
  adapterKey,
  holdOnRefusal,
  lease,
  listSlicePage,
  now,
  signal,
  sleep,
  sourceId,
  slice,
}: VerifyParkedSliceOptions): Promise<VerifiedParkedSlice | true> => {
  let listingObservedAt: Date | undefined;
  const listed = (
    await Result.tryPromise({
      try: async () =>
        await listReconciliationSlice({
          adapterKey,
          proof: SLICE_LISTING_PROOF.IDENTITIES,
          useVerifiedPayload: true,
          listSlicePage: async (options) => {
            await lease.beforePublisherRequest();
            listingObservedAt ??= now();
            options.signal?.throwIfAborted();
            return await listSlicePage(options);
          },
          pageDelayMs: LIST_DELAY_MS,
          pageTimeoutMs: LIST_TIMEOUT_MS,
          slice,
          sleep,
          signal,
        }),
      catch: (error) => error,
    })
  ).andThen((result) => result);
  if (listed.isOk()) {
    if (listingObservedAt === undefined) {
      return panic("A verified listing must have requested its first page");
    }
    return { keyed: listed.value.keyed, listingObservedAt };
  }
  const { error } = listed;
  if (signal.aborted) {
    throw error;
  }
  if (
    holdOnRefusal !== undefined &&
    ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
  ) {
    return await holdOnRefusal(error);
  }
  const retryAt = new Date(now().getTime() + RECONCILIATION_SLICE_RETRY_MS);
  await lease.beforeDatabaseMark();
  await deferParkedSliceRetries(lease.fencedDb, {
    sourceId,
    leaseToken: lease.leaseToken,
    slice,
    retryAt,
  });
  throw error;
};

type SettleVerifiedParkedItemOptions = Pick<
  RetryParkedOptions,
  "lease" | "now" | "reconciliation" | "scopedDb" | "sourceId"
> & {
  cached: KeyedListingItem;
  /** The item as the verified listing shows it; absent once withdrawn. */
  current: Pick<KeyedListingItem, "identity" | "payload"> | undefined;
  listingObservedAt: Date;
  summary: ReconciliationUnitSummary;
};

/**
 * Settle a parked item against its slice's verified listing. A withdrawn or
 * already held revision is resolved; a current one is tracked under the lease
 * before its detail build can run, and returned for that build.
 */
const settleVerifiedParkedItem = async ({
  cached,
  current,
  lease,
  listingObservedAt,
  now,
  reconciliation,
  scopedDb,
  sourceId,
  summary,
}: SettleVerifiedParkedItemOptions): Promise<
  Result<KeyedListingItem | undefined, unknown>
> => {
  const currentItem =
    current === undefined
      ? undefined
      : { ...cached, identity: current.identity, payload: current.payload };
  let currentHeld = false;
  if (currentItem !== undefined) {
    const { held } = await selectHeldListingItems(scopedDb, {
      items: [currentItem],
      sourceId,
      reconciliation,
    });
    currentHeld = held.has(cached.identityKey);
  }
  await lease.beforeDatabaseMark();
  if (currentItem === undefined || currentHeld) {
    const resolved = await resolveReconciliationItem(lease.fencedDb, {
      sourceId,
      leaseToken: lease.leaseToken,
      identityKey: cached.identityKey,
      payload: cached.payload,
    });
    if (resolved.outcome === "superseded") {
      summary.deferred += 1;
    } else if (currentHeld) {
      summary.heldBefore += 1;
    }
    return Result.ok(undefined);
  }
  const refreshed = await refreshTrackedReconciliationItems(lease.fencedDb, {
    revisionOf: reconciliation.revisionOf,
    sourceId,
    leaseToken: lease.leaseToken,
    items: [currentItem],
    now: now(),
    listingObservedAt,
  });
  switch (refreshed.outcome) {
    case "superseded":
      summary.deferred += 1;
      return Result.ok(undefined);
    case "revision-conflict":
      return Result.err(refreshed.error);
    case "refreshed":
      return Result.ok(currentItem);
    default:
      return panic(
        "Unhandled reconciliation refresh outcome",
        refreshed satisfies never,
      );
  }
};

/**
 * Re-attempt the parked items that have come due.
 *
 * Revision-aware sources verify the current listing before resolving a held
 * identity or rebuilding a decision. Other sources use the queued payload.
 */
const settledParkedRetries = async ({
  revisionAware,
  candidates,
  due,
  scopedDb,
  sourceId,
  reconciliation,
}: {
  revisionAware: boolean;
  candidates: KeyedListingItem[];
  due: Awaited<ReturnType<typeof selectDueReconciliationItems>>;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  reconciliation: SourceReconciliation;
}) => {
  if (revisionAware) {
    return [];
  }
  const held = await selectHeldIdentityKeys(
    scopedDb,
    heldListingIdentityOptions({
      items: candidates,
      sourceId,
      reconciliation,
    }),
  );
  // A parked part is work even when its primary document is already kept.
  return due.filter(
    ({ identityKey, lastError }) =>
      held.has(identityKey) && !isActiveReconciliationPartRetry(lastError),
  );
};

const retryParkedItems = async ({
  adapterKey,
  fetchDelayMs,
  holdOnRefusal,
  lease,
  now,
  reconciliation,
  reparseStoredRaw,
  scopedDb,
  resolveSourceContract,
  sleep,
  sourceId,
  signal,
  spentWholeSourceSlice,
}: RetryParkedOptions): Promise<Result<ReconciliationUnitSummary, unknown>> => {
  const summary = emptySummary("parked-retries");
  const due = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: now(),
    limit: PARKED_RETRY_BATCH,
    exceptSlice: spentWholeSourceSlice,
    publicationOnly: adapterKey === ADAPTER_KEYS.CZ_US,
  });
  summary.keyable = due.length;
  const revisionAware = reconciliation.storedListingRevisionKey !== undefined;
  // The runner deadline reserves one whole listing. Pick the oldest due
  // slice and leave other slices on their existing retry schedule.
  const retrySlice = revisionAware ? due.at(0)?.slice : undefined;
  const eligible =
    retrySlice === undefined
      ? due
      : due.filter(({ slice }) => slice === retrySlice);
  summary.deferred = due.length - eligible.length;

  const candidates: KeyedListingItem[] = eligible.map(
    ({ identityKey, payload, slice }) => ({
      identity: parseListingIdentityKey(identityKey) ?? {
        type: "unidentifiable",
      },
      identityKey,
      payload,
      slice,
    }),
  );

  const heldItems = await settledParkedRetries({
    revisionAware,
    candidates,
    due,
    scopedDb,
    sourceId,
    reconciliation,
  });
  summary.heldBefore = heldItems.length;
  if (heldItems.length > 0) {
    await lease.beforeDatabaseMark();
    const resolved = await resolveReconciliationItems(lease.fencedDb, {
      sourceId,
      leaseToken: lease.leaseToken,
      items: heldItems,
    });
    if (resolved.outcome === "superseded") {
      summary.deferred = candidates.length;
      return Result.ok(summary);
    }
  }
  const isolatedParts = new Map(
    due.map(({ identityKey, lastError }) => [
      identityKey,
      isolatedReconciliationPart(lastError),
    ]),
  );
  const settledKeys = new Set(heldItems.map(({ identityKey }) => identityKey));
  const outstanding = candidates.filter(
    ({ identityKey }) => !settledKeys.has(identityKey),
  );
  let ingestEndsAtMs = revisionAware
    ? undefined
    : now().getTime() + RECONCILIATION_INGEST_BUDGET_MS;
  const sliceBuilders = new Map<
    string,
    SourceReconciliation["buildDecision"]
  >();
  let fresh: VerifiedParkedSlice | undefined;
  let fetched = 0;
  // A retry of a whole-source item spends the same daily allowance its walks
  // do; once the day is spent, the slice's remaining items stay due.
  const wholeSource = reconciliation.wholeSource;
  let wholeSourceSpent = false;
  for (const [index, cached] of outstanding.entries()) {
    signal.throwIfAborted();
    // A revision-aware retry paces after its verification instead.
    if (fetched > 0 && !revisionAware) {
      await abortableSleep(sleep, fetchDelayMs, signal);
    }
    // After the pause, for the reason given in `walkSlice`. Their backoff
    // already decides when each is asked again, so the ones this unit did not
    // reach simply stay due for the next.
    if (ingestEndsAtMs !== undefined && now().getTime() >= ingestEndsAtMs) {
      summary.deferred += outstanding.length - index;
      break;
    }
    const itemWholeSource =
      wholeSource?.slice === cached.slice ? wholeSource : undefined;
    if (itemWholeSource !== undefined && wholeSourceSpent) {
      summary.deferred += 1;
      continue;
    }
    let item = cached;
    if (revisionAware) {
      if (fresh === undefined) {
        // db-await-in-loop: one verification for the selected slice
        const listing = await verifyParkedSlice({
          adapterKey,
          holdOnRefusal,
          lease,
          listSlicePage: reconciliation.listSlicePage,
          now,
          slice: cached.slice,
          sleep,
          sourceId,
          signal,
        });
        if (listing === true) {
          summary.deferred += outstanding.length - index;
          break;
        }
        fresh = listing;
      }
      // Start the item budget once there is a verified listing to act on.
      ingestEndsAtMs ??= now().getTime() + RECONCILIATION_INGEST_BUDGET_MS;
      // db-await-in-loop: settle each item of the bounded retry batch against its verified listing under the lease
      const settled = await settleVerifiedParkedItem({
        cached,
        current: fresh.keyed.get(cached.identityKey),
        lease,
        listingObservedAt: fresh.listingObservedAt,
        now,
        reconciliation,
        scopedDb,
        sourceId,
        summary,
      });
      if (settled.isErr()) {
        return settled;
      }
      const current = settled.value;
      if (current === undefined) {
        continue;
      }
      item = current;
      await abortableSleep(sleep, fetchDelayMs, signal);
      if (now().getTime() >= ingestEndsAtMs) {
        summary.deferred += outstanding.length - index;
        break;
      }
    }
    let buildDecision = sliceBuilders.get(item.slice);
    if (buildDecision === undefined) {
      buildDecision =
        reconciliation.createSliceBuildDecision?.() ??
        reconciliation.buildDecision;
      sliceBuilders.set(item.slice, buildDecision);
    }
    // db-await-in-loop: paced publisher fetch per due item, under a lease and a clock budget
    const ingested = await ingestListedWithinRequestDay({
      adapterKey,
      buildDecision,
      holdOnRefusal,
      item,
      lease,
      now,
      reconciliation,
      reparseStoredRaw,
      scopedDb,
      resolveSourceContract,
      slice: item.slice,
      sourceId,
      summary,
      signal,
      listingObservedAt: fresh?.listingObservedAt,
      wholeSource: itemWholeSource,
      isolatedPart: isolatedParts.get(item.identityKey),
    });
    if (ingested === true) {
      summary.deferred += outstanding.length - index;
      break;
    }
    if (ingested === "spent") {
      wholeSourceSpent = true;
      summary.deferred += 1;
    } else {
      fetched += 1;
    }
  }
  return Result.ok(summary);
};

type HoldOnRefusal = (error: unknown) => Promise<true>;

type PublisherRefusalHolderOptions = {
  adapterKey: string;
  lease: ReconciliationLease;
  minimumHoldMs: number | undefined;
  now: () => Date;
  signal: AbortSignal;
};

/**
 * For a source declaring a publisher hold: hold it after a refusal and report
 * the unit as held. Any other failure, or one after cancellation, propagates.
 */
const publisherRefusalHolder = ({
  adapterKey,
  lease,
  minimumHoldMs,
  now,
  signal,
}: PublisherRefusalHolderOptions): HoldOnRefusal | undefined =>
  minimumHoldMs === undefined
    ? undefined
    : async (error) => {
        if (
          signal.aborted ||
          ingestionStopKindOf(error) !== INGESTION_STOP_KIND.PUBLISHER_REFUSAL
        ) {
          throw error;
        }
        await extendPublisherRefusalHold({
          error,
          lease,
          minimumHoldMs,
          nowMs: now().getTime(),
          scopedDb: lease.fencedDb,
        });
        observeFailure(error, {
          sink: PUBLISHER_REFUSAL_SINK,
          ctx: { adapterKey },
        });
        return true;
      };

type PublisherRefusalState =
  { type: "held" } | { type: "open"; holdOnRefusal: HoldOnRefusal | undefined };

/**
 * A source inside its publisher hold does no work. Otherwise its units hold
 * it on a refusal, when it declares a hold.
 */
const publisherRefusalState = ({
  adapterKey,
  lease,
  now,
  reconciliation,
  signal,
}: Omit<PublisherRefusalHolderOptions, "minimumHoldMs"> & {
  reconciliation: SourceReconciliation;
}): PublisherRefusalState => {
  const minimumHoldMs = reconciliation.publisherRefusalHoldMs;
  if (
    minimumHoldMs !== undefined &&
    isPublisherRefusalHeld(lease.source.config, now().getTime(), minimumHoldMs)
  ) {
    return { type: "held" };
  }
  return {
    type: "open",
    holdOnRefusal: publisherRefusalHolder({
      adapterKey,
      lease,
      minimumHoldMs,
      now,
      signal,
    }),
  };
};

type ExecuteReconciliationUnitOptions = Pick<
  ReconciliationWorkUnitOptions,
  | "adapterKey"
  | "fetchDelayMs"
  | "now"
  | "reparseStoredRaw"
  | "scopedDb"
  | "sleep"
  | "sourceId"
  | "signal"
  | "waitForLeaseTimer"
> & {
  publisherScope: ReturnType<typeof censusScope>;
  publicationTurnStartedAt?: number | undefined;
  readStoredRaw: StoredRawResultReader;
  reconciliation: SourceReconciliation;
  sliceIngestBudget: number;
  sliceRetries: SliceRetrySchedule;
  spentWholeSourceSlice: string | undefined;
  unit: ReconciliationWorkUnit;
};

const executeSliceUnit = async (
  options: WalkSliceOptions & { sliceRetries: SliceRetrySchedule },
): Promise<Result<ReconciliationUnitOutcome, unknown>> => {
  const {
    adapterKey,
    holdOnRefusal,
    lease,
    now,
    reason,
    signal,
    slice,
    sliceRetries,
    sourceId,
  } = options;
  const walked = Result.flatten(
    await Result.tryPromise({
      try: async () => await walkSlice(options),
      catch: (error) => error,
    }),
  );
  if (Result.isOk(walked)) {
    return Result.ok({ type: "worked", summary: walked.value });
  }
  if (walked.error === PUBLICATION_LISTING_CANNOT_FIT && !signal.aborted) {
    const split = publicationRange(slice).children.length > 0;
    const failure = split
      ? PUBLICATION_RANGE_FAILURE.split
      : PUBLICATION_RANGE_FAILURE.cannotFit;
    await recordSliceWalkFailure(lease.fencedDb, {
      sourceId,
      slice: publicationFailureKey(slice, failure),
      walkError: failure,
    });
    logger.warn("case_law.reconciliation.publication_range_cannot_fit", {
      adapterKey,
      sourceId,
      slice,
      split,
    });
    return Result.ok({
      type: "aborted",
      cause: {
        type: "cannot-fit",
        adapterKey,
        slice,
        split,
      },
    });
  }
  if (!isSignalAborted(signal)) {
    const { error } = walked;
    const wideListing = options.publicationListingMs !== PUBLICATION_LISTING_MS;
    // The walk is all-or-nothing by design: a listing that failed part
    // way through writes no counts, so the slice is owed exactly as
    // much as before. Recorded as failed, so the sweep's frontier and
    // the backlog move past it and the retry arm owns it; and held in
    // this process for its retry, because the tip is re-derived from
    // the clock and would otherwise be handed straight back. Named
    // here because the loop's window tally reports how many turns
    // threw without saying over what; the slice a source cannot walk
    // is the one fact that turns a standing error rate into something
    // an operator can reproduce. Measured from the failure, not from
    // the unit's start: a slice is several paginated requests and a
    // walk can spend most of the runner's deadline before it throws,
    // which would leave the hold shorter than it says or already
    // expired.
    let needsWiderBudget: boolean;
    try {
      // A refusal also holds the source before the slice is recorded.
      if (
        holdOnRefusal !== undefined &&
        ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      ) {
        await holdOnRefusal(error);
      }
      needsWiderBudget = await recordSliceWalkFailure(lease.fencedDb, {
        sourceId,
        slice,
        walkError: describeWalkError(error),
        ...(options.publicationTurnStartedAt === undefined
          ? {}
          : {
              publicationAttempt: {
                failedAt: now(),
                wideListing,
                listingTimedOut:
                  !wideListing &&
                  AdapterFetchError.is(error) &&
                  error.cause === PUBLICATION_LISTING_TIMEOUT,
              },
            }),
      });
    } finally {
      if (!isSignalAborted(signal)) {
        sliceRetries.set(
          slice,
          now().getTime() + RECONCILIATION_SLICE_RETRY_MS,
        );
      }
    }
    logger.warn("case_law.reconciliation.slice_failed", {
      adapterKey,
      slice,
      reason,
      // Same reason as the item sink above: a walk that throws
      // without a code is otherwise reported as a bare tag.
      ...errorFingerprint(error, "case-law"),
      ...errorSystemFields(error),
      ...pgErrorFields(error),
    });
    if (needsWiderBudget) {
      return Result.ok({
        type: "aborted",
        cause: {
          type: wideListing ? "wide-listing-failed" : "needs-wider-budget",
          adapterKey,
          slice,
        },
      });
    }
  }
  return Result.err(walked.error);
};

type OpenReconciliationTurnOptions = Pick<
  ExecuteReconciliationUnitOptions,
  "adapterKey" | "now" | "publicationTurnStartedAt"
> & {
  callerSignal: AbortSignal | undefined;
  unit: Exclude<ReconciliationWorkUnit, { type: "idle" }>;
};

type ReconciliationTurn =
  | { type: "closed"; outcome: ReconciliationUnitOutcome }
  | {
      type: "open";
      publicationListingMs: number;
      signal: AbortSignal | undefined;
      /** The turn's own end, apart from the caller's signal. */
      timeout: AbortSignal | undefined;
    };

/**
 * The time a publication turn has left for this unit: an abort when a slice
 * cannot fit or the turn has run out, else the listing allowance and the
 * caller's signal bounded by the turn's end.
 */
const openReconciliationTurn = ({
  adapterKey,
  callerSignal,
  now,
  publicationTurnStartedAt,
  unit,
}: OpenReconciliationTurnOptions): ReconciliationTurn => {
  const publicationListingMs =
    unit.type === "slice" && unit.publicationWideListing === true
      ? RECONCILIATION_LISTING_WORST_CASE_MS
      : PUBLICATION_LISTING_MS;
  if (publicationTurnStartedAt === undefined) {
    return {
      type: "open",
      publicationListingMs,
      signal: callerSignal,
      timeout: undefined,
    };
  }
  const remainingTurnMs =
    publicationTurnStartedAt +
    publicationListingMs +
    PUBLICATION_APPLY_MS +
    PUBLICATION_SETTLEMENT_MS -
    now().getTime();
  if (
    unit.type === "slice" &&
    remainingTurnMs <
      PUBLICATION_APPLY_MS +
        PUBLICATION_SETTLEMENT_MS +
        PUBLICATION_PAGE_ALLOWANCE_MS
  ) {
    return {
      type: "closed",
      outcome: {
        type: "aborted",
        cause: {
          type: "cannot-fit",
          adapterKey,
          slice: unit.slice,
          split: false,
        },
      },
    };
  }
  if (remainingTurnMs <= 0) {
    return { type: "closed", outcome: { type: "aborted" } };
  }
  const timeout = AbortSignal.timeout(remainingTurnMs);
  return {
    type: "open",
    publicationListingMs,
    signal:
      callerSignal === undefined
        ? timeout
        : AbortSignal.any([callerSignal, timeout]),
    timeout,
  };
};

const executeReconciliationUnit = async ({
  publisherScope,
  publicationTurnStartedAt,
  adapterKey,
  fetchDelayMs,
  now,
  reparseStoredRaw,
  readStoredRaw,
  reconciliation,
  scopedDb,
  sliceIngestBudget,
  sliceRetries,
  sleep,
  sourceId,
  spentWholeSourceSlice,
  unit,
  signal: callerSignal,
  waitForLeaseTimer,
}: ExecuteReconciliationUnitOptions): Promise<
  Result<ReconciliationUnitOutcome, unknown>
> => {
  if (unit.type === "idle") {
    return Result.ok({ type: "idle" });
  }
  const turn = openReconciliationTurn({
    adapterKey,
    callerSignal,
    now,
    publicationTurnStartedAt,
    unit,
  });
  if (turn.type === "closed") {
    return Result.ok(turn.outcome);
  }
  const { publicationListingMs } = turn;
  const outcome = await withRenewingCaseLawSourceIngestionLease(
    {
      scopedDb,
      sourceId,
      signal: turn.signal,
      waitForTimer: waitForLeaseTimer,
    },
    async ({
      lease,
      signal,
    }): Promise<Result<ReconciliationUnitOutcome, unknown>> => {
      const refusal = publisherRefusalState({
        adapterKey,
        lease,
        now,
        reconciliation,
        signal,
      });
      if (refusal.type === "held") {
        return Result.ok({ type: "idle" });
      }
      const { holdOnRefusal } = refusal;
      if (publicationTurnStartedAt !== undefined) {
        await closeLegacyAnnualItems(lease.fencedDb, {
          sourceId,
          leaseToken: lease.leaseToken,
        });
      }
      const resolveSourceContract = createSourceContractResolver(scopedDb);
      switch (unit.type) {
        case "parked-retries":
          return (
            await retryParkedItems({
              adapterKey,
              fetchDelayMs,
              holdOnRefusal,
              lease,
              now,
              reconciliation,
              reparseStoredRaw,
              scopedDb,
              resolveSourceContract,
              sleep,
              sourceId,
              signal,
              spentWholeSourceSlice,
            })
          ).map((summary) => ({ type: "worked", summary }));
        case "textless-detail-rechecks":
          return Result.ok({
            type: "worked",
            summary: await recheckTextlessHeldRows({
              adapterKey,
              fetchDelayMs,
              holdOnRefusal,
              lease,
              now,
              readStoredRaw,
              reconciliation,
              reparseStoredRaw,
              scopedDb,
              resolveSourceContract,
              sleep,
              sourceId,
              signal,
            }),
          });
        case "slice": {
          // Other workers can settle or fail the slice between planning and
          // taking the lease. The same checkpoint cannot answer both turns.
          if (
            unit.reason === SLICE_WALK_REASON.CRAWL_RECOVERY &&
            (reconciliation.wholeSource?.slice !== unit.slice ||
              !(await consumeWholeSourceCrawlProof({
                lease,
                sourceId,
                wholeSource: reconciliation.wholeSource,
                sliceRetries,
                at: now(),
              })))
          ) {
            return Result.ok({ type: "idle" });
          }
          return await executeSliceUnit({
            publisherScope,
            adapterKey,
            fetchDelayMs,
            holdOnRefusal,
            ingestBudget:
              reconciliation.wholeSource?.slice === unit.slice
                ? reconciliation.wholeSource.ingestBudget
                : sliceIngestBudget,
            lease,
            now,
            reason: unit.reason,
            reconciliation,
            reparseStoredRaw,
            scopedDb,
            resolveSourceContract,
            slice: unit.slice,
            sleep,
            sourceId,
            signal,
            publicationTurnStartedAt,
            publicationListingMs,
            sliceRetries,
          });
        }
        default: {
          unit satisfies never;
          return panic(
            `Unhandled reconciliation work unit: ${JSON.stringify(unit)}`,
          );
        }
      }
    },
  );
  if (outcome === null) {
    return Result.ok({ type: "leased" });
  }
  if (outcome.type === "finished") {
    return outcome.value;
  }
  if (outcome.type === "failed") {
    if (turn.timeout?.aborted === true) {
      return Result.ok({ type: "aborted" });
    }
    return Result.err(outcome.error);
  }
  const slice = unit.type === "slice" ? unit.slice : null;
  if (slice !== null) {
    sliceRetries.set(slice, now().getTime() + RECONCILIATION_SLICE_RETRY_MS);
  }
  logger.info("case_law.reconciliation.lease_lost", {
    adapterKey,
    sourceId,
    slice,
    reason: outcome.reason,
    detail: SOURCE_LEASE_LOSS_MESSAGE[outcome.reason],
  });
  return Result.ok({
    type: "aborted",
    cause: { ...outcome, adapterKey, sourceId, slice },
  });
};

/**
 * Decide what this source owes next and do exactly that much.
 *
 * The lease is taken per unit, not per loop: a unit is bounded work, and
 * holding the source between units would block the crawl for as long as the
 * daemon lives. A source another writer holds reports `leased`, which is not
 * an error — the next iteration asks again.
 */
/**
 * Refuse a unit whose budgets or whole-source declaration no walk could keep
 * to. A programming error in the adapter's declaration, never a runtime state.
 */
const assertReconciliationDeclaration = ({
  adapterKey,
  reconciliation: adapterReconciliation,
  sliceIngestBudget,
}: {
  adapterKey: string;
  reconciliation: SourceReconciliation;
  sliceIngestBudget: number;
}): void => {
  if (
    !Number.isInteger(sliceIngestBudget) ||
    sliceIngestBudget < 1 ||
    sliceIngestBudget > MAX_SLICE_INGEST_BUDGET
  ) {
    panic(
      `reconciliation slice ingest budget must be an integer in 1..${MAX_SLICE_INGEST_BUDGET}: ${sliceIngestBudget}`,
    );
  }
  const declaredWholeSource = adapterReconciliation.wholeSource;
  if (
    declaredWholeSource !== undefined &&
    (!Number.isInteger(declaredWholeSource.ingestBudget) ||
      declaredWholeSource.ingestBudget < 1 ||
      declaredWholeSource.ingestBudget > MAX_SLICE_INGEST_BUDGET)
  ) {
    panic(
      `${adapterKey}: whole-source ingest budget must be an integer in 1..${MAX_SLICE_INGEST_BUDGET}: ${declaredWholeSource.ingestBudget}`,
    );
  }
  if (
    declaredWholeSource !== undefined &&
    (!Number.isInteger(declaredWholeSource.dailyDocumentRequests) ||
      declaredWholeSource.dailyDocumentRequests < 1)
  ) {
    panic(
      `${adapterKey}: whole-source daily document requests must be a positive integer: ${declaredWholeSource.dailyDocumentRequests}`,
    );
  }
  // The textless recheck builds from a stored row, which states no listing
  // payload to count requests from: it could not keep to the daily ceiling.
  if (
    declaredWholeSource !== undefined &&
    adapterReconciliation.textlessHeldRecheck !== undefined
  ) {
    panic(
      `${adapterKey}: a whole-source slice's daily document requests cannot bound the textless held recheck; declare one or the other`,
    );
  }
};

/**
 * The whole-source slice's ledger for today, read before the other plan
 * reads. A slice whose day is spent, or that has no ledger row to reserve on
 * yet, keeps its due parked items waiting, so the parked arm does not take
 * turns it cannot spend.
 */
const readWholeSourceDay = async ({
  reconciliation,
  scopedDb,
  sourceId,
  startedAt,
}: {
  reconciliation: SourceReconciliation;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  startedAt: Date;
}): Promise<{
  wholeSourceLedger: WholeSourceLedger | null;
  spentWholeSourceSlice: string | undefined;
}> => {
  const wholeSource = reconciliation.wholeSource;
  if (wholeSource === undefined) {
    return { wholeSourceLedger: null, spentWholeSourceSlice: undefined };
  }
  const wholeSourceLedger = await selectWholeSourceLedger(scopedDb, {
    day: utcDayOf(startedAt),
    sourceId,
    slice: wholeSource.slice,
    wholeSource,
  });
  return {
    wholeSourceLedger,
    spentWholeSourceSlice:
      wholeSourceLedger === null || wholeSourceLedger.documentRequestsLeft === 0
        ? wholeSource.slice
        : undefined,
  };
};

const planLegacyReconciliationUnit = async ({
  reconciliation,
  startedAt,
  scopedDb,
  sourceId,
  heldSlices,
  signal,
  sliceRetries,
}: {
  reconciliation: SourceReconciliation;
  startedAt: Date;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  heldSlices: string[];
  signal: AbortSignal | undefined;
  sliceRetries: SliceRetrySchedule;
}) => {
  const tipSlices = tipWindowSlices(reconciliation, startedAt);
  const staleBefore = new Date(
    startedAt.getTime() - RECONCILIATION_SLICE_STALE_MS,
  );
  // The tip window's own start, which is also the ceiling on everything the
  // sweep and the recheck may reach for: the tip is re-walked on its own
  // cadence and needs neither.
  const tipStart = tipSlices.at(-1) ?? reconciliation.sliceOf(startedAt);
  // The floor under every read of the ledger below, so the backlog, the retry
  // arm, the recheck and the sweep's frontier all describe the same range.
  // Rows below it are history the source once swept and no longer covers:
  // left selectable, a short one among them can never settle and would be
  // re-listed on every turn.
  const fromSlice = reconciliation.firstSlice;

  const { wholeSourceLedger, spentWholeSourceSlice } = await readWholeSourceDay(
    {
      reconciliation,
      scopedDb,
      sourceId,
      startedAt,
    },
  );

  const [
    tipCheckedAt,
    shortRows,
    oldestLedgerSlice,
    dueParked,
    recheckCandidate,
    failedCandidate,
    dueTextlessHeldRechecks,
  ] = await Promise.all([
    selectTipCheckedAt(scopedDb, sourceId, tipSlices),
    selectStaleShortSlices(scopedDb, {
      sourceId,
      staleBefore,
      heldSlices,
      fromSlice,
    }),
    selectOldestLedgerSlice(scopedDb, { sourceId, fromSlice }),
    hasDueParkedItems(scopedDb, sourceId, startedAt, {
      exceptSlice: spentWholeSourceSlice,
    }),
    // Asked every turn rather than only once the higher priorities come up
    // empty: idle is the steady state of a surveyed source, so the branch
    // that skipped it would almost never be taken, and one more bounded read
    // in the batch already in flight costs no extra round trip.
    selectRecheckCandidate(scopedDb, {
      sourceId,
      belowSlice: tipStart,
      heldSlices,
      fromSlice,
    }),
    selectFailedSliceCandidate(scopedDb, { sourceId, heldSlices, fromSlice }),
    reconciliation.textlessHeldRecheck === undefined
      ? Promise.resolve(false)
      : hasDueTextlessHeldRecheck({
          scopedDb,
          sourceId,
          now: startedAt,
          recheck: reconciliation.textlessHeldRecheck,
        }),
  ]);
  if (isSignalAborted(signal)) {
    return null;
  }

  const terminalBySlice = await countTerminalReconciliationItemsBySlice(
    scopedDb,
    { sourceId, slices: shortRows.map(({ slice }) => slice) },
  );
  const { settled, unsettled } = partitionShortSliceCandidates(
    shortRows.map(({ checkedAt, collected, reported, slice }) => ({
      slice,
      reported,
      collected,
      checkedAt,
      terminal: terminalBySlice.get(slice) ?? 0,
    })),
  );

  // Touch the settled rows so they leave the stale window.
  //
  // A settled slice stays short by definition, so it is never re-walked and
  // its `checkedAt` never moves on its own — which makes it the oldest-checked
  // row forever. The candidate read is a bounded oldest-first window, so
  // enough settled rows fill it completely and the unsettled slices behind
  // them are never selected again: priority 3 dies silently while the loop
  // still looks busy. Every settled row takes the same stamp, so the whole
  // window costs one update and lands back at its young end, and a settled
  // backlog is paged through a window at a time instead of blocking the queue.
  //
  // Not a work unit: touching is bookkeeping, and selection continues over
  // whatever is genuinely owed in the same iteration. Outside the lease, like
  // the crawl's own ledger writes.
  await touchSliceCoverages(scopedDb, {
    sourceId,
    slices: settled.map(({ slice }) => slice),
  });

  // The sweep frontier: the oldest slice with any row, bounded above by the
  // tip window's own start so a source with only tip rows still sweeps.
  const frontier =
    oldestLedgerSlice === null || oldestLedgerSlice > tipStart
      ? tipStart
      : oldestLedgerSlice;

  const unit = selectReconciliationWorkUnit({
    now: startedAt,
    hasDueParkedItems: dueParked,
    hasDueTextlessDetailRechecks: dueTextlessHeldRechecks,
    tipSlices,
    tipCheckedAt: new Map(
      tipCheckedAt.map(({ slice, checkedAt }) => [slice, checkedAt]),
    ),
    unsettledShortSlices: unsettled,
    wholeSourceBacklog: wholeSourceBacklogOf(wholeSourceLedger),
    failedCandidate,
    sweepSlice: reconciliation.previousSlice(frontier),
    recheckCandidate,
    slicesHeldForRetry: new Set(heldSlices),
    staleAfterMs: RECONCILIATION_SLICE_STALE_MS,
    recheckAfterMs: RECONCILIATION_SETTLED_RECHECK_MS,
    failedRetryAfterMs: RECONCILIATION_FAILED_SLICE_RETRY_MS,
  });

  const wholeSource = reconciliation.wholeSource;
  if (
    unit.type === "idle" &&
    wholeSource?.crawlRecovery === "same-complete-listing" &&
    spentWholeSourceSlice === undefined &&
    wholeSourceCrawlProofIsUsable(
      await scopedDb(
        async (tx) =>
          await readWholeSourceCrawlProof(tx, sourceId, wholeSource.slice),
      ),
      wholeSource,
      sliceRetries,
      startedAt,
    )
  ) {
    return {
      unit: {
        type: "slice",
        slice: wholeSource.slice,
        reason: SLICE_WALK_REASON.CRAWL_RECOVERY,
      } satisfies ReconciliationWorkUnit,
      spentWholeSourceSlice,
    };
  }
  return { unit, spentWholeSourceSlice };
};

export const runReconciliationWorkUnit = async ({
  adapterKey,
  fetchDelayMs,
  now,
  reconciliation: adapterReconciliation,
  reparseStoredRaw,
  readStoredRaw = readStoredRawFromS3,
  scopedDb,
  sleep,
  sliceIngestBudget = DEFAULT_SLICE_INGEST_BUDGET,
  sliceRetries,
  sourceId,
  signal,
  waitForLeaseTimer,
}: ReconciliationWorkUnitOptions): Promise<ReconciliationUnitOutcome> => {
  if (isSignalAborted(signal)) {
    return { type: "aborted" };
  }
  assertReconciliationDeclaration({
    adapterKey,
    reconciliation: adapterReconciliation,
    sliceIngestBudget,
  });
  const startedAt = now();
  const publicationWalk =
    adapterKey === ADAPTER_KEYS.CZ_US
      ? publicationMonthWalk(startedAt)
      : undefined;
  const publicationPilot = publicationWalk !== undefined;
  const config = await selectSourceConfig(scopedDb, sourceId);

  // Everything below reads the floored walk, so the configured floor is
  // applied here rather than at each place that would otherwise have to
  // remember it: the tip window, the sweep, and the frontier between them.
  const floored = floorSliceWalk({
    adapterKey,
    config: publicationPilot ? publicationFloorConfig(config) : config,
    now: startedAt,
    walk: { ...adapterReconciliation, ...publicationWalk },
  });
  if (Result.isError(floored)) {
    // Logged here because the loop's window tally counts these turns without
    // saying what cannot be used: the value an operator has to fix leaves
    // the process only through this record.
    logger.error("case_law.reconciliation.floor_rejected", {
      adapterKey,
      reason: sanitizeQueryErrorText(floored.error.message),
    });
    return { type: "misconfigured" };
  }
  const reconciliation = floored.value;

  // Dropped as they come due rather than left to accumulate: the map is the
  // process's memory of what it has just failed to walk, and an expired entry
  // is a slice the selection is free to pick again. Before the reads, because
  // the backlog query excludes the held ones and must not exclude a slice
  // whose hold ended.
  for (const [slice, retryAtMs] of sliceRetries) {
    if (retryAtMs <= startedAt.getTime()) {
      sliceRetries.delete(slice);
    }
  }
  const heldSlices = [...sliceRetries.keys()];

  const plan = publicationPilot
    ? {
        unit: await planPublicationUnit({
          scopedDb,
          sourceId,
          walk: reconciliation,
          now: startedAt,
          heldSlices: new Set(heldSlices),
          hasDueParkedItems: await hasDueParkedItems(
            scopedDb,
            sourceId,
            startedAt,
            { publicationOnly: true },
          ),
        }),
        spentWholeSourceSlice: undefined,
      }
    : await planLegacyReconciliationUnit({
        reconciliation,
        startedAt,
        scopedDb,
        sourceId,
        heldSlices,
        signal,
        sliceRetries,
      });
  if (plan === null || isSignalAborted(signal)) {
    return { type: "aborted" };
  }
  const { spentWholeSourceSlice } = plan;
  const unit =
    plan.unit.type === "idle" &&
    publicationPilot &&
    (await hasLegacyAnnualItems(scopedDb, sourceId))
      ? { type: "parked-retries" as const }
      : plan.unit;
  if (unit.type === "idle") {
    return { type: "idle" };
  }

  const executed = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await executeReconciliationUnit({
          publicationTurnStartedAt: publicationPilot
            ? startedAt.getTime()
            : undefined,
          publisherScope: censusScope(
            publicationWalk ?? adapterReconciliation,
            startedAt,
          ),
          adapterKey,
          fetchDelayMs,
          now,
          reparseStoredRaw,
          readStoredRaw,
          reconciliation,
          scopedDb,
          signal,
          waitForLeaseTimer,
          sliceIngestBudget,
          sliceRetries,
          sleep,
          sourceId,
          spentWholeSourceSlice,
          unit,
        }),
      catch: (error) => error,
    }),
  );
  if (Result.isError(executed)) {
    if (isSignalAborted(signal)) {
      return { type: "aborted" };
    }
    // Work-unit boundary: the runner treats a rejected turn as a failure
    // and applies its per-source backoff.
    throw executed.error;
  }
  return executed.value;
};
