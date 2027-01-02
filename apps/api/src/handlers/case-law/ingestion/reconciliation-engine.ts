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
  lte,
  min,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
  SOURCE_FINGERPRINT_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type {
  HeldRowRules,
  IngestionResult,
  ListingExclusion,
  ListingIdentity,
  PendingReconciliationPart,
  ReconciliationBuildOutcome,
  ReconciliationListingItem,
  SourceAdapter,
  SourceReconciliation,
  StoredRawReparseInput,
  StoredRawResultReader,
  WholeSourceSlice,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  acceptedDocument,
  listingExclusionErrorTag,
  listingIdentityKey,
  parseListingIdentityKey,
  SOURCE_TOTAL_BASIS,
  StoredRawReadError,
  unkeyableErrorTag,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  heldDocumentFailureState,
  orderedDocumentHoldState,
  publisherPartHoldKey,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import {
  CONSECUTIVE_DOCUMENT_REFUSALS,
  createPublisherReadSequence,
  PublisherPageError,
  readListingHold,
} from "@stll/case-law-ingestion-core/publisher-page";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { loadOnce } from "@stll/concurrency/load-once";
import type {
  AdmitOwedBatch,
  ListingAdmission,
} from "@stll/db-load-gate/reconciliation-governor";
import { sanitizeQueryErrorText } from "@stll/errors";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { anyOf } from "@/api/db/predicates";
import type { IngestionScopedDb, ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCoverageSlices,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
} from "@/api/db/schema";
import { setSharedTransactionLifetime } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { abortableSleep } from "@/api/handlers/case-law/ingestion/abortable-sleep";
import {
  documentRequestsLeft,
  recordSliceCoverage,
  recordSlicesOwed,
  recordSliceUnfinished,
  recordSliceWalkFailure,
  SLICE_NEVER_READ_AT,
} from "@/api/handlers/case-law/ingestion/coverage-ledger";
import { czIsirProceedingRemoval } from "@/api/handlers/case-law/ingestion/cz-isir-proceeding-removal";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  createDocxBrakeTickBudget,
  DOCX_BRAKE_ADAPTER_KEYS,
  type DocxBrakeTickBudget,
  type ReconciliationDocxBrakeScope,
  withReconciliationDocxBrakeScope,
} from "@/api/handlers/case-law/ingestion/pipeline/docx-parser-brake-scope";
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
import { processSupplement } from "@/api/handlers/case-law/ingestion/pipeline/supplement";
import type { ProcessSupplementResult } from "@/api/handlers/case-law/ingestion/pipeline/supplement-types";
import { writeOrderedDocumentHold } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import {
  planPublicationUnit,
  publicationFloorConfig,
} from "@/api/handlers/case-law/ingestion/publication-reconciliation";
import {
  createPublisherServedReporter,
  extendPublisherRefusalHold,
  isRepeatedItemRefusal,
  isUnaskedPublisherHold,
} from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import {
  readReconciliationAttempts,
  recordReconciliationAttempt,
} from "@/api/handlers/case-law/ingestion/reconciliation-attempts";
import { initialReconciliationFailures } from "@/api/handlers/case-law/ingestion/reconciliation-internal-failures";
import type {
  FailedSliceCandidate,
  LedgerSlice,
  ReconciliationWorkUnit,
  SliceWalkReason,
  WholeSourceLedger,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import {
  floorSliceWalk,
  readsListing,
  RECONCILIATION_FAILED_SLICE_RETRY_MS,
  RECONCILIATION_SETTLED_RECHECK_MS,
  RECONCILIATION_SLICE_STALE_MS,
  selectReconciliationCandidate,
  SLICE_WALK_REASON,
  tipCandidateKey,
  tipWindowSlices,
  wholeSourceBacklogOf,
} from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import {
  type ReconciliationTurn,
  type ReconciliationTurnStop,
  runBoundedReconciliationTurn,
} from "@/api/handlers/case-law/ingestion/reconciliation-turn";
import {
  beginReconciliationWalk,
  discardExpiredReconciliationWalk,
  discardReconciliationWalk,
  discardReconciliationWalkWith,
  discardStoppedReconciliationWalk,
  markReconciliationWalkHeld,
  readReconciliationWalk,
  readReconciliationWalkPage,
  type ReconciliationWalk,
  reconciliationWalkExpired,
  reportStoppedReconciliationWalk,
  resumeReconciliationWalk,
  saveReconciliationWalkPage,
  settleReconciliationWalk,
} from "@/api/handlers/case-law/ingestion/reconciliation-walk-store";
import {
  type ListedSlice,
  listReconciliationSlice,
  MAX_SLICE_PAGES,
  SLICE_LISTING_PASSES,
  SLICE_LISTING_PROOF,
  type SliceListingCheckpoint,
} from "@/api/handlers/case-law/ingestion/slice-listing";
import { sourceControlRefusal } from "@/api/handlers/case-law/ingestion/source-controls";
import {
  setSourceReportedTotal,
  sourceTotalOriginOf,
} from "@/api/handlers/case-law/ingestion/source-totals";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  type CheckedPayloadReader,
  checkedPayloadReader,
  isStoredPayloadMismatch,
} from "@/api/lib/case-law/checked-payload-reader";
import { censusScope } from "@/api/lib/case-law/completeness-census";
import { recordCompletenessCensus } from "@/api/lib/case-law/completeness-census-writer";
import { decisionAbsorptionSql } from "@/api/lib/case-law/decision-absorption";
import { decisionTextAvailabilitySelection } from "@/api/lib/case-law/decision-text-availability";
import { selectAttachmentDocumentIds } from "@/api/lib/case-law/held-attachment-reads";
import {
  bindAdmittedCaseLawEnvelopeObjects,
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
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
  discardOldWholeSourceRollover,
  outstandingRolloverCharge,
  releaseWholeSourceRollover,
  reserveWholeSourceDocumentRequests,
} from "@/api/lib/case-law/whole-source-request-ledger";
import { lockUnleasedCaseLawSourceForReconciliation } from "@/api/lib/db/aggregate-lock";
import {
  type TimestampCasToken,
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import {
  errorFingerprint,
  errorSystemFields,
  errorTag,
} from "@/api/lib/errors/utils";
import type {
  RenewingCaseLawSourceIngestionLease as ReconciliationLease,
  SOURCE_LEASE_LOSS_MESSAGE,
  WaitForSourceLeaseTimer,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
  withRenewingCaseLawSourceIngestionLease,
  writeCaseLawSourceLeaseRenewal,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { isIsirProceedingStruckOff } from "@/api/lib/legal-search/cz-isir-proceeding-store";
import { persistedMetadataValueOf } from "@/api/lib/legal-search/ingestion-normalization";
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
  countParserBrakeHeldByReason,
  countTrackedReconciliationItems,
  deferParkedSliceRetries,
  hasLegacyAnnualItems,
  hasUntrackedListedItem,
  isActiveReconciliationPartRetry,
  isolatedReconciliationPart,
  OWED_BATCH_LIMITS,
  type OwedBatchLimits,
  owedReconciliationBatches,
  parkReconciliationItem,
  type ParkReconciliationItemResult,
  type ParserBrakeState,
  pruneUnlistedReconciliationItems,
  RECONCILIATION_PART_RETRY,
  recordOwedReconciliationItems,
  refreshTrackedReconciliationItems,
  resolveReconciliationItem,
  resolveReconciliationItems,
  retireReconciliationItem,
  retiresReportedRecord,
  selectDueReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { WorkRefusal } from "@/api/lib/load/work-refusal";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { pgErrorFields } from "@/api/lib/pg-error";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";

import { replayInputOpen } from "./replay-input";

const PUBLISHER_REFUSAL_REASON = "publisher-refusal";
/** Initial listing items checked for a shared internal failure. */
const REPEATED_INTERNAL_FAILURE_SAMPLE_SIZE = 25;
/**
 * Owed and parked items one due-retry turn fetches unless the unit says
 * otherwise. A slice the source barely stored can owe hundreds; the cap keeps
 * one turn finite, and the rest stay due for the next.
 */
const DEFAULT_SLICE_INGEST_BUDGET = 50;
/**
 * The most a unit may be asked to ingest. One turn holds the source lease for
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
 * slow. A bounded turn yields between pages without replaying them.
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
/** Work budget for admission, planning, listing and application together. */
export const RECONCILIATION_INGEST_BUDGET_MS = 30 * 60_000;
/**
 * Headroom on top of the phases above: the request already in flight when the
 * ingest budget runs out, plus the ledger writes that close the unit.
 * Comfortably above `ITEM_FETCH_TIMEOUT_MS`, which is the longest of them.
 */
export const RECONCILIATION_UNIT_SETTLE_MS = 15 * 60_000;
const applyProgressWindowMs = (fetchDelayMs: number): number =>
  ITEM_FETCH_TIMEOUT_MS + fetchDelayMs + SOURCE_LEASE_RENEWAL_TIMEOUT_MS;
const LISTING_PROGRESS_WINDOW_MS =
  LIST_TIMEOUT_MS + LIST_DELAY_MS + SOURCE_LEASE_RENEWAL_TIMEOUT_MS;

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
  /** Listed identities whose adapter built a decision or supplement. */
  built: number;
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
  built: 0,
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
  | { type: "yielded"; summary: ReconciliationUnitSummary }
  | { type: "idle" }
  | { type: "crawl-held" }
  | { type: "leased" }
  | {
      type: "aborted";
      cause?:
        | ReconciliationTurnStop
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
      /**
       * Set on a turn stopped by its deadline or a wedge that left no slice
       * failure to rest on: the runner backs off the whole source instead.
       */
      retrySource?: boolean;
    }
  /**
   * The source states something no unit can act on: a sweep floor that is no
   * slice of this source, or a row without the controls its adapter declares. Nothing was walked, and nothing will be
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

/**
 * What reconciliation's load governor (`createReconciliationLoadGovernor`)
 * decides from: the database's load verdict read on the ingestion role, the
 * scheduler backfills' floors, and the clock.
 */
export const reconciliationLoadGovernorInputs = (db: IngestionScopedDb) => {
  const config = schedulerBackfillConfig();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: db },
    tableName: "case_law_reconciliation_items",
    config,
    clock,
    warn: logger.warn,
  });
  return { readVerdict: async () => await readVerdict(), config, clock };
};

export type ReconciliationWorkUnitOptions = {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  reconciliation: SourceReconciliation;
  /**
   * The adapter's replay of a stored payload. A listed supplement is placed
   * by writing its judgment again from the judgment's stored payload, so a
   * source whose listing yields supplements needs it.
   */
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  now: () => Date;
  /** The time since this source's previous turn began, for the turn log. */
  sinceLastTurnMs?: number | undefined;
  /** Gap between two document fetches; the loop's politeness contract. */
  fetchDelayMs: number;
  /**
   * Owed and parked items one due-retry turn may fetch, at most
   * `MAX_SLICE_INGEST_BUDGET`; `DEFAULT_SLICE_INGEST_BUDGET` when absent.
   * Deployment configuration like the fetch delay. A walk fetches nothing.
   */
  sliceIngestBudget?: number | undefined;
  sleep: (ms: number) => Promise<void>;
  /** Read and updated in place; see `SliceRetrySchedule`. */
  sliceRetries: SliceRetrySchedule;
  /** Stored-raw reader; injectable for bounded repair work. */
  readStoredRaw?: StoredRawResultReader | undefined;
  signal?: AbortSignal | undefined;
  waitForLeaseTimer?: WaitForSourceLeaseTimer | undefined;
  waitForTurnTimer?: WaitForSourceLeaseTimer | undefined;
  /** Existing wall-clock budget for the runner's database lane and transaction. */
  databaseWindowMs?: number | undefined;
  /**
   * The shared load governor's word before each owed-item batch, retried item
   * and rechecked row: run after its gap, or hold, which ends the turn's
   * work. Absent, every one runs at once.
   */
  admitOwedBatch?: AdmitOwedBatch | undefined;
  /**
   * The shared load governor's word on a turn. Absent, every turn is
   * admitted.
   */
  listingAdmission?: ListingAdmission | undefined;
  /** Bounds of one owed-item batch; `OWED_BATCH_LIMITS` when absent. */
  owedBatchLimits?: OwedBatchLimits | undefined;
  /** Governor wait belongs inside the turn's own deadline. */
  admitTurn?:
    | ((input: {
        signal: AbortSignal;
        trackCancelledWork: (completion: Promise<void>) => void;
        run: (
          admitted: Pick<
            ReconciliationWorkUnitOptions,
            "reconciliation" | "signal" | "sleep" | "sliceIngestBudget"
          >,
        ) => Promise<ReconciliationUnitOutcome>;
      }) => Promise<ReconciliationUnitOutcome>)
    | undefined;
  onAbandonedTurn?: ((completion: Promise<void>) => void) | undefined;
  /**
   * Observes each planned turn: the owed work due, the one chosen, and the
   * listing work held back behind another candidate's staged walk.
   */
  onPlan?:
    | ((plan: {
        candidate: string | undefined;
        due: readonly string[];
        blocked: readonly string[];
      }) => void)
    | undefined;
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
  size = HELD_LOOKUP_CHUNK,
): Promise<void> => {
  for (const itemBatch of chunkItems(values, size)) {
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
    // A withdrawn row is rebuilt only by the owner of its withdrawal
    // (`OwnWithdrawalEnd`); a recheck would only store a document no one
    // is served.
    replayInputOpen(),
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
      recheckToken: timestampCasToken(
        caseLawDecisions.textlessDetailRecheckedAt,
      ),
      updateToken: timestampCasToken(caseLawDecisions.updatedAt),
      ...decisionTextAvailabilitySelection(caseLawDecisions),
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

/**
 * The one write of the recheck time. It keeps `updatedAt`, which says when the
 * decision itself changed, and returns the time it wrote as an exact token.
 */
const writeTextlessRecheckTimes = async (
  tx: Pick<Transaction, "update">,
  { recheckedAt, where }: { recheckedAt: Date | SQL; where: SQL | undefined },
) =>
  // audit: skip - durable per-row scheduler backoff bookkeeping
  await tx
    .update(caseLawDecisions)
    .set({
      textlessDetailRecheckedAt: recheckedAt,
      updatedAt: sql`${caseLawDecisions.updatedAt}`,
    })
    .where(where)
    .returning({
      id: caseLawDecisions.id,
      recheckToken: timestampCasToken(
        caseLawDecisions.textlessDetailRecheckedAt,
      ),
    });

/** A decision with its recheck time, exact to the column's precision. */
type TextlessRecheckTime = {
  id: SafeId<"caseLawDecision">;
  recheckToken: TimestampCasToken | null;
};

/**
 * Give claimed rows their previous recheck time back, so the ones a governor
 * hold left untried are due again at once. A row that no longer carries its
 * claim is left alone.
 */
const releaseTextlessHeldRechecks = async ({
  claims,
  rows,
  scopedDb,
}: {
  /** The claim each row carries, by decision. */
  claims: ReadonlyMap<SafeId<"caseLawDecision">, TimestampCasToken | null>;
  /** The rows to release, with the time each had before its claim. */
  rows: readonly TextlessRecheckTime[];
  scopedDb: ScopedDb;
}) => {
  if (rows.length === 0) {
    return;
  }
  const previous = sql.join(
    rows.map(
      ({ id, recheckToken }) =>
        sql`WHEN ${id}::uuid THEN ${recheckToken}::timestamptz`,
    ),
    sql` `,
  );
  await scopedDb(
    async (tx) =>
      await writeTextlessRecheckTimes(tx, {
        recheckedAt: sql`CASE ${caseLawDecisions.id} ${previous} END`,
        where: anyOf(
          rows.map(({ id }) =>
            and(
              eq(caseLawDecisions.id, id),
              timestampMatchesCasToken(
                caseLawDecisions.textlessDetailRecheckedAt,
                claims.get(id) ?? panic("Only a claimed row is released"),
              ),
            ),
          ),
        ),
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
    return new Map<SafeId<"caseLawDecision">, TimestampCasToken | null>();
  }
  const before = textlessHeldRecheckCutoff(now, recheck);
  const claimed = await scopedDb(
    async (tx) =>
      await writeTextlessRecheckTimes(tx, {
        recheckedAt: now,
        where: and(
          sql`${caseLawDecisions.id} = ANY(ARRAY[${sql.join(
            decisionIds.map((id) => sql`${id}`),
            sql`, `,
          )}]::uuid[])`,
          textlessHeldDueWhere({ sourceId, before, recheck }),
        ),
      }),
  );
  return new Map(claimed.map(({ id, recheckToken }) => [id, recheckToken]));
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
 * it. A merged supplement needs its raw pointer too: placement writes it
 * after the merge, so a failed placement may have only the text. One with an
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
        // Taken out of the corpus by absorption, by a takedown or by a
        // withdrawal: settled, and nothing a listing walk could place again
        // (a withdrawal ends only by its owner's rebuild).
        settled: sql<boolean>`${decisionAbsorptionSql(caseLawDecisions.metadata)} is not null or ${caseLawDecisions.redactedAt} is not null or ${caseLawDecisions.textWithdrawnAt} is not null`,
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
        rawKey: caseLawDecisionSupplements.sourceRawS3Key,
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
  const supplementById = new Map(
    supplements.map((row) => [row.sourceDocumentId, row]),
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
    const supplement = supplementById.get(sourceDocumentId);
    if (supplement?.merged) {
      return row === undefined ? supplement.rawKey !== null : row.settled;
    }
    if (
      row !== undefined &&
      supplement !== undefined &&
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

type TipCheckedAt = {
  slice: string;
  checkedAt: Date;
};

/**
 * When each of the named slices was last walked, counted or failed alike.
 * Bounded by the tip window. A failed tip row keeps its `checkedAt` here on
 * purpose: the tip arm walks a slice once it is stale, so a tip slice whose
 * walk failed rests the tip's own day, on every replica and across restarts,
 * rather than being taken for never walked and offered straight back. An
 * unfinished walk is no failure: its row carries `SLICE_NEVER_READ_AT`.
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
            checkedAt: caseLawCoverageSlices.checkedAt,
            documentRequestDay: caseLawCoverageSlices.documentRequestDay,
            documentRequests: caseLawCoverageSlices.documentRequests,
            rolloverCharge: outstandingRolloverCharge(day),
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
  const left = Math.max(
    0,
    documentRequestsLeft({
      ceiling: wholeSource.dailyDocumentRequests,
      day,
      spentDay: ledger.documentRequestDay,
      spent: ledger.documentRequests,
    }) - ledger.rolloverCharge,
  );
  // A counted, unfailed row's `checkedAt` is its last census, on the engine's
  // clock (a failed one rests on its own arm).
  const listedToday = utcDayOf(ledger.checkedAt) === day;
  if (ledger.walkError !== null) {
    return {
      slice,
      reported: 0,
      collected: 0,
      ...tracked,
      failed: true,
      documentRequestsLeft: left,
      listedToday,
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
    listedToday,
  };
};

/** A committed crawl on this source saw the failed slice's entire listing. */
const readWholeSourceCrawlProof = async (
  tx: Pick<Transaction, "select">,
  {
    sourceId,
    slice,
    day,
  }: { sourceId: SafeId<"caseLawSource">; slice: string; day: string },
) =>
  await tx
    .select({
      observedAt: caseLawSources.lastCompleteListingAt,
      requestDay: caseLawCoverageSlices.documentRequestDay,
      requests: caseLawCoverageSlices.documentRequests,
      rolloverCharge: outstandingRolloverCharge(day),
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
    }) > proof.rolloverCharge &&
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
    const proofs = await readWholeSourceCrawlProof(tx, {
      sourceId,
      slice: wholeSource.slice,
      day: utcDayOf(at),
    });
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

const ACCOUNTED_ITEM_ALIAS = "accounted";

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
  const accounted = alias(caseLawReconciliationItems, ACCOUNTED_ITEM_ALIAS);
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
            // Exclude settled rows before the bounded candidate window. An
            // idle source need not claim the lease to move settled rows out of
            // it. Owed items wait on their first attempt, not on a listing.
            sql`(${caseLawCoverageSlices.reported} - ${caseLawCoverageSlices.collected}) > (
              SELECT count(*) FROM ${caseLawReconciliationItems} AS ${sql.identifier(ACCOUNTED_ITEM_ALIAS)}
              WHERE ${accounted.sourceId} = ${caseLawCoverageSlices.sourceId}
                AND ${accounted.slice} = ${caseLawCoverageSlices.slice}
                AND (${or(
                  retiresReportedRecord(accounted),
                  eq(accounted.status, RECONCILIATION_ITEM_STATUS.OWED),
                )})
            )`,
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

type SelectLedgerBoundsOptions = {
  sourceId: SafeId<"caseLawSource">;
  /** The source's effective first slice; see the backlog reads above. */
  fromSlice: string;
  tipStart: string;
};

type LedgerBounds = {
  /** The oldest slice with a row, at or above the floor. */
  oldest: string | null;
  /** The newest one below the tip window. */
  newestBelowTips: string | null;
  /** How many slices below the tip window have a row. */
  belowTips: number;
};

/**
 * Where this source's ledger rows lie. The slices between the newest and the
 * tip window passed through the window while no turn ran; the plan records
 * them owed. What lies between the oldest and the newest is the sweep's to
 * check: see `selectSweepSlice`.
 */
const selectLedgerBounds = async (
  scopedDb: ScopedDb,
  { fromSlice, sourceId, tipStart }: SelectLedgerBoundsOptions,
): Promise<LedgerBounds> => {
  const belowTips = sql`${caseLawCoverageSlices.slice} < ${tipStart}`;
  const row = (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            oldest: min(caseLawCoverageSlices.slice),
            newestBelowTips: sql<
              string | null
            >`max(${caseLawCoverageSlices.slice}) filter (where ${belowTips})`,
            belowTips: sql<number>`(count(*) filter (where ${belowTips}))::int`,
          })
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
  return {
    oldest: row?.oldest ?? null,
    newestBelowTips: row?.newestBelowTips ?? null,
    belowTips: row?.belowTips ?? 0,
  };
};

type SelectSweepSliceOptions = {
  bounds: LedgerBounds;
  reconciliation: SourceReconciliation;
  sourceId: SafeId<"caseLawSource">;
  tipStart: string;
};

/**
 * The sweep's frontier: the newest slice below the tip window that was never
 * surveyed.
 *
 * The sweep fills downward, so that is the slice below the oldest row as long
 * as every slice above it has one. A crawl records a slice it could not read
 * wherever it lies, which can be far below everything the sweep has reached;
 * the slices above such a row are still to be surveyed. The rows are read
 * only when their number is not that of the walk.
 */
const selectSweepSlice = async (
  scopedDb: ScopedDb,
  { bounds, reconciliation, sourceId, tipStart }: SelectSweepSliceOptions,
): Promise<string | null> => {
  const { belowTips, newestBelowTips, oldest } = bounds;
  if (oldest === null || newestBelowTips === null) {
    return reconciliation.previousSlice(tipStart);
  }
  // One slice lists the whole source, so nothing is missing beside it.
  if (reconciliation.wholeSource !== undefined) {
    return reconciliation.previousSlice(oldest);
  }
  const reached: string[] = [];
  for (
    let slice: string | null = newestBelowTips;
    slice !== null && slice >= oldest;
    slice = reconciliation.previousSlice(slice)
  ) {
    reached.push(slice);
  }
  if (reached.length !== belowTips) {
    const rows = await scopedDb(
      async (tx) =>
        await tx
          .select({ slice: caseLawCoverageSlices.slice })
          .from(caseLawCoverageSlices)
          .where(
            and(
              eq(caseLawCoverageSlices.sourceId, sourceId),
              gte(caseLawCoverageSlices.slice, oldest),
              lte(caseLawCoverageSlices.slice, newestBelowTips),
            ),
          ),
    );
    const recorded = new Set(rows.map(({ slice }) => slice));
    const missing = reached.find((slice) => !recorded.has(slice));
    if (missing !== undefined) {
      return missing;
    }
  }
  return reconciliation.previousSlice(oldest);
};

/** Owed slices recorded per transaction. */
const OWED_SLICES_PER_WRITE = 400;

/**
 * The source's configuration as of this unit.
 *
 * Read per unit rather than handed in once: the floor it carries is operator
 * input, and a daemon that read it at startup would hold a narrowed sweep
 * open, or a widened one shut, until the process was replaced.
 */
const selectSourceReconciliationState = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
) =>
  (
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            adapterKey: caseLawSources.adapterKey,
            config: caseLawSources.config,
            reconciliationAttempts: caseLawSources.reconciliationAttempts,
            descriptor: caseLawSources.descriptor,
            crawlHeld: sql<boolean>`coalesce(
              ${caseLawSources.ingestionLeaseToken} IS NOT NULL
              AND ${caseLawSources.ingestionLeaseExpiresAt} > now()
              AND ${caseLawSources.ingestionLeasePurpose} = 'ingestion'
              AND ${caseLawSources.ingestionLeaseReconciliation} IS NOT TRUE,
              false
            )`,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId))
          .limit(1),
    )
  ).at(0);

/**
 * Whether the turn's source row lacks the controls the adapter declares. The
 * lease binds the proceeding check from the row's own adapter key, so an
 * absent row or one of another key carries none of them.
 */
const reconciliationControlsRefused = ({
  adapterKey,
  sourceId,
  state,
}: {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  state: Awaited<ReturnType<typeof selectSourceReconciliationState>>;
}): boolean => {
  const row = state?.adapterKey === adapterKey ? state : undefined;
  const refusal = sourceControlRefusal({
    adapterKey,
    descriptor: row?.descriptor ?? null,
    config: row?.config ?? null,
    checkPublisherProceedings: "bound-by-entry",
  });
  if (refusal !== null) {
    logger.error("case_law.reconciliation.source_controls_refused", {
      adapterKey,
      sourceId,
      refusal,
    });
  }
  return refusal !== null;
};

/** Whether any parked item for this source has come due. */
const hasDueParkedItems = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  now: Date,
  options: Pick<
    Parameters<typeof selectDueReconciliationItems>[1],
    "exceptSlice" | "heldSlices" | "publicationOnly"
  >,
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
  if (processed.isErr()) {
    return processed;
  }
  const outcome = processed.value;
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      return rest.length === 0 ? processed : await writeInOrder(rest, write);
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return processed;
    default:
      outcome satisfies never;
      return panic("Unhandled decision write status");
  }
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
  turn: ReconciliationTurn;
  observeFailureInSample?: ((error: unknown) => void) | undefined;
  docxBrakeTickBudget: DocxBrakeTickBudget;
};

const beforeReconciliationMark = async (
  lease: ReconciliationLease,
  turn: ReconciliationTurn,
  phase: "marking" | "decision-write" | "reservation" = "marking",
): Promise<void> => {
  turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
  await lease.beforeDatabaseMark();
  turn.enter(phase, turn.databaseWindowMs);
};

type WriteListedDecisionOptions = Pick<
  IngestItemOptions,
  "lease" | "sourceId" | "now" | "resolveSourceContract" | "signal" | "turn"
> & { input: IngestionResult };

const writeListedDecision = async ({
  input,
  lease,
  sourceId,
  now,
  resolveSourceContract,
  signal,
  turn,
}: WriteListedDecisionOptions): Promise<Processed> => {
  await beforeReconciliationMark(lease, turn, "decision-write");
  const observationOrder = await allocateSourceObservationOrder({
    leaseToken: lease.leaseToken,
    scopedDb: lease.fencedDb,
    sourceId,
  });
  turn.enter("decision-write", turn.databaseWindowMs);
  return await processDecision(
    {
      input,
      sourceId,
      scopedDb: lease.fencedDb,
      observedAt: now,
      observationOrder,
      signal,
    },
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

/**
 * A repeat of the same item across units can fail alone. Consecutive
 * documents refused within one unit always hold the source, even if the
 * last document also ended a previous unit.
 */
const holdsOnRefusal = (
  {
    item,
    lease,
    reconciliation,
  }: Pick<IngestItemOptions, "item" | "lease" | "reconciliation">,
  error: unknown,
) =>
  ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
  ((error instanceof AdapterFetchError && error.httpStatus === 429) ||
    (error instanceof PublisherPageError &&
      error.reason === CONSECUTIVE_DOCUMENT_REFUSALS) ||
    reconciliation.publisherRefusalHoldMs !== undefined ||
    !isRepeatedItemRefusal(lease, item.identityKey));

const reconciliationObservationOrder =
  ({
    lease,
    sourceId,
    turn,
  }: Pick<IngestItemOptions, "lease" | "sourceId" | "turn">) =>
  async (): Promise<bigint> => {
    await beforeReconciliationMark(lease, turn, "decision-write");
    return await allocateSourceObservationOrder({
      leaseToken: lease.leaseToken,
      scopedDb: lease.fencedDb,
      sourceId,
    });
  };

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
    turn,
  }: IngestItemOptions,
  tag: string,
  partRetry?: {
    retryKind: "pending-part" | "unsettled-part";
    isolatedPart?: CanaryPublisherPart | null | undefined;
    unsettledPart?: CanaryPublisherPart | undefined;
    waitingOnPartHold?: string | undefined;
  },
  parserBrake?: ParserBrakeState | null,
): Promise<void> => {
  if (failureDisposition === "hold") {
    summary.failed += 1;
    return;
  }
  await beforeReconciliationMark(lease, turn);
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
    parserBrake,
    now,
    listingObservedAt,
  });
  countParkedItem(summary, parked);
};

const persistReconciliationPartHold = async (
  { item, lease, reconciliation, sourceId, turn }: IngestItemOptions,
  pending: PendingReconciliationPart,
): Promise<string | null | undefined> => {
  if (item.identity.type !== "document") {
    return undefined;
  }
  const config = (
    await selectSourceReconciliationState(lease.fencedDb, sourceId)
  )?.config;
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
  await beforeReconciliationMark(lease, turn);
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

const failListedItem = async (
  options: IngestItemOptions,
  error: unknown,
  refused?: true,
  parserBrake?: ParserBrakeState,
) => {
  const { signal, summary, adapterKey, slice, item, failureDisposition } =
    options;
  if (signal.aborted || holdsOnRefusal(options, error)) {
    throw error;
  }
  // Real DOCX worker busy / tick budget reached is transient capacity, not a
  // fault of the decision: ensure an untracked item is recorded as owed
  // (insert-only, zero attempts spent; existing rows stay untouched), mark the
  // tick busy so no further publisher downloads run, and defer.
  // An "aborted" refusal from ITEM_FETCH_TIMEOUT_MS (shutdown signal not
  // aborted) falls through to normal parking with attempts + 1 and backoff.
  if (
    WorkRefusal.is(error) &&
    error.pool === "docx-light" &&
    error.reason === "busy"
  ) {
    options.docxBrakeTickBudget.busy = true;
    if (failureDisposition !== "hold") {
      await beforeReconciliationMark(options.lease, options.turn);
      await options.lease.fencedDb(
        async (tx) =>
          await recordOwedReconciliationItems(tx, {
            sourceId: options.sourceId,
            slice,
            items: [{ identityKey: item.identityKey, payload: item.payload }],
            now: options.now,
            listingObservedAt: options.listingObservedAt ?? options.now,
            revisionOf: options.reconciliation.revisionOf,
            revisionCompatibility: options.reconciliation.revisionCompatibility,
          }),
      );
    }
    summary.deferred += 1;
    return;
  }
  summary.failed += 1;
  reportItemFailure({
    adapterKey,
    slice,
    identityKey: item.identityKey,
    error,
  });
  options.observeFailureInSample?.(error);
  if (failureDisposition !== "hold") {
    await parkListedItem(
      options,
      refused ? PUBLISHER_REFUSAL_REASON : errorTag(error),
      undefined,
      parserBrake,
    );
  }
};

const settleOutOfScopeListing = async (
  options: Pick<
    IngestItemOptions,
    "item" | "lease" | "reconciliation" | "scopedDb" | "sourceId" | "turn"
  >,
): Promise<boolean> => {
  const { item, lease, reconciliation, scopedDb, sourceId, turn } = options;
  const inScope = reconciliation.listingInScope?.(
    item.payload,
    lease.source.config ?? {},
  );
  if (inScope === undefined) {
    return false;
  }
  if (inScope.isErr()) {
    return await Promise.reject(inScope.error);
  }
  if (inScope.value) {
    const proceeding = reconciliation.proceedingOfListing?.(item.payload);
    if (
      lease.source.adapterKey !== ADAPTER_KEYS.CZ_ISIR ||
      proceeding === undefined ||
      proceeding === null ||
      !(await isIsirProceedingStruckOff({ scopedDb, sourceId, proceeding }))
    ) {
      return false;
    }
  }
  // A retained listing can fall outside the configured scope or be withdrawn
  // after it was parked. Clear the row before any publisher request.
  await beforeReconciliationMark(lease, turn);
  await resolveReconciliationItem(lease.fencedDb, resolutionOf(options));
  return true;
};

/**
 * Retire a listed record its own build showed the source rule keeps out of
 * the corpus, with its reason and listing: later walks leave it out of the
 * slice's reported count, and resetting terminal rows replays it under a
 * later rule.
 */
const retireExcludedListing = async ({
  item,
  lease,
  listingObservedAt,
  now,
  exclusion,
  reconciliation,
  slice,
  sourceId,
  summary,
  turn,
}: IngestItemOptions & { exclusion: ListingExclusion }): Promise<void> => {
  await beforeReconciliationMark(lease, turn);
  const retired = await retireReconciliationItem(lease.fencedDb, {
    revisionOf: reconciliation.revisionOf,
    revisionCompatibility: reconciliation.revisionCompatibility,
    sourceId,
    leaseToken: lease.leaseToken,
    slice,
    identityKey: item.identityKey,
    payload: item.payload,
    errorTag: listingExclusionErrorTag(exclusion),
    now,
    listingObservedAt,
  });
  if (retired.outcome === "recorded") {
    summary.terminal += 1;
  } else {
    summary.deferred += 1;
  }
};

const decisionParkReason = (
  outcome: Awaited<ReturnType<typeof processDecision>> extends infer R
    ? R extends { status: "ok"; value: infer V }
      ? V
      : never
    : never,
): string | null => {
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      return null;
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return `retryable:${outcome.reason}`;
    default:
      outcome satisfies never;
      return panic("Unhandled decision write status");
  }
};

const supplementParkReason = (
  outcome: ProcessSupplementResult,
): string | null => {
  switch (outcome.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      return null;
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return `retryable:${outcome.reason}`;
    case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT:
      return outcome.retired === true
        ? "identity-conflict:retired"
        : `identity-conflict:${outcome.sourceDocumentId}`;
    default:
      outcome satisfies never;
      return panic("Unhandled supplement placement status");
  }
};

const placeBuiltSupplement = async (
  options: IngestItemOptions,
  supplement: Extract<
    Awaited<ReturnType<SourceReconciliation["buildDecision"]>>,
    { type: "built-supplement" }
  >["supplement"],
  park: (reason: string) => Promise<void>,
): Promise<void> => {
  const {
    item,
    lease,
    now,
    reconciliation,
    reparseStoredRaw,
    scopedDb,
    resolveSourceContract,
    sourceId,
    summary,
    turn,
  } = options;
  summary.built += 1;
  if (reparseStoredRaw === undefined) {
    panic(
      `Adapter ${options.adapterKey} lists supplements but cannot rebuild the judgments they join`,
    );
  }
  turn.enter("decision-write", turn.databaseWindowMs);
  const placed = await processSupplement(
    {
      supplement,
      sourceId,
      scopedDb: lease.fencedDb,
      observedAt: now,
      nextObservationOrder: reconciliationObservationOrder({
        lease,
        sourceId,
        turn,
      }),
      reparseStoredRaw,
    },
    resolveSourceContract,
  );
  if (placed.isErr()) {
    await failListedItem(options, placed.error);
    return;
  }
  const parkReason = supplementParkReason(placed.value);
  if (parkReason !== null) {
    await park(parkReason);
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
  await beforeReconciliationMark(lease, turn);
  await resolveReconciliationItem(
    lease.fencedDb,
    resolutionOf({ sourceId, lease, item }),
  );
};

/** Build and store one listed item, parking publisher and pipeline failures. */
const ingestListedItem = async (options: IngestItemOptions): Promise<void> => {
  const {
    item,
    lease,
    now,
    buildDecision,
    reconciliation,
    scopedDb,
    resolveSourceContract,
    slice,
    sourceId,
    summary,
    failureDisposition = "park",
    listingObservedAt,
    signal,
    turn,
  } = options;
  const observation: { refused?: true } = {};
  const brakeScope: ReconciliationDocxBrakeScope = {
    db: lease.fencedDb,
    sourceId,
    leaseToken: lease.leaseToken,
    identityKey: item.identityKey,
    now: () => now,
    tickBudget: options.docxBrakeTickBudget,
  };
  const park = async (tag: string) => await parkListedItem(options, tag);

  try {
    turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
    await lease.beforePublisherRequest();
    signal.throwIfAborted();
    turn.enter("building", ITEM_FETCH_TIMEOUT_MS);
    const build = async () =>
      await withReconciliationDocxBrakeScope(
        brakeScope,
        async () =>
          await buildDecision(
            item.payload,
            AbortSignal.any([
              signal,
              AbortSignal.timeout(ITEM_FETCH_TIMEOUT_MS),
            ]),
            observation,
          ),
      );
    const built =
      reconciliation.deferredParts === true
        ? await withPublisherPartSource(lease.fencedDb, sourceId, build)
        : await build();
    signal.throwIfAborted();
    turn.enter("applying", turn.databaseWindowMs);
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
    // A refused document is why the item waits; a pending part says its own.
    const parkUnread = async (tag: string) =>
      await park(
        observation.refused && pending === undefined
          ? PUBLISHER_REFUSAL_REASON
          : tag,
      );
    if (built.type === "detail-unavailable" && pending !== undefined) {
      await parkPart();
      return;
    }
    switch (built.type) {
      case "excluded":
        await retireExcludedListing({ ...options, exclusion: built });
        return;
      case "unkeyable": {
        const quarantineTag = unkeyableErrorTag(built.evidence);
        if (failureDisposition === "hold") {
          await park(quarantineTag);
          return;
        }
        // The identity rule keyed this item and the build cannot: the two
        // disagree, and no retry resolves that, so it is retired straight
        // away rather than spending the whole schedule proving it.
        await beforeReconciliationMark(lease, turn);
        const retired = await retireReconciliationItem(lease.fencedDb, {
          revisionOf: reconciliation.revisionOf,
          revisionCompatibility: reconciliation.revisionCompatibility,
          sourceId,
          leaseToken: lease.leaseToken,
          slice,
          identityKey: item.identityKey,
          payload: item.payload,
          errorTag: quarantineTag,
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
        // A listing-only row would make the next walk count it as held.
        await parkUnread("detail-unavailable");
        return;
      }
      case "built": {
        summary.built += 1;
        const { adapterKey } = lease.source;
        const listed = { adapterKey, item, sourceId, reconciliation };
        const revised =
          failureDisposition === "park" &&
          (built.textAfterUnreadFile === true ||
            builtWithoutListedDocument(built.decision))
            ? await selectRevisedRow(scopedDb, listed)
            : undefined;
        if (
          revised !== undefined &&
          keepsStoredRow({ built, reconciliation, revised })
        ) {
          await park("listing-revision-unread");
          return;
        }
        const write = async (input: IngestionResult) =>
          await writeListedDecision({
            input,
            lease,
            sourceId,
            now,
            resolveSourceContract,
            signal,
            turn,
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
        const decisionPark = decisionParkReason(processed.value);
        if (decisionPark !== null) {
          await (built.decision.isListingOnly ? parkUnread : park)(
            decisionPark,
          );
          return;
        }
        // The write left the listed revision unapplied, or the row took the
        // text beside a file still unread: the item keeps its retry history.
        if (
          failureDisposition === "park" &&
          (built.decision.isListingOnly === true || revised !== undefined) &&
          (await selectRevisedRow(scopedDb, listed)) !== undefined
        ) {
          // A revised row was read: what is owed is one of its documents.
          await (revised === undefined
            ? parkUnread("listing-revision-not-applied")
            : park("listing-revision-unread"));
          return;
        }
        summary.written += 1;
        if (built.pendingPart !== undefined) {
          await parkPart();
          return;
        }
        await beforeReconciliationMark(lease, turn);
        await resolveReconciliationItem(
          lease.fencedDb,
          resolutionOf({ sourceId, lease, item }),
        );
        return;
      }
      case "built-supplement": {
        await placeBuiltSupplement(options, built.supplement, park);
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
    await failListedItem(
      options,
      error,
      observation.refused,
      brakeScope.lastBrakeFailure,
    );
  }
};

/** What reserving one item's document requests came to. */
type ItemRequestReservation =
  /** No whole-source allowance applies, or the item makes no request. */
  | { type: "free" }
  | {
      type: "reserved";
      day: string;
      rollover?:
        | {
            id: SafeId<"caseLawWholeSourceRolloverCharge">;
            day: string;
          }
        | undefined;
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
  turn: ReconciliationTurn;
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
  turn,
}: ReserveItemDocumentRequestsOptions): Promise<ItemRequestReservation> => {
  if (wholeSource === undefined) {
    return { type: "free" };
  }
  const cost = wholeSource.documentRequestsOf(payload);
  if (cost === 0) {
    return { type: "free" };
  }
  await beforeReconciliationMark(lease, turn, "reservation");
  const atMs = now().getTime();
  const day = utcDayOf(new Date(atMs));
  const latestDay = utcDayOf(
    new Date(atMs + ITEM_FETCH_TIMEOUT_MS + SOURCE_LEASE_RENEWAL_TIMEOUT_MS),
  );
  const rollover =
    latestDay === day
      ? undefined
      : {
          id: createSafeId<"caseLawWholeSourceRolloverCharge">(),
          day: latestDay,
        };
  const request = {
    ceiling: wholeSource.dailyDocumentRequests,
    day,
    slice,
    sourceId,
  };
  if (
    await reserveWholeSourceDocumentRequests(lease.fencedDb, {
      ...request,
      cost,
      rollover,
    })
  ) {
    return { type: "reserved", day, rollover };
  }
  await beforeReconciliationMark(lease, turn, "reservation");
  await closeWholeSourceRequestDay(lease.fencedDb, request);
  return { type: "spent" };
};

const WHOLE_SOURCE_ROLLOVER_RELEASE_FAILURE_SINK = failureSink({
  event: "case_law.reconciliation.request_rollover_release_failed",
  expected: [],
});

/** An in-flight request already owns its next-day charge before dispatch. */
const ingestWithinRequestDay = async ({
  adapterKey,
  ingest,
  scopedDb,
  signal,
  ...request
}: ReserveItemDocumentRequestsOptions & {
  adapterKey: string;
  ingest: () => Promise<void>;
  scopedDb: ScopedDb;
  signal: AbortSignal;
}): Promise<"spent" | "ingested"> => {
  const { now, turn } = request;
  const reservation = await reserveItemDocumentRequests(request);
  if (reservation.type === "spent") {
    return "spent";
  }
  if (reservation.type === "reserved") {
    // Schema-lane waiting can consume the time spent taking the reservation.
    // If the request window moved beyond the reserved days, yield without I/O.
    const requestEndsOn = utcDayOf(
      new Date(
        now().getTime() +
          ITEM_FETCH_TIMEOUT_MS +
          SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
      ),
    );
    if (
      requestEndsOn !== reservation.day &&
      requestEndsOn !== reservation.rollover?.day
    ) {
      return "spent";
    }
  }
  const ingested = await Result.tryPromise({
    try: ingest,
    catch: (error: unknown) => error,
  });
  if (
    !signal.aborted &&
    reservation.type === "reserved" &&
    reservation.rollover !== undefined &&
    utcDayOf(now()) === reservation.day
  ) {
    const rollover = reservation.rollover;
    turn.enter("marking", turn.databaseWindowMs);
    const released = await Result.tryPromise({
      try: async () => await releaseWholeSourceRollover(scopedDb, rollover),
      catch: (error) => error,
    });
    if (released.isErr()) {
      observeFailure(released.error, {
        sink: WHOLE_SOURCE_ROLLOVER_RELEASE_FAILURE_SINK,
        ctx: { adapterKey, step: `release rollover for ${rollover.day}` },
      });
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
  holdOnRefusal: HoldOnRefusal;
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
  if (
    listed.reconciliation.listingInScope !== undefined &&
    (await settleOutOfScopeListing(listed))
  ) {
    return "ingested";
  }
  const ingestion = ingestWithinRequestDay({
    adapterKey: listed.adapterKey,
    lease: listed.lease,
    now,
    payload: listed.item.payload,
    scopedDb: listed.scopedDb,
    signal: listed.signal,
    slice: listed.slice,
    sourceId: listed.sourceId,
    wholeSource,
    turn: listed.turn,
    ingest: async () => {
      await ingestListedItem({ ...listed, now: now() });
    },
  });
  const result = await ingestion.catch(
    async (error: unknown) =>
      await holdOnRefusal(error, listed.item.identityKey),
  );
  if (result === true) {
    // The hold already stops every request for the publisher's full time.
    // Parking keeps the identity owed on the retry schedule, so a document
    // refused forever cannot stop the rest of its listing.
    await parkListedItem({ ...listed, now: now() }, PUBLISHER_REFUSAL_REASON);
  }
  return result;
};

type WalkSliceOptions = {
  publisherGate: RegisteredPublisherGate;
  publisherScope: ReturnType<typeof censusScope>;
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal;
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
  turn: ReconciliationTurn;
  continuation: SliceWalkCheckpoint;
  admitOwedBatch?: AdmitOwedBatch | undefined;
  /** Whose mark an owed-batch hold leaves on the walk row. */
  listingAdmission?: ListingAdmission | undefined;
  owedBatchLimits?: OwedBatchLimits | undefined;
};

const PUBLICATION_LISTING_CANNOT_FIT = Symbol("publication listing cannot fit");
const PUBLICATION_LISTING_TIMEOUT = Symbol("publication listing timeout");
const RECONCILIATION_WALK_YIELD = new AdapterFetchError({
  adapterKey: "reconciliation",
  cursor: null,
  message: "Reconciliation walk yielded",
});

const declaredListingPageLimit = (
  reconciliation: SourceReconciliation,
  slice: string,
): number | undefined =>
  reconciliation.wholeSource?.slice === slice
    ? reconciliation.wholeSource.listingPageLimit
    : undefined;

const RECONCILIATION_READER_REVISIONS = new Map<string, string>(
  Object.values(ADAPTER_KEYS).map((key) => [
    key,
    `${PARSER_VERSIONS[key]}:${SOURCE_FINGERPRINT_VERSIONS[key]}`,
  ]),
);

export const readerRevisionOf = (adapterKey: string): string =>
  // The prefix names how a staged walk lives: this one records the holds that
  // stopped it and owes its items in batches. A reader that keeps walks
  // another way discards it and lists afresh, as this one does with its walks.
  `owed:${RECONCILIATION_READER_REVISIONS.get(adapterKey) ?? adapterKey}`;

type SliceWalkCheckpoint = {
  checkpoint: SliceListingCheckpoint;
  observe: (at: Date) => void;
  current: () => ReconciliationWalk | undefined;
  observedAt: () => Date | undefined;
};

const createSliceWalkCheckpoint = ({
  adapterKey,
  lease,
  now,
  reason,
  reconciliation,
  scopedDb,
  slice,
  sourceId,
  turn,
  resumed,
}: Pick<
  WalkSliceOptions,
  | "adapterKey"
  | "lease"
  | "now"
  | "reconciliation"
  | "scopedDb"
  | "slice"
  | "sourceId"
  | "turn"
> & {
  reason: ReconciliationWalk["reason"];
  resumed: ReconciliationWalk | undefined;
}): SliceWalkCheckpoint => {
  let walk = resumed;
  let observedAt = walk?.observedAt;
  const pageLimit = declaredListingPageLimit(reconciliation, slice);
  // A listing whose passes are one page each finishes in the turn that read
  // it, so its pages stay in memory unless a longer pass follows.
  const pending: Parameters<SliceListingCheckpoint["savePage"]>[0][] = [];
  const begin = loadOnce(async () => {
    const observed =
      observedAt ?? panic("Cannot stage a page without its observation fence");
    return await beginReconciliationWalk(lease.fencedDb, {
      sourceId,
      slice,
      reason,
      readerRevision: readerRevisionOf(adapterKey),
      observedAt: observed,
      // A listing older than a tip's freshness proves nothing about the slice.
      expiresAt: new Date(observed.getTime() + RECONCILIATION_SLICE_STALE_MS),
    });
  });
  const save: SliceListingCheckpoint["savePage"] = async ({
    pass,
    page,
    response,
  }) => {
    turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
    await lease.beforeDatabaseMark();
    turn.enter("marking", turn.databaseWindowMs);
    const current = walk ?? (await begin());
    if (current === undefined) {
      // The unit checked under this lease that the slot was free or its own.
      return panic("The source's staging slot is held by another walk");
    }
    walk = current;
    return await saveReconciliationWalkPage(lease.fencedDb, {
      adapterKey,
      walk: current,
      pass,
      page,
      pageLimit,
      response,
    });
  };
  const flushPending = async () => {
    for (const input of pending) {
      const saved = await save(input);
      if (saved.isErr()) {
        return saved;
      }
    }
    pending.length = 0;
    return Result.ok(undefined);
  };
  return {
    current: () => walk,
    observedAt: () => observedAt,
    observe: (at) => {
      observedAt ??= at;
    },
    checkpoint: {
      readPage: async (pass, page) => {
        if (walk === undefined) {
          return undefined;
        }
        turn.enter("applying", turn.databaseWindowMs);
        return await readReconciliationWalkPage(scopedDb, {
          walkId: walk.id,
          pass,
          page,
        });
      },
      beforePage: () =>
        now().getTime() + LIST_TIMEOUT_MS > turn.workEndsAtMs
          ? Result.err(RECONCILIATION_WALK_YIELD)
          : Result.ok(undefined),
      savePage: async (input) => {
        if (walk === undefined && input.response.totalPages <= 1) {
          pending.push(input);
          return Result.ok(undefined);
        }
        // Verification can paginate even if the same identities fit on a
        // single page on the first pass. Preserve the original ordering.
        if (pending.length > 0) {
          const flushed = await flushPending();
          if (flushed.isErr()) {
            return Result.err(flushed.error);
          }
        }
        return await save(input);
      },
    },
  };
};

/** Bind publisher page effects to the same lease for crawl and reconciliation. */
export const leasedPublisherProceedingCheck = (
  lease: Pick<
    ReconciliationLease,
    "source" | "leaseToken" | "beforeDatabaseMark"
  >,
  scopedDb: ScopedDb,
) =>
  lease.source.adapterKey === ADAPTER_KEYS.CZ_ISIR
    ? czIsirProceedingRemoval({
        scopedDb,
        sourceId: lease.source.id,
        leaseToken: lease.leaseToken,
        beforeRemoval: lease.beforeDatabaseMark,
      })
    : undefined;

const leasedListingOptions = (
  lease: ReconciliationLease,
  scopedDb: ScopedDb,
) => ({
  config: lease.source.config,
  checkPublisherProceedings: leasedPublisherProceedingCheck(lease, scopedDb),
});

const listSliceForReconciliation = async ({
  adapterKey,
  lease,
  now,
  publisherGate,
  reconciliation,
  scopedDb,
  slice,
  sleep,
  signal,
  publicationTurnStartedAt,
  publicationListingMs,
  turn,
  continuation,
}: Pick<
  WalkSliceOptions,
  | "adapterKey"
  | "lease"
  | "now"
  | "publisherGate"
  | "reconciliation"
  | "scopedDb"
  | "slice"
  | "sleep"
  | "signal"
  | "publicationTurnStartedAt"
  | "publicationListingMs"
  | "turn"
  | "continuation"
>) => {
  const listingEndsAt =
    publicationTurnStartedAt === undefined ||
    publicationListingMs !== PUBLICATION_LISTING_MS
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
  let listingObservedAt = continuation.observedAt();
  let lastPageReadAt: Date | undefined;
  const listingOptions = leasedListingOptions(lease, scopedDb);
  turn.enter("listing", LISTING_PROGRESS_WINDOW_MS);
  const listing = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await listReconciliationSlice({
          adapterKey,
          proof: SLICE_LISTING_PROOF.IDENTITIES,
          publisherGate,
          checkpoint: continuation.checkpoint,
          pageLimit: declaredListingPageLimit(reconciliation, slice),
          useVerifiedPayload:
            reconciliation.storedListingRevisionKey !== undefined,
          listSlicePage: async (options) => {
            turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
            await lease.beforePublisherRequest();
            turn.enter("listing", LIST_TIMEOUT_MS);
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
            continuation.observe(requestAt);
            const page = await reconciliation.listSlicePage({
              ...options,
              ...listingOptions,
            });
            options.signal?.throwIfAborted();
            lastPageReadAt = now();
            turn.progress("page");
            if (
              listingEndsAt !== undefined &&
              lastPageReadAt.getTime() >= listingEndsAt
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
    // Replayed pages contain no new publisher read. A fully staged listing
    // retains its original observation fence when the walk resumes.
    listedAt: lastPageReadAt ?? listingObservedAt,
    proofObservedAt:
      publicationTurnStartedAt === undefined ? undefined : listingObservedAt,
  });
};

const provesPublisherCount = ({
  keyed,
  listed,
  publisherCount,
  repeatedAcrossPages,
}: ListedSlice): boolean => {
  if (repeatedAcrossPages) {
    return publisherCount !== undefined && keyed.size >= publisherCount;
  }
  return publisherCount === undefined || listed >= publisherCount;
};

const settleListedSlice = async ({
  publisherScope,
  adapterKey,
  lease,
  listing,
  listedIdentityKeys,
  now,
  scopedDb,
  slice,
  sourceId,
  summary,
  wholeSource,
  proofObservedAt,
  listingObservedAt,
  listedAt,
  accountedByOwner,
  owedIdentityKeys,
  turn,
  publicationTurnStartedAt,
  walk,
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
  | "turn"
  | "publicationTurnStartedAt"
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
  /** Listed and missing, outside another owner: each must have an item row. */
  owedIdentityKeys: readonly string[];
  walk: ReconciliationWalk | undefined;
}): Promise<{
  type: "worked" | "yielded";
  summary: ReconciliationUnitSummary;
}> => {
  turn.enter("settling", settlementBudgetMs(publicationTurnStartedAt));
  // Only a complete identity listing can prove withdrawal. A stand-in or
  // short enumeration can reach settlement, but leaves ownership intact.
  // Publisher counts may include repeats, so compare them with the raw list. A
  // repeat on a later page may be one of those too, or stand in the raw count
  // for an entry the pages skipped. Nothing tells the two apart, so only the
  // distinct identities prove such a list.
  // When absence is proved, prune in bounded batches before storing coverage.
  let pruned = 0;
  const canProveAbsence =
    listing.standIn !== true &&
    listing.unidentifiable === 0 &&
    provesPublisherCount(listing);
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
    turn.progress();
    if (prune.outcome === "superseded") {
      return { type: "worked", summary };
    }
    batchRemoved = prune.removed;
    pruned += batchRemoved;
  }
  summary.pruned = pruned;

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
    turn.progress();
  }
  await lease.beforeDatabaseMark();
  // One small transaction under the lease: settle only once every listed
  // item outside the held set and other owners has a row of its own.
  const settled = await recordCompletenessCensus(
    scopedDb,
    {
      adapterKey,
      sourceId,
      leaseToken: lease.leaseToken,
      slice,
      scope: publisherScope,
      identities: listing.censusIdentities,
      publisherCount: listing.publisherCount,
      observedAt: proofObservedAt ?? walk?.observedAt ?? now(),
    },
    lease.fencedDb,
    {
      admit: async (tx) =>
        !(await hasUntrackedListedItem(tx, {
          sourceId,
          identityKeys: owedIdentityKeys,
        })),
      write: async (tx) => {
        await recordSliceCoverage(async (write) => await write(tx), {
          sourceId,
          proofObservedAt,
          checkedAt: now(),
          coverage: {
            slice,
            reported: summary.keyable,
            collected: summary.heldBefore + accountedByOwner,
          },
        });
        // The census's own stamp rests a whole-source backlog for the rest
        // of the UTC day (`wholeSourceBacklogOf`): nothing else closes it, so
        // a refused settlement leaves it open, and the day's requests stay
        // with the retries of its owed and parked items.
        if (walk !== undefined) {
          await settleReconciliationWalk(tx, walk.id);
        }
      },
    },
  );
  turn.progress();
  // An item row that went away since it was written (fetched and resolved in
  // between) leaves the walk staged: the next turn reads the rows again.
  return { type: settled === "refused" ? "yielded" : "worked", summary };
};

/**
 * Ask the shared load governor before one batch of owed work, and wait its gap
 * between two batches. "ended" means the turn ran out while it waited for the
 * governor's word or during that gap.
 */
const admitOwedWork = async ({
  admitOwedBatch,
  lastBatchMs,
  outOfTurn,
  signal,
  sleep,
}: {
  admitOwedBatch: AdmitOwedBatch | undefined;
  /** How long this turn's previous batch took; null before the first. */
  lastBatchMs: number | null;
  outOfTurn: () => boolean;
  signal: AbortSignal;
  sleep: (ms: number) => Promise<void>;
}): Promise<"run" | "hold" | "ended"> => {
  const admission =
    admitOwedBatch === undefined
      ? ({ type: "run", gapMs: 0 } as const)
      : await admitOwedBatch({ lastBatchMs });
  if (admission.type === "hold") {
    return "hold";
  }
  if (lastBatchMs !== null && admission.gapMs > 0) {
    // Cut short by an abort.
    await abortableSleep(sleep, admission.gapMs, signal);
  }
  return outOfTurn() ? "ended" : "run";
};

/**
 * The governor's word before each item of a retry or recheck turn. A batch
 * here is one item with the publisher pause after it.
 */
const createItemAdmission = ({
  admitOwedBatch,
  fetchDelayMs,
  now,
  outOfTurn,
  signal,
  sleep,
  turn,
}: Pick<ReconciliationWorkUnitOptions, "admitOwedBatch"> & {
  fetchDelayMs: number;
  now: () => Date;
  /** Whether the turn's item budget ran out. */
  outOfTurn: () => boolean;
  signal: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  turn: ReconciliationTurn;
}) => {
  let admittedAtMs: number | null = null;
  return async (): Promise<"run" | "hold" | "ended"> => {
    if (outOfTurn()) {
      return "ended";
    }
    turn.enter("applying", applyProgressWindowMs(fetchDelayMs));
    const admission = await admitOwedWork({
      admitOwedBatch,
      lastBatchMs:
        admittedAtMs === null ? null : now().getTime() - admittedAtMs,
      outOfTurn,
      signal,
      sleep,
    });
    admittedAtMs = now().getTime();
    return admission;
  };
};

/**
 * Write the owed rows of a proven listing, one batch per transaction, with
 * the shared load governor's gap between batches. Stops at the turn's end or
 * a governor hold; the next turn derives what is still missing from the rows
 * and goes on, since a written row is tracked from then on.
 */
const writeOwedItems = async ({
  admitOwedBatch,
  listingAdmission,
  owedBatchLimits,
  lease,
  listingObservedAt,
  now,
  owed,
  reconciliation,
  signal,
  sleep,
  slice,
  sourceId,
  turn,
  walkId,
}: Pick<
  WalkSliceOptions,
  | "admitOwedBatch"
  | "listingAdmission"
  | "owedBatchLimits"
  | "lease"
  | "now"
  | "reconciliation"
  | "signal"
  | "sleep"
  | "slice"
  | "sourceId"
  | "turn"
> & {
  listingObservedAt: Date;
  owed: readonly KeyedListingItem[];
  /** The turn's staged walk, if the listing staged one. */
  walkId: ReconciliationWalk["id"] | undefined;
}): Promise<{ type: "written"; rows: number } | { type: "yielded" }> => {
  const outOfTurn = () =>
    signal.aborted || now().getTime() >= turn.workEndsAtMs;
  let lastBatchMs: number | null = null;
  let rows = 0;
  let held = false;
  for (const batch of owedReconciliationBatches(
    owed,
    owedBatchLimits ?? OWED_BATCH_LIMITS,
  )) {
    if (outOfTurn()) {
      return { type: "yielded" };
    }
    const admission = await admitOwedWork({
      admitOwedBatch,
      lastBatchMs,
      outOfTurn,
      signal,
      sleep,
    });
    if (admission === "hold") {
      held = true;
      break;
    }
    if (admission === "ended") {
      return { type: "yielded" };
    }
    turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
    await lease.beforeDatabaseMark();
    turn.enter("marking", turn.databaseWindowMs);
    const startedAtMs = now().getTime();
    // db-await-in-loop: one fenced transaction per bounded batch
    rows += await lease.fencedDb(
      async (tx) =>
        await recordOwedReconciliationItems(tx, {
          revisionOf: reconciliation.revisionOf,
          revisionCompatibility: reconciliation.revisionCompatibility,
          sourceId,
          slice,
          items: batch,
          now: now(),
          listingObservedAt,
        }),
    );
    lastBatchMs = now().getTime() - startedAtMs;
    turn.progress();
  }
  if (held) {
    // The governor's hold ends the turn; its leased walk records when the
    // hold began, under the lease.
    const heldSince = holdStartOf(listingAdmission, now());
    if (walkId !== undefined && heldSince !== null) {
      await markReconciliationWalkHeld(lease.fencedDb, { walkId, heldSince });
    }
    return { type: "yielded" };
  }
  return { type: "written", rows };
};

const identifyListedItems = (
  keyed: ListedSlice["keyed"],
  slice: string,
): KeyedListingItem[] =>
  Array.from(keyed, ([identityKey, { identity, payload }]) => ({
    identity,
    payload,
    identityKey,
    slice,
  }));

/**
 * Verify the listing, then owe what nothing holds and settle, in the turn
 * that finished reading it. The walk fetches no item.
 */
const walkSlice = async (
  options: WalkSliceOptions,
): Promise<
  Result<
    {
      type: "worked" | "yielded";
      summary: ReconciliationUnitSummary;
    },
    unknown
  >
> => {
  const {
    publisherScope,
    adapterKey,
    lease,
    now,
    reason,
    reconciliation,
    scopedDb,
    slice,
    sourceId,
    publicationTurnStartedAt,
    turn,
    continuation,
  } = options;
  const summary = emptySummary("slice");
  turn.counts(summary);
  summary.reason = reason;
  summary.slice = slice;

  // A listing that throws leaves the slice's previous ledger row standing, and
  // the failure surfaces in the loop's tally.
  const proof = await listSliceForReconciliation(options);
  if (Result.isError(proof)) {
    return proof.error === RECONCILIATION_WALK_YIELD
      ? Result.ok({ type: "yielded", summary })
      : Result.err(proof.error);
  }
  const { listing, listingObservedAt } = proof.value;
  const walk = continuation.current();
  turn.enter("settling", settlementBudgetMs(publicationTurnStartedAt));
  const { keyed } = listing;
  summary.listed = listing.listed;
  summary.unidentifiable = listing.unidentifiable;
  summary.duplicate = listing.duplicate;

  const listedItems = identifyListedItems(keyed, slice);
  await lease.beforeDatabaseMark();
  const refresh = await refreshTrackedReconciliationItems(lease.fencedDb, {
    revisionOf: reconciliation.revisionOf,
    revisionCompatibility: reconciliation.revisionCompatibility,
    sourceId,
    leaseToken: lease.leaseToken,
    items: listedItems,
    now: now(),
    listingObservedAt,
  });
  turn.progress();
  if (refresh.outcome === "superseded") {
    summary.deferred = listedItems.length;
    if (walk !== undefined) {
      await discardReconciliationWalk(lease.fencedDb, {
        walkId: walk.id,
        reason: "observation-superseded",
      });
    }
    return Result.ok({ type: "worked", summary });
  }
  if (refresh.outcome === "revision-conflict") {
    return Result.err(refresh.error);
  }
  // A record its own read showed excluded was retired by that build. It is
  // not a decision the slice reports, and its row is not one that accounts
  // for a reported decision either (`retiresReportedRecord`): never owed,
  // never read again, never counted on either side.
  const items = listedItems.filter(
    ({ identityKey }) => !refresh.retiredExcludedIdentityKeys.has(identityKey),
  );
  summary.keyable = items.length;
  const tracked = refresh.trackedIdentityKeys;
  const held =
    reconciliation.storedListingRevisionKey === undefined
      ? await selectHeldIdentityKeys(
          scopedDb,
          heldListingIdentityOptions({ items, sourceId, reconciliation }),
        )
      : (
          await selectHeldListingItems(scopedDb, {
            adapterKey: lease.source.adapterKey,
            items,
            sourceId,
            reconciliation,
          })
        ).held;
  turn.progress();
  const missing = items.filter(({ identityKey }) => !held.has(identityKey));
  summary.heldBefore = items.length - missing.length;
  const owed = missing.filter(
    ({ identityKey }) => !refresh.accountedByOwnerIdentityKeys.has(identityKey),
  );
  const accountedByOwner = missing.length - owed.length;

  // A tracked revision keeps its backoff; a changed revision was reopened
  // above. Every missing item is now the due-retry path's to fetch. What
  // has no row yet is written as owed; rows an earlier turn of this walk
  // wrote are tracked by now, so a resumed walk writes only the rest.
  const untracked = owed.filter(({ identityKey }) => !tracked.has(identityKey));
  summary.scheduled = owed.length;
  const written = await writeOwedItems({
    ...options,
    listingObservedAt,
    owed: untracked,
    walkId: walk?.id,
  });
  if (written.type === "yielded") {
    return Result.ok({ type: "yielded", summary });
  }
  const wholeSource =
    reconciliation.wholeSource?.slice === slice
      ? reconciliation.wholeSource
      : undefined;

  const settled = await settleListedSlice({
    ...proof.value,
    publisherScope,
    adapterKey,
    lease,
    // Excluded records stay listed: a prune of the unlisted must keep their
    // retired rows.
    listedIdentityKeys: listedItems.map(({ identityKey }) => identityKey),
    now,
    reason,
    scopedDb,
    slice,
    sourceId,
    summary,
    wholeSource,
    accountedByOwner,
    owedIdentityKeys: owed.map(({ identityKey }) => identityKey),
    turn,
    publicationTurnStartedAt,
    walk,
  });
  // A refused settlement after this turn wrote rows is progress: the next
  // turn reads the rows again and writes what went missing. Refused with
  // nothing written, the walk cannot get further by trying again, so it gives
  // the slot back in the transaction that records the slice as failed; the
  // slice stays owed and rests for its retry like any failed walk.
  if (settled.type === "yielded" && written.rows === 0) {
    await lease.beforeDatabaseMark();
    await discardReconciliationWalkWith(
      lease.fencedDb,
      { walkId: walk?.id, reason: "settlement-refused" },
      async (tx) =>
        await recordSliceWalkFailure(async (write) => await write(tx), {
          sourceId,
          slice,
          walkError: "settlement-refused",
          checkedAt: now(),
        }),
    );
    logger.warn("case_law.reconciliation.settlement_refused", {
      adapterKey,
      slice,
      reason,
    });
  }
  return Result.ok(settled);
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
  adapterKey: string;
  items: readonly KeyedListingItem[];
  sourceId: SafeId<"caseLawSource">;
  reconciliation: SourceReconciliation;
};

const heldListingIdentityOptions = ({
  items,
  sourceId,
  reconciliation,
}: Omit<HeldListingItemsOptions, "adapterKey">): HeldIdentityKeysOptions => ({
  sourceId,
  identities: items.map(({ identity }) => identity),
  requireDetail: reconciliation.heldRequiresDetail,
  heldWithoutDetail: reconciliation.heldWithoutDetail,
  rowRules: {
    withoutDocument: reconciliation.heldWithoutDocument,
    recheck: reconciliation.recheckHeld,
  },
});

type RevisedRow = { holdsDocument: boolean };

const selectHeldListingItems = async (
  scopedDb: ScopedDb,
  { adapterKey, items, sourceId, reconciliation }: HeldListingItemsOptions,
) => {
  const held = await selectHeldIdentityKeys(
    scopedDb,
    heldListingIdentityOptions({ items, sourceId, reconciliation }),
  );
  const revised = new Map<string, RevisedRow>();
  const revisionKey = reconciliation.storedListingRevisionKey;
  if (revisionKey === undefined) {
    return { held, revised };
  }
  const storedRevisionOf =
    reconciliation.storedListingRevisionOf ?? reconciliation.revisionOf;
  // Both sides as a write keeps them: a row stored under older rules states
  // the same documents, and reading it again would not rewrite it.
  const persistedFingerprint = (value: unknown) =>
    fingerprintReconciliationPayload(
      persistedMetadataValueOf({
        key: revisionKey,
        value,
        metadataUrlSchema: metadataUrlSchemaForAdapter(adapterKey),
      }),
    );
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
            holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
            withdrawn: sql<boolean>`${caseLawDecisions.textWithdrawnAt} is not null`,
            documentUnread: sql<boolean>`jsonb_extract_path(${caseLawDecisions.metadata}, ${READ_OUTCOME_METADATA_KEY}) is not null`,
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
    for (const { sourceDocumentId, revision, ...row } of stored) {
      const item =
        sourceDocumentId === null
          ? undefined
          : byDocumentId.get(sourceDocumentId);
      if (item === undefined) {
        panic("Held listing revision does not match its document batch");
      }
      const statesPart = reconciliation.storedListingRevisionOf !== undefined;
      // A row stored while a listed document was refused or missing states
      // the whole list, and is owed until that document is read.
      const unread = statesPart && row.documentUnread && !row.withdrawn;
      // Reading an unchanged source rewrites no row, so a row without the
      // field would be owed again on every walk. One that holds its document,
      // or was withdrawn, can wait; any other stays owed, or a later document
      // is missed.
      if (
        statesPart &&
        !unread &&
        revision === null &&
        (row.holdsDocument || row.withdrawn)
      ) {
        continue;
      }
      if (
        unread ||
        persistedFingerprint(revision) !==
          persistedFingerprint(storedRevisionOf(item.payload))
      ) {
        held.delete(item.identityKey);
        revised.set(item.identityKey, { holdsDocument: row.holdsDocument });
      }
    }
  });
  return { held, revised };
};

type ListedRowOptions = Omit<HeldListingItemsOptions, "items"> & {
  item: KeyedListingItem;
};

/** The held row whose stored revision the listing no longer states. */
const selectRevisedRow = async (
  scopedDb: ScopedDb,
  { adapterKey, item, sourceId, reconciliation }: ListedRowOptions,
): Promise<RevisedRow | undefined> =>
  reconciliation.storedListingRevisionKey === undefined
    ? undefined
    : (
        await selectHeldListingItems(scopedDb, {
          adapterKey,
          items: [item],
          sourceId,
          reconciliation,
        })
      ).revised.get(item.identityKey);

/**
 * An observation missing a listed document the publisher refused or did not
 * serve, whatever its other documents gave. A listing-only one leaves the
 * stored revision as it is.
 */
const builtWithoutListedDocument = ({
  isListingOnly,
  metadata,
}: IngestionResult): boolean =>
  isListingOnly !== true && metadata[READ_OUTCOME_METADATA_KEY] !== undefined;

type KeepsStoredRowOptions = {
  built: Extract<ReconciliationBuildOutcome, { type: "built" }>;
  reconciliation: SourceReconciliation;
  revised: RevisedRow;
};

/**
 * Whether a held row stays as it is: it would take the listing's revision and
 * never be asked for the document again. Where a source states its documents,
 * a row that holds one gives it up only for a text no unread file precedes,
 * and a row that holds none takes any text.
 */
const keepsStoredRow = ({
  built: { decision, textAfterUnreadFile },
  reconciliation: { storedListingRevisionOf },
  revised,
}: KeepsStoredRowOptions): boolean => {
  const statesDocuments = storedListingRevisionOf !== undefined;
  return statesDocuments && revised.holdsDocument
    ? textAfterUnreadFile === true
    : builtWithoutListedDocument(decision) &&
        !(statesDocuments && decision.fulltext !== undefined);
};

type RecheckTextlessHeldOptions = Pick<
  ReconciliationWorkUnitOptions,
  "admitOwedBatch"
> & {
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal;
  lease: ReconciliationLease;
  now: () => Date;
  readStoredRaw: StoredRawResultReader | undefined;
  reconciliation: SourceReconciliation;
  reparseStoredRaw: SourceAdapter["reparseStoredRaw"];
  scopedDb: ScopedDb;
  resolveSourceContract: SourceContractResolver;
  sleep: (ms: number) => Promise<void>;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
  turn: ReconciliationTurn;
};

const isDocxBrakeTickExhausted = (budget: DocxBrakeTickBudget): boolean =>
  budget.busy || budget.used >= budget.max;

const heldRowIdentity = ({
  sourceDocumentId,
  caseNumber,
  language,
}: {
  sourceDocumentId: string | null;
  caseNumber: string;
  language: string;
}): ListingIdentity =>
  sourceDocumentId === null
    ? { type: "case-number", caseNumber, language }
    : { type: "document", sourceDocumentId };

/** One row's stored payload, each object compared with its key and named. */
const textlessRecheckPayloads = ({
  adapterKey,
  owner,
  readStoredRaw,
}: {
  adapterKey: string;
  owner: CaseLawPayloadOwner;
  readStoredRaw: StoredRawResultReader | undefined;
}): CheckedPayloadReader<[]> => {
  const payloads = checkedPayloadReader(
    async (key) =>
      await readAdmittedCaseLawPayload(
        owner,
        async ({ readStoredRawFromS3 }) =>
          await (readStoredRaw ?? readStoredRawFromS3)(key),
      ),
  );
  return {
    ...payloads,
    read: async (key) => {
      const read = await payloads.read(key);
      if (read.isErr() && isStoredPayloadMismatch(read.error)) {
        logger.warn(
          "case_law.reconciliation.textless_recheck_payload_mismatched",
          { adapterKey, decisionId: owner.decisionId, key },
        );
      }
      return read;
    },
  };
};

/** What the recheck builds, refused when a part it read does not match. */
const buildTextlessFromStored = async ({
  recheck,
  stored,
  payloads,
  payloadKey,
  signal,
}: {
  recheck: NonNullable<SourceReconciliation["textlessHeldRecheck"]>;
  stored: StoredRawReparseInput;
  payloads: CheckedPayloadReader<[]>;
  /** Null where the row itself holds the payload. */
  payloadKey: string | null;
  signal: AbortSignal | undefined;
}): Promise<ReconciliationBuildOutcome> => {
  const built = await recheck.buildDecisionFromStored(stored, signal);
  const mismatch = payloads.mismatch();
  return mismatch === null
    ? built
    : await Promise.reject(
        new StoredRawReadError({
          message: mismatch,
          key: payloadKey ?? "the row's own payload",
          cause: null,
          permanent: true,
        }),
      );
};

const recheckTextlessHeldRows = async ({
  admitOwedBatch,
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
  turn,
}: RecheckTextlessHeldOptions): Promise<ReconciliationUnitSummary> => {
  const summary = emptySummary("textless-detail-rechecks");
  turn.counts(summary);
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
  turn.progress();
  summary.keyable = candidates.length;
  const ingestEndsAtMs = now().getTime() + RECONCILIATION_INGEST_BUDGET_MS;
  const admitRow = createItemAdmission({
    admitOwedBatch,
    fetchDelayMs,
    now,
    outOfTurn: () => now().getTime() >= ingestEndsAtMs,
    signal,
    sleep,
    turn,
  });
  // The first row's admission, before the claim moves any row.
  if ((await admitRow()) !== "run") {
    summary.deferred = candidates.length;
    return summary;
  }
  await lease.beforeDatabaseMark();
  // Claim the page once before external I/O. If the run dies before reaching
  // a claimed row, that row retries after the seven-day backoff; this delay
  // is acceptable for a completeness sweep and prevents rapid retry loops.
  const claims = await claimTextlessHeldRechecks({
    scopedDb: lease.fencedDb,
    sourceId,
    now: now(),
    recheck,
    decisionIds: candidates.map(({ id }) => id),
  });

  const rows = candidates.filter(({ id }) => claims.has(id));
  /** The claimed rows a governor hold left untried. */
  let untried: typeof rows = [];
  const docxBrakeTickBudget = createDocxBrakeTickBudget();
  for (const [index, row] of rows.entries()) {
    turn.progress(index === 0 ? undefined : "item");
    signal.throwIfAborted();
    if (isDocxBrakeTickExhausted(docxBrakeTickBudget)) {
      untried = rows.slice(index);
      summary.deferred += untried.length;
      break;
    }
    if (index > 0) {
      await abortableSleep(sleep, fetchDelayMs, signal);
    }
    const admission = index === 0 ? "run" : await admitRow();
    if (admission === "hold") {
      untried = rows.slice(index);
      summary.deferred += untried.length;
      break;
    }
    const attemptedAt = now();
    if (admission === "ended" || attemptedAt.getTime() >= ingestEndsAtMs) {
      summary.deferred += rows.length - index;
      break;
    }
    // Renew even when missing raw or unavailable detail causes no domain write.
    await lease.beforeDatabaseMark();
    const owner = caseLawPayloadOwnerFromRow({
      decisionId: row.id,
      generation: row.updateToken,
      redactedAt: row.redactedAt,
      textWithdrawnAt: row.textWithdrawnAt,
    });
    const payloads = textlessRecheckPayloads({
      adapterKey,
      owner,
      readStoredRaw,
    });
    let raw: Uint8Array;
    if (row.sourceRaw !== null) {
      raw = new TextEncoder().encode(row.sourceRaw);
    } else if (row.sourceRawS3Key !== null) {
      const { sourceRawS3Key } = row;
      const stored = await payloads.read(sourceRawS3Key);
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

    const identity = heldRowIdentity(row);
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
      readObject: bindAdmittedCaseLawEnvelopeObjects({
        owner,
        envelope: raw,
        read: payloads.read,
      }),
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
      turn,
      buildDecision: async (_payload, buildSignal) =>
        await buildTextlessFromStored({
          recheck,
          stored,
          payloads,
          payloadKey: row.sourceRawS3Key,
          signal: buildSignal,
        }),
      failureDisposition: "hold",
      signal,
      docxBrakeTickBudget,
    });
    const held = await ingestion.catch(
      async (error: unknown) => await holdOnRefusal(error, identityKey),
    );
    if (held === true) {
      // The claim above already moved this row to its next recheck, so a
      // refused row is parked on that schedule like any listed item.
      untried = rows.slice(index + 1);
      summary.deferred += untried.length;
      break;
    }
  }
  if (untried.length > 0) {
    await lease.beforeDatabaseMark();
    await releaseTextlessHeldRechecks({
      claims,
      rows: untried,
      scopedDb: lease.fencedDb,
    });
  }
  if (rows.length > 0 && summary.deferred === 0) {
    turn.progress("item");
  }
  return summary;
};

type RetryParkedOptions = Pick<
  ReconciliationWorkUnitOptions,
  "admitOwedBatch" | "listingAdmission" | "publisherGate"
> & {
  adapterKey: string;
  fetchDelayMs: number;
  holdOnRefusal: HoldOnRefusal;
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
  heldSlices: readonly string[];
  resumed: ReconciliationWalk | undefined;
  turn: ReconciliationTurn;
  /** Due items this turn fetches at most. */
  recordBudget: number;
};

type VerifyParkedSliceOptions = Pick<
  RetryParkedOptions,
  | "adapterKey"
  | "holdOnRefusal"
  | "lease"
  | "now"
  | "publisherGate"
  | "reconciliation"
  | "scopedDb"
  | "signal"
  | "sleep"
  | "sourceId"
  | "turn"
> & { slice: string; continuation: SliceWalkCheckpoint };

type VerifiedParkedSlice = {
  keyed: ListedSlice["keyed"];
  /** When the listing's first page was requested. */
  listingObservedAt: Date;
};

const verifyParkedSlice = async ({
  adapterKey,
  holdOnRefusal,
  lease,
  now,
  publisherGate,
  reconciliation,
  scopedDb,
  signal,
  sleep,
  sourceId,
  slice,
  turn,
  continuation,
}: VerifyParkedSliceOptions): Promise<VerifiedParkedSlice | true> => {
  let listingObservedAt = continuation.observedAt();
  const listingOptions = leasedListingOptions(lease, scopedDb);
  turn.enter("listing", LISTING_PROGRESS_WINDOW_MS);
  const listed = (
    await Result.tryPromise({
      try: async () =>
        await listReconciliationSlice({
          adapterKey,
          proof: SLICE_LISTING_PROOF.IDENTITIES,
          publisherGate,
          checkpoint: continuation.checkpoint,
          pageLimit: declaredListingPageLimit(reconciliation, slice),
          useVerifiedPayload: true,
          listSlicePage: async (options) => {
            turn.enter("lease-renewal", SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
            await lease.beforePublisherRequest();
            turn.enter("listing", LIST_TIMEOUT_MS);
            listingObservedAt ??= now();
            continuation.observe(listingObservedAt);
            options.signal?.throwIfAborted();
            const page = await reconciliation.listSlicePage({
              ...options,
              ...listingOptions,
            });
            turn.progress("page");
            return page;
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
  if (
    signal.aborted ||
    error === RECONCILIATION_WALK_YIELD ||
    isUnaskedPublisherHold(error)
  ) {
    throw error;
  }
  const walk = continuation.current();
  if (walk !== undefined) {
    await discardReconciliationWalk(lease.fencedDb, {
      walkId: walk.id,
      reason: "walk-failed",
    });
  }
  // Deferred whatever the failure, a refusal too: a slice left due would lead
  // every later batch and keep the parked items behind it waiting.
  const retryAt = new Date(now().getTime() + RECONCILIATION_SLICE_RETRY_MS);
  await lease.beforeDatabaseMark();
  await deferParkedSliceRetries(lease.fencedDb, {
    sourceId,
    leaseToken: lease.leaseToken,
    slice,
    retryAt,
  });
  if (ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL) {
    return await holdOnRefusal(error);
  }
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
      adapterKey: lease.source.adapterKey,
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

/**
 * A governor hold ends a retry turn. A staged proof records when the hold
 * began and waits for the next turn; with none staged, the rest stays due.
 */
const holdRetry = async ({
  lease,
  listingAdmission,
  now,
  remaining,
  summary,
  continuation,
}: Pick<RetryParkedOptions, "lease" | "listingAdmission" | "now"> & {
  remaining: number;
  summary: ReconciliationUnitSummary;
  continuation: SliceWalkCheckpoint | undefined;
}): Promise<Result<ReconciliationUnitSummary, unknown>> => {
  const walk = continuation?.current();
  if (walk === undefined) {
    summary.deferred += remaining;
    return Result.ok(summary);
  }
  const heldSince = holdStartOf(listingAdmission, now());
  if (heldSince !== null) {
    await markReconciliationWalkHeld(lease.fencedDb, {
      walkId: walk.id,
      heldSince,
    });
  }
  return Result.err(RECONCILIATION_WALK_YIELD);
};

/**
 * Attempt the batch's items one after another, each admitted by the shared
 * load governor. A hold ends the turn.
 */
const runParkedRetryBatch = async ({
  options,
  options: {
    adapterKey,
    fetchDelayMs,
    holdOnRefusal,
    lease,
    listingAdmission,
    now,
    reconciliation,
    reparseStoredRaw,
    scopedDb,
    resolveSourceContract,
    sleep,
    sourceId,
    signal,
    turn,
  },
  outstanding,
  continuation,
  isolatedParts,
  summary,
  revisionAware,
}: {
  options: RetryParkedOptions;
  outstanding: KeyedListingItem[];
  isolatedParts: ReadonlyMap<string, CanaryPublisherPart | undefined>;
  continuation: ReturnType<typeof createSliceWalkCheckpoint> | undefined;
  summary: ReconciliationUnitSummary;
  revisionAware: boolean;
}): Promise<Result<ReconciliationUnitSummary, unknown>> => {
  let ingestEndsAtMs = revisionAware ? undefined : turn.workEndsAtMs;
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
  const outOfTurn = () =>
    ingestEndsAtMs !== undefined && now().getTime() >= ingestEndsAtMs;
  const admitItem = createItemAdmission({ ...options, outOfTurn });
  // A batch of owed items is a listing's worth of first attempts: one shared
  // internal defect across the first of them stops the batch.
  const sample = initialReconciliationFailures(
    REPEATED_INTERNAL_FAILURE_SAMPLE_SIZE,
  );
  const docxBrakeTickBudget = createDocxBrakeTickBudget();
  for (const [index, cached] of outstanding.entries()) {
    signal.throwIfAborted();
    if (isDocxBrakeTickExhausted(docxBrakeTickBudget)) {
      summary.deferred += outstanding.length - index;
      break;
    }
    const itemWholeSource =
      wholeSource?.slice === cached.slice ? wholeSource : undefined;
    if (itemWholeSource !== undefined && wholeSourceSpent) {
      summary.deferred += 1;
      continue;
    }
    turn.activeSlice(cached.slice);
    // A revision-aware retry paces after its verification instead.
    if (fetched > 0 && !revisionAware) {
      await abortableSleep(sleep, fetchDelayMs, signal);
    }
    // After the pause, for the reason given in `walkSlice`. Their backoff
    // already decides when each is asked again, so the ones this unit did not
    // reach simply stay due for the next.
    const admission = await admitItem();
    if (admission === "ended") {
      summary.deferred += outstanding.length - index;
      break;
    }
    if (admission === "hold") {
      return await holdRetry({
        continuation,
        lease,
        listingAdmission,
        now,
        remaining: outstanding.length - index,
        summary,
      });
    }
    let item = cached;
    if (revisionAware) {
      if (fresh === undefined) {
        // db-await-in-loop: one verification for the selected slice
        const listing = await verifyParkedSlice({
          adapterKey,
          holdOnRefusal,
          lease,
          now,
          publisherGate: options.publisherGate,
          reconciliation,
          scopedDb,
          slice: cached.slice,
          sleep,
          sourceId,
          signal,
          turn,
          continuation:
            continuation ?? panic("Parked proof must select a slice"),
        });
        if (listing === true) {
          summary.deferred += outstanding.length - index;
          break;
        }
        fresh = listing;
        turn.enter("applying", applyProgressWindowMs(fetchDelayMs));
      }
      // Start the item budget once there is a verified listing to act on.
      ingestEndsAtMs ??= turn.workEndsAtMs;
      if (
        now().getTime() >= ingestEndsAtMs &&
        continuation?.current() !== undefined
      ) {
        return Result.err(RECONCILIATION_WALK_YIELD);
      }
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
      turn.progress();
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
      turn,
      signal,
      listingObservedAt: fresh?.listingObservedAt,
      wholeSource: itemWholeSource,
      isolatedPart: isolatedParts.get(item.identityKey),
      observeFailureInSample: sample.observe,
      docxBrakeTickBudget,
    });
    if (ingested === true) {
      // The refused item itself is parked on the retry schedule (counted
      // there); the hold defers the rest.
      summary.deferred += outstanding.length - index - 1;
      break;
    }
    if (ingested === "spent") {
      wholeSourceSpent = true;
      summary.deferred += 1;
      continue;
    }
    fetched += 1;
    turn.progress("item");
    const stop = sample.completeItem();
    if (stop !== undefined) {
      return Result.err(stop);
    }
  }
  return Result.ok(summary);
};

const lastReportedBrakeHeldTotal = new Map<SafeId<"caseLawSource">, number>();

const reportDocxBrakeHeldCensus = async ({
  scopedDb,
  sourceId,
  adapterKey,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
}): Promise<void> => {
  if (!DOCX_BRAKE_ADAPTER_KEYS.has(adapterKey)) {
    return;
  }
  const heldByBrake = await countParserBrakeHeldByReason(scopedDb, sourceId);
  const total = Object.values(heldByBrake).reduce(
    (sum, entry) => sum + entry.count,
    0,
  );
  const previous = lastReportedBrakeHeldTotal.get(sourceId) ?? 0;
  lastReportedBrakeHeldTotal.set(sourceId, total);
  if (total === 0) {
    return;
  }
  const fields = { sourceId, adapterKey, total, byReason: heldByBrake };
  if (total > previous) {
    logger.warn("case_law.reconciliation.parser_brake_held", fields);
  } else {
    logger.info("case_law.reconciliation.parser_brake_held", fields);
  }
};

/**
 * Attempt the owed and parked items that have come due, as the shared load
 * governor admits them. Under its hold every one stays due, its backoff
 * unchanged.
 *
 * Revision-aware sources verify the current listing before resolving a held
 * identity or rebuilding a decision. Other sources use the queued payload.
 */
const retryParkedItems = async (
  options: RetryParkedOptions,
): Promise<Result<ReconciliationUnitSummary, unknown>> => {
  const {
    adapterKey,
    lease,
    now,
    reconciliation,
    scopedDb,
    sourceId,
    spentWholeSourceSlice,
    heldSlices,
    resumed,
    turn,
  } = options;
  const summary = emptySummary("parked-retries");
  turn.counts(summary);
  const revisionAware = reconciliation.storedListingRevisionKey !== undefined;
  const due = await selectDueReconciliationItems(scopedDb, {
    sourceId,
    now: now(),
    limit: options.recordBudget,
    exceptSlice: spentWholeSourceSlice,
    heldSlices,
    onlySlice: resumed?.slice,
    publicationOnly: adapterKey === ADAPTER_KEYS.CZ_US,
  });
  await reportDocxBrakeHeldCensus({ scopedDb, sourceId, adapterKey });
  turn.progress();
  summary.keyable = due.length;
  // The runner deadline reserves one whole listing. Pick the oldest due
  // slice and leave other slices on their existing retry schedule.
  const retrySlice = revisionAware ? due.at(0)?.slice : undefined;
  if (retrySlice !== undefined) {
    turn.activeSlice(retrySlice);
  }
  const continuation =
    retrySlice === undefined
      ? undefined
      : createSliceWalkCheckpoint({
          adapterKey,
          lease,
          now,
          reason: "parked-retries",
          reconciliation,
          scopedDb,
          slice: retrySlice,
          sourceId,
          turn,
          resumed,
        });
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
    due: eligible,
    scopedDb,
    sourceId,
    reconciliation,
  });
  turn.progress();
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
    eligible.map(({ identityKey, lastError }) => [
      identityKey,
      isolatedReconciliationPart(lastError),
    ]),
  );
  const settledKeys = new Set(heldItems.map(({ identityKey }) => identityKey));
  const outstanding = candidates.filter(
    ({ identityKey }) => !settledKeys.has(identityKey),
  );
  const retried = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await runParkedRetryBatch({
          options,
          outstanding,
          continuation,
          summary,
          revisionAware,
          isolatedParts,
        }),
      catch: (error) => error,
    }),
  );
  const completedWalk = continuation?.current() ?? resumed;
  if (retried.isErr()) {
    // A yield or a preflight hold keeps the staged verification.
    if (
      retried.error !== RECONCILIATION_WALK_YIELD &&
      !isUnaskedPublisherHold(retried.error) &&
      completedWalk !== undefined &&
      !options.signal.aborted
    ) {
      await discardReconciliationWalk(lease.fencedDb, {
        walkId: completedWalk.id,
        reason: "walk-failed",
      });
    }
    return retried;
  }
  if (completedWalk !== undefined) {
    await lease.fencedDb(
      async (tx) => await settleReconciliationWalk(tx, completedWalk.id),
    );
  }
  return retried;
};

/** `item` names the listed item whose request was refused. */
type HoldOnRefusal = (error: unknown, item?: string) => Promise<true>;

/**
 * Whether every owed slice of the turn has its ledger row. Until then nothing
 * writes another row of the source: the next turn looks for missing slices
 * only above the newest row below the tip window, so a row written early
 * would hide the ones below it once the window moves.
 */
type OwedSlicesState = { recorded: boolean };

type ExecuteReconciliationUnitOptions = Pick<
  ReconciliationWorkUnitOptions,
  | "admitOwedBatch"
  | "listingAdmission"
  | "owedBatchLimits"
  | "adapterKey"
  | "publisherGate"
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
  readStoredRaw: StoredRawResultReader | undefined;
  reconciliation: SourceReconciliation;
  sliceIngestBudget: number;
  sliceRetries: SliceRetrySchedule;
  spentWholeSourceSlice: string | undefined;
  unit: ReconciliationWorkUnit;
  /** The owed work the unit serves; its attempt is recorded under the lease. */
  candidate?: string | undefined;
  /**
   * Owed slices the ledger has no row for yet, oldest first: a gap below the
   * tip window, then tips.
   */
  unrecordedSlices: readonly string[];
  owedSlices: OwedSlicesState;
  heldSlices: readonly string[];
  resumed: ReconciliationWalk | undefined;
  turn: ReconciliationTurn;
};

const settlementBudgetMs = (publicationTurnStartedAt?: number): number =>
  publicationTurnStartedAt === undefined
    ? RECONCILIATION_UNIT_SETTLE_MS
    : PUBLICATION_SETTLEMENT_MS;

const selectReconciliationTurnBudget = ({
  publicationTurnStartedAt,
  reconciliation,
  unit,
  sliceIngestBudget,
  turn,
}: Pick<
  ExecuteReconciliationUnitOptions,
  | "publicationTurnStartedAt"
  | "reconciliation"
  | "unit"
  | "sliceIngestBudget"
  | "turn"
>) => {
  const slice = unit.type === "slice" ? unit.slice : null;
  // A walk fetches nothing; the due-retry turn fetches what walks owed, the
  // whole-source slice's at its own declared pace.
  const recordBudget = Math.max(
    sliceIngestBudget,
    reconciliation.wholeSource?.ingestBudget ?? 0,
  );
  const listingMs =
    publicationTurnStartedAt !== undefined &&
    unit.type === "slice" &&
    unit.publicationWideListing !== true
      ? PUBLICATION_LISTING_MS
      : RECONCILIATION_INGEST_BUDGET_MS;
  turn.select({
    type: unit.type,
    slice,
    walkReason: unit.type === "slice" ? unit.reason : null,
    recordBudget: unit.type === "parked-retries" ? recordBudget : null,
  });
  return {
    deadlineAtMs: turn.deadlineAtMs,
    budgetMs:
      listingMs === PUBLICATION_LISTING_MS
        ? PUBLICATION_LISTING_MS +
          PUBLICATION_APPLY_MS +
          PUBLICATION_SETTLEMENT_MS
        : RECONCILIATION_INGEST_BUDGET_MS + RECONCILIATION_UNIT_SETTLE_MS,
    listingMs,
    recordBudget,
  };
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
  // A staged walk can expire or end, and the slice can leave the tip window,
  // before it finishes. The ledger row keeps it owed after all three.
  const leaveOwed = async () => {
    if (
      options.publicationTurnStartedAt === undefined &&
      options.reconciliation.wholeSource?.slice !== slice
    ) {
      await lease.beforeDatabaseMark();
      await recordSliceUnfinished(lease.fencedDb, {
        sourceId,
        slices: [slice],
      });
    }
  };
  if (Result.isOk(walked)) {
    if (walked.value.type === "yielded") {
      await leaveOwed();
    }
    return Result.ok(walked.value);
  }
  options.turn.enter(
    "settling",
    settlementBudgetMs(options.publicationTurnStartedAt),
  );
  if (walked.error === PUBLICATION_LISTING_CANNOT_FIT && !signal.aborted) {
    const split = publicationRange(slice).children.length > 0;
    const failure = split
      ? PUBLICATION_RANGE_FAILURE.split
      : PUBLICATION_RANGE_FAILURE.cannotFit;
    await recordSliceWalkFailure(lease.fencedDb, {
      sourceId,
      slice: publicationFailureKey(slice, failure),
      walkError: failure,
      checkedAt: now(),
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
    if (isUnaskedPublisherHold(error)) {
      await holdOnRefusal(error);
      return Result.ok({ type: "idle" });
    }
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
        ingestionStopKindOf(error) === INGESTION_STOP_KIND.PUBLISHER_REFUSAL
      ) {
        await holdOnRefusal(error);
      }
      // The failed walk gives the slot back in the transaction that records
      // the failure.
      needsWiderBudget = await discardReconciliationWalkWith(
        lease.fencedDb,
        { walkId: options.continuation.current()?.id, reason: "walk-failed" },
        async (tx) =>
          await recordSliceWalkFailure(async (write) => await write(tx), {
            sourceId,
            slice,
            walkError: describeWalkError(error),
            checkedAt: now(),
            ...(options.publicationTurnStartedAt === undefined
              ? {}
              : {
                  publicationAttempt: {
                    wideListing,
                    listingTimedOut:
                      !wideListing &&
                      AdapterFetchError.is(error) &&
                      error.cause === PUBLICATION_LISTING_TIMEOUT,
                  },
                }),
          }),
      );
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

type ClosedReconciliationTurnOptions = Pick<
  ExecuteReconciliationUnitOptions,
  "adapterKey" | "now" | "publicationTurnStartedAt" | "turn" | "unit"
> & {
  budgetMs: number;
  callerSignal: AbortSignal | undefined;
};

/**
 * The outcome of a turn that ends before taking the lease: a slice that cannot
 * fit what the publication turn has left, or a turn already cancelled.
 */
const closedReconciliationTurn = ({
  adapterKey,
  budgetMs,
  callerSignal,
  now,
  publicationTurnStartedAt,
  turn,
  unit,
}: ClosedReconciliationTurnOptions): ReconciliationUnitOutcome | undefined => {
  const publicationRemainingMs =
    publicationTurnStartedAt === undefined
      ? undefined
      : publicationTurnStartedAt + budgetMs - now().getTime();
  if (
    unit.type === "slice" &&
    publicationRemainingMs !== undefined &&
    publicationRemainingMs <
      PUBLICATION_APPLY_MS +
        PUBLICATION_SETTLEMENT_MS +
        PUBLICATION_PAGE_ALLOWANCE_MS
  ) {
    return {
      type: "aborted",
      cause: {
        type: "cannot-fit",
        adapterKey,
        slice: unit.slice,
        split: false,
      },
    };
  }
  if (turn.signal.aborted || isSignalAborted(callerSignal)) {
    return { type: "aborted" };
  }
  return undefined;
};

/** When the hold in force began, or null (`ListingAdmission.holdStartedAt`). */
const holdStartOf = (
  listingAdmission: ListingAdmission | undefined,
  now: Date,
): Date | null => {
  const startedAt = listingAdmission?.holdStartedAt(now.getTime()) ?? null;
  return startedAt === null ? null : new Date(startedAt);
};

/**
 * The owner resumes its walk under its lease (`resumeReconciliationWalk`):
 * no hold that began before marks it again, and a walk a hold kept gets back
 * the life it had left when that hold began. `walk_held_ms` is how long it
 * was held.
 */
const resumeLeasedWalk = async ({
  adapterKey,
  fencedDb,
  resumedAt,
  walk,
}: {
  adapterKey: string;
  fencedDb: ScopedDb;
  resumedAt: Date;
  walk: ReconciliationWalk;
}): Promise<ReconciliationWalk> => {
  const expiresAt =
    (await resumeReconciliationWalk(fencedDb, {
      walkId: walk.id,
      resumedAt,
    })) ?? walk.expiresAt;
  if (walk.heldAt !== null) {
    logger.info("case_law.reconciliation.walk_held", {
      adapterKey,
      slice: walk.slice,
      reason: walk.reason,
      walk_held_ms: resumedAt.getTime() - walk.heldAt.getTime(),
      walk_life_left_ms: expiresAt.getTime() - resumedAt.getTime(),
    });
  }
  return { ...walk, expiresAt, heldAt: null, resumedAt };
};

const leasedWalkDiscardReason = ({
  walk,
  adapterKey,
  heldSlices,
  holdStartedAt,
  now,
  firstSlice,
  spentWholeSourceSlice,
}: {
  walk: ReconciliationWalk;
  adapterKey: string;
  heldSlices: readonly string[];
  holdStartedAt: Date | null;
  now: Date;
  firstSlice: string;
  spentWholeSourceSlice: string | undefined;
}) => {
  if (reconciliationWalkExpired(walk, now, holdStartedAt)) {
    return "expired";
  }
  if (walk.readerRevision !== readerRevisionOf(adapterKey)) {
    return "reader-changed";
  }
  if (walk.slice < firstSlice) {
    return "scope-changed";
  }
  if (heldSlices.includes(walk.slice)) {
    return "turn-stopped";
  }
  // No turn of a spent day resumes it; the slot goes back to the others.
  if (walk.slice === spentWholeSourceSlice) {
    return "requests-spent";
  }
  return undefined;
};

/** Wrap listing and document reads so the first served answer clears an ended hold. */
const withPublisherServedReconciliation = (
  reconciliation: SourceReconciliation,
  publisherServed: () => Promise<void>,
  adapterKey: string,
): SourceReconciliation => {
  const { readPage, readDocument } = createPublisherReadSequence(adapterKey);
  const accepted = (outcome: ReconciliationBuildOutcome) =>
    outcome.type === "built-supplement" ||
    (outcome.type === "built" &&
      !outcome.permanentlyUnavailable &&
      acceptedDocument(outcome.decision));
  const wrapBuildDecision =
    (
      build: SourceReconciliation["buildDecision"],
    ): SourceReconciliation["buildDecision"] =>
    async (payload, itemSignal, observation = {}) => {
      const built = await readDocument(
        async () => await build(payload, itemSignal),
        { observation, accepted },
      );
      if (built.type === "built" && !observation.refused) {
        await publisherServed();
      }
      return built;
    };
  const { createSliceBuildDecision, textlessHeldRecheck } = reconciliation;
  return {
    ...reconciliation,
    ...(textlessHeldRecheck === undefined
      ? {}
      : {
          textlessHeldRecheck: {
            ...textlessHeldRecheck,
            buildDecisionFromStored: async (stored, signal) =>
              await readDocument(
                async () =>
                  await textlessHeldRecheck.buildDecisionFromStored(
                    stored,
                    signal,
                  ),
                { accepted },
              ),
          },
        }),
    listSlicePage: async (page) => {
      const observation: { refused?: true } = {};
      const listed = await readPage(
        async () => await reconciliation.listSlicePage(page),
        { observation },
      );
      if (!observation.refused) {
        await publisherServed();
      }
      return listed;
    },
    buildDecision: wrapBuildDecision(reconciliation.buildDecision),
    ...(createSliceBuildDecision === undefined
      ? {}
      : {
          createSliceBuildDecision: () =>
            wrapBuildDecision(createSliceBuildDecision()),
        }),
  };
};

type LeasedUnitOptions = {
  options: ExecuteReconciliationUnitOptions;
  unit: Exclude<ReconciliationWorkUnit, { type: "idle" }>;
  lease: ReconciliationLease;
  signal: AbortSignal;
  recordBudget: number;
  listingMs: number;
};
const checkReconciliationHold = async ({
  lease,
  unit,
  options: { adapterKey, reconciliation },
}: Pick<LeasedUnitOptions, "lease" | "unit" | "options">) => {
  if (lease.publisherHeldUntilMs !== undefined) {
    return Result.ok(true);
  }
  // Check before recording even an unfinished slice or a turn attempt.
  const key = Object.values(ADAPTER_KEYS).find(
    (candidate) => candidate === adapterKey,
  );
  if (key !== undefined) {
    const hold = await readListingHold(
      key,
      unit.type === "slice" ? unit.slice : null,
    );
    if (hold.isErr()) {
      return Result.err(hold.error);
    }
    if (hold.value !== null) {
      await extendPublisherRefusalHold({
        error: hold.value,
        lease,
        minimumHoldMs: reconciliation.publisherRefusalHoldMs,
        scopedDb: lease.fencedDb,
      });
      return Result.ok(true);
    }
  }
  return Result.ok(false);
};
const executeLeasedReconciliationUnit = async ({
  options,
  unit,
  lease,
  signal,
  recordBudget,
  listingMs,
}: LeasedUnitOptions): Promise<Result<ReconciliationUnitOutcome, unknown>> => {
  const {
    adapterKey,
    now,
    scopedDb,
    reconciliation,
    sourceId,
    turn,
    heldSlices,
    resumed: plannedWalk,
    publicationTurnStartedAt,
  } = options;
  turn.enter("applying", applyProgressWindowMs(options.fetchDelayMs));
  const held = await checkReconciliationHold({ lease, unit, options });
  if (held.isErr()) {
    return Result.err(held.error);
  }
  if (held.value) {
    return Result.ok({ type: "idle" });
  }
  const staged = await readReconciliationWalk(lease.fencedDb, sourceId);
  const resumedAt = now();
  const holdStartedAt = holdStartOf(options.listingAdmission, resumedAt);
  let resumed: ReconciliationWalk | undefined;
  if (staged !== undefined) {
    // A hold in force reaches the leased walk through its own turn: the row
    // records it under the lease, if the hold keeps the walk.
    const pendingWalk =
      holdStartedAt === null || staged.heldAt !== null
        ? staged
        : {
            ...staged,
            heldAt: await markReconciliationWalkHeld(lease.fencedDb, {
              walkId: staged.id,
              heldSince: holdStartedAt,
            }),
          };
    const reason = leasedWalkDiscardReason({
      walk: pendingWalk,
      adapterKey,
      heldSlices,
      holdStartedAt,
      now: resumedAt,
      firstSlice: reconciliation.firstSlice,
      spentWholeSourceSlice: options.spentWholeSourceSlice,
    });
    if (reason !== undefined) {
      await discardReconciliationWalk(lease.fencedDb, {
        walkId: pendingWalk.id,
        reason,
      });
    } else if (holdStartedAt === null && pendingWalk.id === plannedWalk?.id) {
      resumed = await resumeLeasedWalk({
        adapterKey,
        fencedDb: lease.fencedDb,
        resumedAt,
        walk: pendingWalk,
      });
    } else if (
      readsListing(unit, reconciliation.storedListingRevisionKey !== undefined)
    ) {
      // Staged after planning: the slot is another candidate's, and only its
      // owner reads a listing until the walk ends.
      return Result.ok({ type: "idle" });
    }
  }
  // A hold that began while this turn waited for its lease ends the turn as
  // one before it would have: the walk stays staged and says it was held.
  if (
    holdStartedAt !== null ||
    (plannedWalk !== undefined && resumed === undefined)
  ) {
    return Result.ok({ type: "idle" });
  }
  // Hold the source after a refusal and report the unit as held. Any other
  // failure, or one after cancellation, propagates.
  const holdOnRefusal: HoldOnRefusal = async (error, item) => {
    if (
      signal.aborted ||
      ingestionStopKindOf(error) !== INGESTION_STOP_KIND.PUBLISHER_REFUSAL
    ) {
      throw error;
    }
    await extendPublisherRefusalHold({
      error,
      item,
      lease,
      minimumHoldMs: reconciliation.publisherRefusalHoldMs,
      scopedDb: lease.fencedDb,
    });
    observeFailure(error, {
      sink: PUBLISHER_REFUSAL_SINK,
      ctx: { adapterKey },
    });
    return true;
  };
  const publisherServed = createPublisherServedReporter({
    lease,
    scopedDb: lease.fencedDb,
  });
  const servedReconciliation = withPublisherServedReconciliation(
    reconciliation,
    publisherServed,
    adapterKey,
  );
  if (options.candidate !== undefined) {
    // Units of one source never overlap under its lease, so the start of an
    // attempt orders candidates exactly as its end would, and it also counts
    // an attempt that a crash or a lost lease cuts short. The lease was just
    // claimed, and each fenced write checks it, so nothing renews it before
    // the first write; a gap of several writes renews it between two.
    let written = false;
    await forEachChunk(
      options.unrecordedSlices,
      async (slices) => {
        if (written) {
          await lease.beforeDatabaseMark();
        }
        await recordSlicesOwed(lease.fencedDb, { sourceId, slices });
        written = true;
        turn.progress();
      },
      OWED_SLICES_PER_WRITE,
    );
    options.owedSlices.recorded = true;
    await recordReconciliationAttempt(lease, {
      candidate: options.candidate,
      at: now(),
      tipCandidates: tipWindowSlices(reconciliation, now()).map(
        tipCandidateKey,
      ),
    });
  }
  if (publicationTurnStartedAt !== undefined) {
    await closeLegacyAnnualItems(lease.fencedDb, {
      sourceId,
      leaseToken: lease.leaseToken,
    });
    turn.progress();
  }
  const work = {
    ...options,
    reconciliation: servedReconciliation,
    lease,
    signal,
    holdOnRefusal,
    resumed,
    resolveSourceContract: createSourceContractResolver(scopedDb),
  };
  switch (unit.type) {
    case "parked-retries": {
      const retried = Result.flatten(
        await Result.tryPromise({
          try: async () => await retryParkedItems({ ...work, recordBudget }),
          catch: (error) => error,
        }),
      );
      if (retried.isErr() && isUnaskedPublisherHold(retried.error)) {
        await holdOnRefusal(retried.error);
        return Result.ok({ type: "idle" });
      }
      if (retried.isErr() && retried.error === RECONCILIATION_WALK_YIELD) {
        return Result.ok({
          type: "yielded",
          summary: emptySummary("parked-retries"),
        });
      }
      return retried.map((summary) => ({ type: "worked", summary }));
    }
    case "textless-detail-rechecks":
      return Result.ok({
        type: "worked",
        summary: await recheckTextlessHeldRows(work),
      });
    case "slice": {
      // Other workers can settle or fail the slice between planning and
      // taking the lease. The same checkpoint cannot answer both turns.
      if (
        unit.reason === SLICE_WALK_REASON.CRAWL_RECOVERY &&
        resumed === undefined &&
        (reconciliation.wholeSource?.slice !== unit.slice ||
          !(await consumeWholeSourceCrawlProof({
            lease,
            sourceId,
            wholeSource: reconciliation.wholeSource,
            sliceRetries: options.sliceRetries,
            at: now(),
          })))
      ) {
        return Result.ok({ type: "idle" });
      }
      const slice = { ...work, reason: unit.reason, slice: unit.slice };
      return await executeSliceUnit({
        ...slice,
        publicationListingMs: listingMs,
        continuation: createSliceWalkCheckpoint(slice),
      });
    }
    default: {
      unit satisfies never;
      return panic(
        `Unhandled reconciliation work unit: ${JSON.stringify(unit)}`,
      );
    }
  }
};

const executeReconciliationUnit = async (
  options: ExecuteReconciliationUnitOptions,
): Promise<Result<ReconciliationUnitOutcome, unknown>> => {
  const {
    publicationTurnStartedAt,
    adapterKey,
    now,
    reconciliation,
    scopedDb,
    sliceIngestBudget,
    sliceRetries,
    sourceId,
    unit,
    turn,
    signal: callerSignal,
    waitForLeaseTimer,
  } = options;
  if (unit.type === "idle") {
    return Result.ok({ type: "idle" });
  }
  const { deadlineAtMs, budgetMs, listingMs, recordBudget } =
    selectReconciliationTurnBudget({
      publicationTurnStartedAt,
      reconciliation,
      unit,
      sliceIngestBudget,
      turn,
    });
  const closed = closedReconciliationTurn({
    adapterKey,
    budgetMs,
    callerSignal,
    now,
    publicationTurnStartedAt,
    turn,
    unit,
  });
  if (closed !== undefined) {
    return Result.ok(closed);
  }
  // Every unit asks the shared load governor before anything else: no lease
  // row, no staged page, no row lock and no publisher request while it holds.
  // A hold ends the turn here, the ones after it end before they plan, and
  // the candidate keeps its place. The staged walk, unleased, records the
  // hold at the runner's next sweep (`discardExpiredReconciliationWalk`).
  if ((await options.listingAdmission?.admit()) === "hold") {
    return Result.ok({ type: "idle" });
  }
  turn.enter("acquiring-lease", turn.databaseWindowMs);
  // Lease expiry is a database wall-clock timestamp. The planner and tests
  // can supply their own observation clock; only its remaining budget is shared.
  const leaseDeadlineAtMs =
    Temporal.Now.instant().epochMilliseconds +
    Math.max(0, deadlineAtMs - now().getTime());
  const outcome = await withRenewingCaseLawSourceIngestionLease(
    {
      scopedDb,
      sourceId,
      signal: callerSignal,
      reconciliation: true,
      turn,
      deadlineAtMs: leaseDeadlineAtMs,
      waitForTimer: waitForLeaseTimer,
    },
    async ({ lease, signal }) =>
      await executeLeasedReconciliationUnit({
        options,
        unit,
        lease,
        signal,
        recordBudget,
        listingMs,
      }),
  );
  if (outcome === null) {
    const state = await selectSourceReconciliationState(scopedDb, sourceId);
    return Result.ok({
      type: state?.crawlHeld === true ? "crawl-held" : "leased",
    });
  }
  if (outcome.type === "finished") {
    return outcome.value;
  }
  if (outcome.type === "failed") {
    if (isSignalAborted(turn.signal)) {
      return Result.ok({ type: "aborted" });
    }
    return Result.err(outcome.error);
  }
  return Result.ok(
    reportReconciliationLeaseLoss({
      adapterKey,
      sourceId,
      unit,
      sliceRetries,
      now,
      turn,
      loss: outcome,
    }),
  );
};

const reportReconciliationLeaseLoss = ({
  adapterKey,
  sourceId,
  unit,
  sliceRetries,
  now,
  turn,
  loss,
}: Pick<
  ExecuteReconciliationUnitOptions,
  "adapterKey" | "sourceId" | "unit" | "sliceRetries" | "now" | "turn"
> & {
  loss: {
    type: "lease-lost";
    reason: keyof typeof SOURCE_LEASE_LOSS_MESSAGE;
    message: string;
  };
}): ReconciliationUnitOutcome => {
  const slice = unit.type === "slice" ? unit.slice : null;
  if (slice !== null && !turn.signal.aborted) {
    sliceRetries.set(slice, now().getTime() + RECONCILIATION_SLICE_RETRY_MS);
  }
  logger.info("case_law.reconciliation.lease_lost", {
    adapterKey,
    sourceId,
    slice,
    reason: loss.reason,
    detail: loss.message,
  });
  return { type: "aborted", cause: { ...loss, adapterKey, sourceId, slice } };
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
  const pageLimit = declaredWholeSource?.listingPageLimit;
  if (
    pageLimit !== undefined &&
    (!Number.isInteger(pageLimit) ||
      pageLimit < 1 ||
      pageLimit > MAX_SLICE_PAGES)
  ) {
    panic(
      `${adapterKey}: whole-source listing page limit must be in 1..${MAX_SLICE_PAGES}`,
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
  attempts,
  resumed,
  reconciliation,
  startedAt,
  scopedDb,
  sourceId,
  heldSlices,
  signal,
  sliceRetries,
  turn,
}: {
  attempts: ReadonlyMap<string, number>;
  resumed: ReconciliationWalk | undefined;
  reconciliation: SourceReconciliation;
  startedAt: Date;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  heldSlices: string[];
  signal: AbortSignal | undefined;
  sliceRetries: SliceRetrySchedule;
  turn: ReconciliationTurn;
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
  // The short and failed arms reach the tips too: a tiered tip rests up to
  // thirty days by its cadence, but a short or failed one is owed after one
  // day, as below the window.

  const { wholeSourceLedger, spentWholeSourceSlice } = await readWholeSourceDay(
    {
      reconciliation,
      scopedDb,
      sourceId,
      startedAt,
    },
  );
  turn.progress();

  const [
    tipCheckedAt,
    shortRows,
    ledgerBounds,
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
    selectLedgerBounds(scopedDb, { sourceId, fromSlice, tipStart }),
    hasDueParkedItems(scopedDb, sourceId, startedAt, {
      exceptSlice: spentWholeSourceSlice,
      heldSlices,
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
  turn.progress();

  const sweepSlice = await selectSweepSlice(scopedDb, {
    bounds: ledgerBounds,
    reconciliation,
    sourceId,
    tipStart,
  });
  if (isSignalAborted(signal)) {
    return null;
  }
  // Every slice that passed through the tip window while no turn ran, however
  // many: the leased unit records them all before any tip. The whole-source
  // slice keeps its own first-listing marker instead.
  const gap: string[] = [];
  for (
    let slice =
      reconciliation.wholeSource !== undefined ||
      ledgerBounds.newestBelowTips === null
        ? null
        : reconciliation.nextSlice(ledgerBounds.newestBelowTips);
    slice !== null && slice < tipStart;
    slice = reconciliation.nextSlice(slice)
  ) {
    gap.push(slice);
  }

  const { unit, candidate, due, blocked } = selectReconciliationCandidate({
    now: startedAt,
    attempts,
    // A walk on a spent whole-source day owns nothing: the next leased turn
    // discards it, so it blocks no other listing meanwhile.
    pendingWalk: resumed?.slice === spentWholeSourceSlice ? undefined : resumed,
    parkedRetriesReadListing:
      reconciliation.storedListingRevisionKey !== undefined,
    hasDueParkedItems: dueParked,
    hasDueTextlessDetailRechecks: dueTextlessHeldRechecks,
    tipSlices,
    tipCadence: reconciliation.tipCadence,
    tipCheckedAt: new Map(
      tipCheckedAt.map(({ slice, checkedAt }) => [slice, checkedAt]),
    ),
    unsettledShortSlices: shortRows,
    wholeSourceBacklog: wholeSourceBacklogOf(wholeSourceLedger),
    // An unrecorded gap slice is owed and unread, as the row the leased unit
    // writes for it says; a failed slice may still be resting.
    failedCandidate:
      gap[0] === undefined
        ? failedCandidate
        : { slice: gap[0], checkedAt: SLICE_NEVER_READ_AT },
    sweepSlice,
    recheckCandidate,
    slicesHeldForRetry: new Set(
      wholeSourceLedger?.documentRequestsLeft === 0
        ? [...heldSlices, wholeSourceLedger.slice]
        : heldSlices,
    ),
    staleAfterMs: RECONCILIATION_SLICE_STALE_MS,
    recheckAfterMs: RECONCILIATION_SETTLED_RECHECK_MS,
    failedRetryAfterMs: RECONCILIATION_FAILED_SLICE_RETRY_MS,
  });

  const selection = { spentWholeSourceSlice, due, blocked };
  const wholeSource = reconciliation.wholeSource;
  if (
    unit.type === "idle" &&
    wholeSource?.crawlRecovery === "same-complete-listing" &&
    spentWholeSourceSlice === undefined &&
    wholeSourceCrawlProofIsUsable(
      await scopedDb(
        async (tx) =>
          await readWholeSourceCrawlProof(tx, {
            sourceId,
            slice: wholeSource.slice,
            day: utcDayOf(startedAt),
          }),
      ),
      wholeSource,
      sliceRetries,
      startedAt,
    )
  ) {
    return {
      ...selection,
      unit: {
        type: "slice",
        slice: wholeSource.slice,
        reason: SLICE_WALK_REASON.CRAWL_RECOVERY,
      } satisfies ReconciliationWorkUnit,
      candidate: undefined,
      unrecordedSlices: [],
    };
  }
  const recordedTips = new Set(tipCheckedAt.map(({ slice }) => slice));
  return {
    ...selection,
    unit,
    candidate,
    // The whole-source slice keeps its own first-listing marker.
    unrecordedSlices:
      wholeSource === undefined
        ? [
            ...gap,
            ...tipSlices
              .filter((slice) => !recordedTips.has(slice))
              .toReversed(),
          ]
        : [],
  };
};

const reconciliationPlanForTurn = async ({
  publicationPilot,
  ...options
}: Parameters<typeof planLegacyReconciliationUnit>[0] & {
  publicationPilot: boolean;
}): ReturnType<typeof planLegacyReconciliationUnit> => {
  if (!publicationPilot) {
    return await planLegacyReconciliationUnit(options);
  }
  const { resumed, reconciliation, scopedDb, sourceId, startedAt, heldSlices } =
    options;
  // The publication pilot walks one range at a time and finishes it first.
  const planned = (unit: ReconciliationWorkUnit) => ({
    unit,
    spentWholeSourceSlice: undefined,
    candidate: undefined,
    due: [],
    blocked: [],
    unrecordedSlices: [],
  });
  if (resumed === undefined) {
    return planned(
      await planPublicationUnit({
        scopedDb,
        sourceId,
        walk: reconciliation,
        now: startedAt,
        heldSlices: new Set(heldSlices),
        hasDueParkedItems: await hasDueParkedItems(
          scopedDb,
          sourceId,
          startedAt,
          { publicationOnly: true, heldSlices },
        ),
      }),
    );
  }
  return planned(
    resumed.reason === "parked-retries"
      ? { type: "parked-retries" }
      : {
          type: "slice",
          slice: resumed.slice,
          reason: resumed.reason,
          publicationWideListing: true,
        },
  );
};

const planAndRunReconciliationUnit = async (
  options: ReconciliationWorkUnitOptions & {
    turn: ReconciliationTurn;
    owedSlices: OwedSlicesState;
  },
): Promise<ReconciliationUnitOutcome> => {
  const {
    adapterKey,
    now,
    reconciliation: adapterReconciliation,
    scopedDb,
    sliceIngestBudget = DEFAULT_SLICE_INGEST_BUDGET,
    sliceRetries,
    sourceId,
    signal: callerSignal,
    turn,
  } = options;
  const signal =
    callerSignal === undefined
      ? turn.signal
      : AbortSignal.any([callerSignal, turn.signal]);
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
  const state = await selectSourceReconciliationState(scopedDb, sourceId);
  if (isSignalAborted(signal)) {
    return { type: "aborted" };
  }
  if (state?.crawlHeld === true) {
    return { type: "crawl-held" };
  }
  const config = state?.config;
  if (reconciliationControlsRefused({ adapterKey, sourceId, state })) {
    return { type: "misconfigured" };
  }
  turn.progress();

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

  // A hold of the shared load governor stops every turn before it plans, the
  // ones that read no listing too: nothing is asked of the publisher and no
  // row changes, so what is due now is due at the first turn after it. The
  // runner's sweep records the hold on a staged walk.
  const { listingAdmission } = options;
  if (listingAdmission?.holding(startedAt.getTime()) === true) {
    return { type: "idle" };
  }
  const pendingWalk = await readReconciliationWalk(scopedDb, sourceId);
  const resumed =
    pendingWalk !== undefined &&
    leasedWalkDiscardReason({
      walk: pendingWalk,
      adapterKey,
      heldSlices,
      holdStartedAt: holdStartOf(listingAdmission, startedAt),
      now: startedAt,
      firstSlice: reconciliation.firstSlice,
      // Read by the plan, which leaves such a walk unowned.
      spentWholeSourceSlice: undefined,
    }) === undefined
      ? pendingWalk
      : undefined;
  turn.progress();
  const plan = await reconciliationPlanForTurn({
    attempts: readReconciliationAttempts(state?.reconciliationAttempts),
    resumed,
    publicationPilot,
    reconciliation,
    startedAt,
    scopedDb,
    sourceId,
    heldSlices,
    signal,
    sliceRetries,
    turn,
  });
  if (plan === null || isSignalAborted(signal)) {
    return { type: "aborted" };
  }
  const { spentWholeSourceSlice, candidate } = plan;
  options.owedSlices.recorded = plan.unrecordedSlices.length === 0;
  options.onPlan?.({ candidate, due: plan.due, blocked: plan.blocked });
  const unit =
    plan.unit.type === "idle" &&
    publicationPilot &&
    (await hasLegacyAnnualItems(scopedDb, sourceId))
      ? { type: "parked-retries" as const }
      : plan.unit;
  if (isSignalAborted(signal)) {
    return { type: "aborted" };
  }

  const executed = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await executeReconciliationUnit({
          ...options,
          publicationTurnStartedAt: publicationPilot
            ? startedAt.getTime()
            : undefined,
          publisherScope: censusScope(
            publicationWalk ?? adapterReconciliation,
            startedAt,
          ),
          reconciliation,
          readStoredRaw: options.readStoredRaw,
          sliceIngestBudget,
          spentWholeSourceSlice,
          unit,
          candidate,
          unrecordedSlices: plan.unrecordedSlices,
          heldSlices,
          resumed:
            resumed !== undefined &&
            (unit.type === "parked-retries"
              ? resumed.reason === "parked-retries"
              : unit.type === "slice" &&
                resumed.reason !== "parked-retries" &&
                unit.slice === resumed.slice)
              ? resumed
              : undefined,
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

export { createReconciliationTurnHealth } from "./reconciliation-turn";

export const runReconciliationWorkUnit = async (
  options: ReconciliationWorkUnitOptions,
): Promise<ReconciliationUnitOutcome> => {
  assertRegisteredPublisherGate(options.publisherGate);
  const startedAt = options.now();
  const databaseWindowMs =
    options.databaseWindowMs ?? SOURCE_LEASE_RENEWAL_TIMEOUT_MS;
  // A turn stopped before it planned a slice records nothing either way.
  const owedSlices: OwedSlicesState = { recorded: false };
  const outcome = await runBoundedReconciliationTurn({
    adapterKey: options.adapterKey,
    sourceId: options.sourceId,
    sinceLastTurnMs: options.sinceLastTurnMs,
    nowMs: () => options.now().getTime(),
    workWindowMs: RECONCILIATION_INGEST_BUDGET_MS,
    settlementWindowMs: RECONCILIATION_UNIT_SETTLE_MS,
    databaseWindowMs,
    planningWindowMs: databaseWindowMs,
    waitForTimer: options.waitForTurnTimer,
    onAbandoned: options.onAbandonedTurn,
    onStop: async (cause, signal) => {
      await settleStoppedReconciliationTurn({
        options,
        cause,
        owedSlices,
        startedAt,
        signal,
      });
    },
    work: async (turn) => {
      if (options.admitTurn === undefined) {
        return await planAndRunReconciliationUnit({
          ...options,
          turn,
          owedSlices,
        });
      }
      turn.enter("admission", RECONCILIATION_INGEST_BUDGET_MS);
      return await options.admitTurn({
        signal: turn.signal,
        trackCancelledWork: turn.trackCancelledWork,
        run: async (admitted) => {
          turn.assertTime();
          turn.enter("planning", databaseWindowMs);
          return await planAndRunReconciliationUnit({
            ...options,
            ...admitted,
            turn,
            owedSlices,
          });
        },
      });
    },
  });
  if (
    outcome.type !== "aborted" ||
    (outcome.cause?.type !== "turn-deadline" &&
      outcome.cause?.type !== "phase-wedge")
  ) {
    return outcome;
  }
  const { slice, unit } = outcome.cause;
  // Stopped before its owed slices had rows, the turn listed nothing. What
  // held it up is the source's, and the next turn would meet it on any other
  // slice too, so the source rests rather than the slice.
  const stoppedBeforeRecording = unit === "slice" && !owedSlices.recorded;
  if (slice !== null && !stoppedBeforeRecording) {
    options.sliceRetries.set(
      slice,
      options.now().getTime() + RECONCILIATION_SLICE_RETRY_MS,
    );
  }
  return {
    ...outcome,
    retrySource: unit !== "slice" || stoppedBeforeRecording,
  };
};

const STOPPED_RECONCILIATION_SETTLEMENT_FAILURE = failureSink({
  event: "case_law.reconciliation.stopped_turn_settle_failed",
  expected: [],
});

const settleStoppedReconciliationTurn = async ({
  options,
  cause,
  owedSlices,
  startedAt,
  signal,
}: {
  options: ReconciliationWorkUnitOptions;
  cause: ReconciliationTurnStop;
  owedSlices: OwedSlicesState;
  startedAt: Date;
  signal: AbortSignal;
}): Promise<void> => {
  const { slice, phase, type, unit } = cause;
  if (slice === null) {
    return;
  }
  const { adapterKey, sourceId, scopedDb } = options;
  const settled = await Result.tryPromise({
    try: async () =>
      await scopedDb(async (tx) => {
        signal.throwIfAborted();
        await setSharedTransactionLifetime(tx, SOURCE_LEASE_RENEWAL_TIMEOUT_MS);
        // Start only once the old owner released. If another owner got here
        // first its proof and continuation are outside this cleanup's scope.
        if (!(await lockUnleasedCaseLawSourceForReconciliation(tx, sourceId))) {
          return undefined;
        }
        // Stopped before its owed slices had rows, the turn listed nothing:
        // the slice did not fail, and the next turn plans it again.
        if (unit === "slice" && owedSlices.recorded) {
          await recordSliceWalkFailure(async (write) => await write(tx), {
            sourceId,
            slice,
            walkError: `${type}:${phase}`,
            checkedAt: options.now(),
            protectNewerThan: startedAt,
          });
        }
        const removed = await discardStoppedReconciliationWalk(tx, {
          sourceId,
          slice,
          startedAt,
        });
        signal.throwIfAborted();
        return removed;
      }),
    catch: (error) => error,
  });
  if (settled.isErr()) {
    observeFailure(settled.error, {
      sink: STOPPED_RECONCILIATION_SETTLEMENT_FAILURE,
      ctx: { adapterKey, phase, step: `settle stopped slice ${slice}` },
    });
  } else if (settled.value !== undefined) {
    reportStoppedReconciliationWalk(settled.value);
  }
};

/**
 * Use the existing maintenance connection so disabled sources still age out.
 * The governor is asked before anything expires, so a restarted process
 * knows of a hold in force before it could end a held walk; null only where
 * no governor runs.
 */
export const expireReconciliationContinuations = async (
  scopedDb: ScopedDb,
  now: Date,
  listingAdmission: Pick<ListingAdmission, "expiryHolds"> | null,
): Promise<void> => {
  await discardExpiredReconciliationWalk(
    scopedDb,
    now,
    (await listingAdmission?.expiryHolds()) ?? { holdStartedAt: null },
  );
  await discardOldWholeSourceRollover(scopedDb, utcDayOf(now));
};

export {
  createCaseLawFreeStorageFloorFromEnv,
  createCaseLawLoadGovernorFromDb,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety-runtime";
