// parser-output-unchanged: Cycle deadline classification at fetch settlement leaves parsed decisions unchanged.
import { panic, Result } from "better-result";

import {
  ADAPTER_TIMEOUT,
  MAX_SYNC_PAGES,
} from "@stll/case-law-ingestion-core/case-law-consts";
import {
  listingExclusionErrorTag,
  listingIdentityKey,
  PUBLISHER_REQUEST,
  withStoredReadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  CheckPublisherProceedings,
  SyncPage,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { planIdentityFailures } from "@stll/case-law-ingestion-core/item-build-failure";
import {
  type CanaryPublisherPart,
  cooldownOf,
  heldDocumentReason,
  MAX_DOCUMENT_CANARY_SKIPS,
  mayReadDocumentCanary,
  ORDERED_DOCUMENT_HOLD_KEY,
  type OrderedDocumentHoldState,
  orderedDocumentHoldState,
  publisherPartHoldKey,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import {
  createPublisherReadSequence,
  readListingHold,
} from "@stll/case-law-ingestion-core/publisher-page";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { sanitizeErrorAttributesForOutput } from "@stll/errors";
import type { DocumentStageObserver } from "@stll/legal-atlas/document-fetch-diagnostics";
import {
  CYCLE_HALT_REASON,
  CYCLE_OUTCOME,
  INGESTION_PAUSE_REASON,
  INGESTION_STOP_KIND,
  type IngestionCycleTermination,
  type IngestionPipelineResult,
  type IngestionStopKind,
  PUBLISHER_HELD_OUTCOME,
  type UnusableAnswer,
} from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import type { caseLawSources } from "@/api/db/schema";
import { getAdapter } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { recordSliceUnfinished } from "@/api/handlers/case-law/ingestion/coverage-ledger";
import {
  applyDecisionBatch,
  recordIngestionFailures,
} from "@/api/handlers/case-law/ingestion/pipeline/batch";
import type {
  DecisionBatchHalt,
  FailureLedgerWrite,
} from "@/api/handlers/case-law/ingestion/pipeline/batch";
import {
  admitPageDecisions,
  CASE_LAW_INGESTION_BATCH_LIMITS,
  DECISION_ADMISSION,
} from "@/api/handlers/case-law/ingestion/pipeline/batch-types";
import { caseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  type DocumentCanaryOutcome,
  probeHeldCanaryPart,
  readDocumentCanary,
} from "@/api/handlers/case-law/ingestion/pipeline/document-canary";
import {
  captureFailureEvidence,
  ingestionFailureRecordIdentity,
} from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence";
import type { IngestionFailureRow } from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import {
  withPublisherPartProbe,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import {
  advancedItemFailureRows,
  type ItemBuildFailureHold,
  loadItemBuildFailureHold,
  planItemBuildFailureHold,
  rewalkSlicesOf,
  unsettledItemBuildFailures,
} from "@/api/handlers/case-law/ingestion/pipeline/item-build-failure-hold";
import {
  type CaseLawFreeStorageFloor,
  type CaseLawLoadGovernor,
  checkCaseLawFreeStorageFloor,
  ensureCachedCaseLawFreeStorageFloor,
  freeStorageFloorHaltMessage,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
import {
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
  wrappedErrorDetail,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { RawSourceRecordError } from "@/api/handlers/case-law/ingestion/pipeline/raw-payload";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { processSupplement } from "@/api/handlers/case-law/ingestion/pipeline/supplement";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import {
  crawlPartRetryOwner,
  loadUnavailableStreaks,
  planUnreadItems,
  sameStreaks,
  writeItemBuildFailureHold,
  writeOrderedDocumentHold,
  writeUnavailableStreaks,
} from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import {
  createPublisherServedReporter,
  extendPublisherRefusalHold,
  remainingRefusalsOf,
} from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import { sourceControlRefusal } from "@/api/handlers/case-law/ingestion/source-controls";
import {
  heldAnswerStop,
  unusableAnswerStop,
} from "@/api/handlers/case-law/ingestion/unusable-answer";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import { captureError } from "@/api/lib/analytics/capture";
import type { AdmittedPayloadReaders } from "@/api/lib/case-law/payload-read-admission";
import {
  advanceCorpusIngestionCheckpoint,
  CORPUS_SOURCE_TYPE,
  INGESTION_CHECKPOINT_STATUS,
  PUBLISHER_CHECK,
  type PublisherCheck,
} from "@/api/lib/corpus-ingestion-checkpoint";
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  ConcurrentModificationError,
  ingestionStopKindOf,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import { errorSystemFields, errorTag } from "@/api/lib/errors/utils";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  canStartCyclePage,
  remainingCycleMs,
  startCycleDeadline,
} from "@/api/lib/legal-search/cycle-deadline";
import type { StartCycleDeadlineOptions } from "@/api/lib/legal-search/cycle-deadline";
import {
  RECONCILIATION_RETRY_DELAYS_MS,
  recordReconciliationCanaryProofTx,
  reportReconciliationItemTerminal,
  retireReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { withExceptionScope } from "@/api/lib/observability/exception-scope";
import { logger } from "@/api/lib/observability/logger";
import { pgErrorFields } from "@/api/lib/pg-error";

type DbSlot = {
  acquire: (signal?: AbortSignal) => Promise<void>;
  release: () => void;
};

const STOP_LOGGER = {
  [INGESTION_STOP_KIND.DEADLINE]: logger.info,
  [INGESTION_STOP_KIND.SOURCE_UNREACHABLE]: logger.error,
  [INGESTION_STOP_KIND.PUBLISHER_REFUSAL]: logger.error,
  [INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE]: logger.error,
  [INGESTION_STOP_KIND.ADAPTER_ERROR]: logger.error,
  [INGESTION_STOP_KIND.INTERNAL_ERROR]: logger.error,
} as const satisfies Record<IngestionStopKind, typeof logger.info>;

type PipelineInput = {
  onDocumentObservation?: DocumentStageObserver;
  source: typeof caseLawSources.$inferSelect;
  sourceLease: CaseLawSourceIngestionLease;
  /**
   * The proceeding check of this lease (`leasedPublisherProceedingCheck`).
   * Required so every runner passes it explicitly: an adapter that declares a
   * proceeding fence refuses the cycle without it.
   */
  checkPublisherProceedings: CheckPublisherProceedings | undefined;
  /** The gate the runner's process registered; every page request waits on it. */
  publisherGate: RegisteredPublisherGate;
  scopedDb: IngestionScopedDb;
  /**
   * The cycle's time budget, and the signals that end it early. The loop
   * starts a page only while enough of the budget is left for the page to
   * finish, and stops when it is exhausted. Absent in tests and bounded
   * sample runs, which stop on their own page and decision caps.
   */
  cycle?: StartCycleDeadlineOptions;
  /**
   * Hard caps for bounded sample runs (staging smoke): stop after this
   * many pages / newly stored decisions without advancing the cursor
   * past unprocessed work. Dedup-skipped and failed decisions do not
   * count toward the cap, so a re-run with the same cap continues past
   * already-ingested work. Defaults to the adapter's own cycle limits.
   */
  maxPages?: number;
  maxDecisions?: number;
  /** May lower the per-batch record bound; defaults to the production limit. */
  batchRecordLimit?: number;
  /**
   * Optional concurrency limiter for DB-heavy operations.
   * When provided, the pipeline acquires a slot before
   * processing decisions (insert, index, citations) and
   * releases it before the next page fetch. This lets
   * external API fetches run in parallel across adapters
   * while capping concurrent DB pressure.
   */
  dbSlot?: DbSlot;
  /** Revalidate the caller's grant before each bounded decision batch. */
  acquireBatchAdmission?: () => Promise<"granted" | "paused">;
  /** Optional database free-storage floor; stops fail-closed when breached or unreadable. */
  freeStorageFloor?: CaseLawFreeStorageFloor | undefined;
  /** Optional shared database load governor for guarded manual loads. */
  loadGovernor?: CaseLawLoadGovernor | undefined;
  corpus?: CaseLawCorpusDependencies;
  /** Reads stored raw payloads kept out of their rows; replaced in tests. */
  readStoredRaw?: AdmittedPayloadReaders["readStoredRawFromS3"];
};

const databaseTimeoutHaltReason = (error: TimeoutError): string =>
  `Database timeout; cursor held for retry: ${error.message.slice(0, 200)}`;

/**
 * Only a durable, replayable failure permits the cursor to pass its item.
 * Missing identity or input, and every failed ledger write, hold the page.
 */
const failureLedgerHaltReason = (write: FailureLedgerWrite): string | null => {
  switch (write.type) {
    case "written":
      return null;
    case "unreplayable":
      return "Failure record has no replayable identity or input; cursor held for retry";
    case "ownership-unavailable":
      return "Failure record ownership unavailable; cursor held for retry";
    case "rejected":
      return "Failure record was not written; cursor held for retry";
    case "timeout":
      return databaseTimeoutHaltReason(write.error);
    case "transient":
      return `${write.count} failure record(s) not written; cursor held for retry`;
    default:
      write satisfies never;
      return panic(`Unhandled ledger write: ${String(write)}`);
  }
};

const RETRY_HALT_REASON = {
  [PROCESS_DECISION_RETRY_REASON.FALLBACK_IDENTITY]:
    "Fallback decision identity unavailable; cursor held for retry",
  [PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE]:
    "1 corpus write failure(s); cursor held for retry",
  [PROCESS_DECISION_RETRY_REASON.SOURCE_RAW_WRITE]:
    "1 source raw write failure(s); cursor held for retry",
  [PROCESS_DECISION_RETRY_REASON.CONTENTION]:
    "Concurrent decision reconciliation; cursor held for retry",
  [PROCESS_DECISION_RETRY_REASON.NEWER_RULE_EPOCH]:
    "Decision requires a newer text rule; cursor held for a compatible worker",
  [PROCESS_DECISION_RETRY_REASON.NEWER_PARSER_VERSION]:
    "Decision was read by a newer parser; cursor held for a compatible worker",
} as const satisfies Record<
  (typeof PROCESS_DECISION_RETRY_REASON)[keyof typeof PROCESS_DECISION_RETRY_REASON],
  string
>;

/** The halt reason a stopped batch leaves on its page. */
const batchHaltReason = (
  stop: DecisionBatchHalt,
  maxDecisions: number | undefined,
): string => {
  switch (stop.type) {
    case "retryable":
      return RETRY_HALT_REASON[stop.reason];
    case "timeout":
      return databaseTimeoutHaltReason(stop.error);
    case "transient":
      return `Transient failure; cursor held for retry: [${stop.tag}] ${stop.message.slice(0, 200)}`;
    case "insert-limit":
      // Halting (instead of breaking quietly) keeps the cursor at this page
      // so the unprocessed remainder is not skipped.
      return `Decision cap (${String(maxDecisions)}) reached`;
    case "aborted":
      return CYCLE_HALT_REASON.TIMEOUT;
    default:
      stop satisfies never;
      return panic(`Unhandled batch stop: ${String(stop)}`);
  }
};

const batchStopKind = (
  stop: Exclude<DecisionBatchHalt, { type: "insert-limit" }>,
): IngestionStopKind => {
  switch (stop.type) {
    case "retryable":
    case "timeout":
    case "transient":
      return INGESTION_STOP_KIND.INTERNAL_ERROR;
    case "aborted":
      return INGESTION_STOP_KIND.DEADLINE;
    default:
      stop satisfies never;
      return panic(`Unhandled batch stop: ${String(stop)}`);
  }
};

type FailedCycleTermination = Extract<
  IngestionCycleTermination,
  { stopKind: IngestionStopKind }
>;

const failedCycleTermination = (
  stopKind: IngestionStopKind,
  unusableAnswer?: UnusableAnswer,
): FailedCycleTermination => ({
  outcome:
    stopKind === INGESTION_STOP_KIND.DEADLINE
      ? CYCLE_OUTCOME.TIMEOUT
      : CYCLE_OUTCOME.FAILED,
  stopKind,
  ...(unusableAnswer === undefined ? {} : { unusableAnswer }),
});

type LogCycleTerminationOptions = {
  termination: Exclude<
    IngestionCycleTermination,
    { outcome: typeof CYCLE_OUTCOME.COMPLETED }
  >;
  attributes: {
    adapterKey: string;
    cursor: string;
    reason: string;
    cooldownUntil?: string | undefined;
    inserted: number;
    skipped: number;
  };
};

const logCycleTermination = ({
  termination,
  attributes,
}: LogCycleTerminationOptions): void => {
  switch (termination.outcome) {
    case CYCLE_OUTCOME.PAUSED:
      logger.info("case_law.ingestion.adapter_paused", {
        ...attributes,
        pauseReason: termination.pauseReason,
      });
      return;
    case CYCLE_OUTCOME.FAILED:
    case CYCLE_OUTCOME.TIMEOUT:
      STOP_LOGGER[termination.stopKind]("case_law.ingestion.adapter_halted", {
        ...attributes,
        stopKind: termination.stopKind,
      });
      return;
    default:
      termination satisfies never;
      panic("Unhandled ingestion termination");
  }
};

/** Why a held document still holds after its canary was or was not read. */
const canaryHoldReason = ({
  canary,
  skips,
  fallback,
}: {
  canary: DocumentCanaryOutcome | undefined;
  skips: number;
  fallback: string;
}): string => {
  if (canary?.type === "none" || skips >= MAX_DOCUMENT_CANARY_SKIPS) {
    return "no servable canary";
  }
  return fallback;
};

const publisherErrorReason = (
  message: string,
  cooldown: string | undefined,
): string =>
  cooldown === undefined || message.includes(cooldown)
    ? message
    : `${message} (cooldown until ${cooldown})`;

// CZ NS, SK ÚS and EU ECJ can meet an ordered hold after unread rows.
// Apply just the prefix first. While its reads are unsettled, retry from
// the original cursor. Once durable, nextCursor starts at the held row.
const settleablePrefix = (page: SyncPage): SyncPage => {
  if (
    page.orderedDocumentHold === undefined ||
    (page.unreadItems?.length ?? 0) === 0
  ) {
    return page;
  }
  const { orderedDocumentHold: _hold, unreadItemsHoldCursor, ...prefix } = page;
  return { ...prefix, nextCursor: unreadItemsHoldCursor ?? page.nextCursor };
};

const cursorAfterPage = (
  page: SyncPage,
  canary: DocumentCanaryOutcome | undefined,
): string | null =>
  canary?.type === "served"
    ? (page.orderedDocumentHold?.resumeCursor ?? page.nextCursor)
    : page.nextCursor;

const pageResolvedDocumentHold = (
  page: SyncPage,
  held: OrderedDocumentHoldState,
): boolean => {
  if (held.canaryPart !== undefined) {
    return (
      page.resolvedPartHold?.documentId === held.documentId &&
      page.resolvedPartHold.part === held.canaryPart
    );
  }
  return page.decisions.some(
    ({ sourceDocumentId }) => sourceDocumentId === held.documentId,
  );
};

const pageItemCount = ({
  decisions,
  supplements,
  unreadItems,
  excludedItems,
  itemBuildFailures,
  orderedDocumentHold,
}: SyncPage): number =>
  decisions.length +
  (supplements?.length ?? 0) +
  (unreadItems?.length ?? 0) +
  (excludedItems?.length ?? 0) +
  (itemBuildFailures?.length ?? 0) +
  (orderedDocumentHold === undefined ? 0 : 1);

/** One when the publisher answered a request for the page, else zero. */
const publisherAnsweredCount = ({ publisherRequest }: SyncPage): number =>
  publisherRequest === PUBLISHER_REQUEST.ANSWERED ? 1 : 0;

/** Whether a run heard from the publisher, from the pages it answered. */
const publisherCheckOf = (
  answeredPages: number,
  completeListingObserved: boolean,
): PublisherCheck => {
  if (answeredPages === 0) {
    return PUBLISHER_CHECK.NOT_ASKED_OR_FAILED;
  }
  return completeListingObserved
    ? PUBLISHER_CHECK.COMPLETE_LISTING
    : PUBLISHER_CHECK.ANSWERED;
};

const PAGE_SLOT = {
  HELD: "held",
  NOT_NEEDED: "not-needed",
  /** The cycle ended while the page waited for the slot. */
  CYCLE_ENDED: "cycle-ended",
} as const;

type PageSlot = (typeof PAGE_SLOT)[keyof typeof PAGE_SLOT];

/** A source is not crawled while its publisher hold runs. */
const publisherHeldResult = ({
  source,
  sourceLease: { publisherHeldUntilMs: heldUntilMs },
}: PipelineInput): IngestionPipelineResult | undefined =>
  heldUntilMs === undefined
    ? undefined
    : {
        outcome: PUBLISHER_HELD_OUTCOME,
        heldUntilMs,
        haltReason: null,
        inserted: 0,
        skipped: 0,
        searchVectorFailures: 0,
        s3UploadFailures: 0,
        pagesProcessed: 0,
        nextCursor: source.syncCursor,
      };

/**
 * A source row that does not meet its adapter's declared controls is not
 * crawled at all: no publisher request, no write, the cursor where it was.
 */
const sourceControlsRefusedResult = ({
  source,
  checkPublisherProceedings,
}: PipelineInput): IngestionPipelineResult | undefined => {
  const refusal = sourceControlRefusal({
    adapterKey: source.adapterKey,
    descriptor: source.descriptor ?? null,
    config: source.config ?? null,
    checkPublisherProceedings,
  });
  if (refusal === null) {
    return undefined;
  }
  logger.error("case_law.ingestion.source_controls_refused", {
    adapterKey: source.adapterKey,
    sourceId: source.id,
    refusal,
  });
  return {
    ...failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR),
    haltReason: `Source controls not met: ${refusal}`,
    inserted: 0,
    skipped: 0,
    searchVectorFailures: 0,
    s3UploadFailures: 0,
    pagesProcessed: 0,
    nextCursor: source.syncCursor,
  };
};

const enforceFreeStorageFloor = async ({
  freeStorageFloor,
  adapterKey,
  cursor,
  pagesProcessed,
  inserted,
  skipped,
}: {
  freeStorageFloor: CaseLawFreeStorageFloor | undefined;
  adapterKey: string;
  cursor: string | null;
  pagesProcessed: number;
  inserted: number;
  skipped: number;
}): Promise<string | null> => {
  if (freeStorageFloor === undefined) {
    return null;
  }
  const checked = await checkCaseLawFreeStorageFloor(freeStorageFloor);
  if (checked.type === "ok") {
    return null;
  }
  const reason = freeStorageFloorHaltMessage(checked);
  logger.error(
    checked.type === "below-floor"
      ? "case_law.ingestion.free_storage_floor_reached"
      : "case_law.ingestion.free_storage_unreadable",
    {
      adapterKey,
      cursor: cursor ?? "",
      reason,
      pagesProcessed,
      inserted,
      skipped,
    },
  );
  return reason;
};

type HaltedCycleTermination = Exclude<
  IngestionCycleTermination,
  { outcome: typeof CYCLE_OUTCOME.COMPLETED }
>;

type GuardedStepAdmission =
  | { type: "continue"; batchSize?: number | undefined }
  | {
      type: "halt";
      reason: string;
      termination: HaltedCycleTermination;
    };

const admitGuardedPipelineStep = async ({
  freeStorageFloor,
  loadGovernor,
  signal,
  adapterKey,
  cursor,
  pagesProcessed,
  inserted,
  skipped,
}: {
  freeStorageFloor: CaseLawFreeStorageFloor | undefined;
  loadGovernor: CaseLawLoadGovernor | undefined;
  signal: AbortSignal | undefined;
  adapterKey: string;
  cursor: string | null;
  pagesProcessed: number;
  inserted: number;
  skipped: number;
}): Promise<GuardedStepAdmission> => {
  const storageHalt = await enforceFreeStorageFloor({
    freeStorageFloor,
    adapterKey,
    cursor,
    pagesProcessed,
    inserted,
    skipped,
  });
  if (storageHalt !== null) {
    return {
      type: "halt",
      reason: storageHalt,
      termination: failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR),
    };
  }
  if (loadGovernor === undefined) {
    return { type: "continue" };
  }
  const admitted = await loadGovernor.admitStep(signal);
  if (Result.isError(admitted)) {
    return {
      type: "halt",
      reason: `Database load governor failed: ${admitted.error}`,
      termination: failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR),
    };
  }
  const admission = admitted.value;
  if (admission.type === "aborted") {
    return {
      type: "halt",
      reason: CYCLE_HALT_REASON.TIMEOUT,
      termination: failedCycleTermination(INGESTION_STOP_KIND.DEADLINE),
    };
  }
  if (admission.type === "hold") {
    return {
      type: "halt",
      reason: `Held by database load governor (${admission.verdict.kind})`,
      termination: {
        outcome: CYCLE_OUTCOME.PAUSED,
        pauseReason: INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD,
      },
    };
  }
  return { type: "continue", batchSize: admission.batchSize };
};

const optionalCachedFreeStorageFloor = (
  floor: CaseLawFreeStorageFloor | undefined,
): CaseLawFreeStorageFloor | undefined =>
  floor === undefined ? undefined : ensureCachedCaseLawFreeStorageFloor(floor);

const haltTerminationOf = (
  halted:
    | { termination: HaltedCycleTermination }
    | {
        stopKind: IngestionStopKind;
        unusableAnswer?: UnusableAnswer | undefined;
      },
): HaltedCycleTermination =>
  "termination" in halted
    ? halted.termination
    : failedCycleTermination(halted.stopKind, halted.unusableAnswer);

const runScopedIngestionPipeline = async ({
  source,
  sourceLease,
  checkPublisherProceedings,
  scopedDb,
  onDocumentObservation,
  cycle,
  maxPages: maxPagesOverride,
  maxDecisions,
  batchRecordLimit = CASE_LAW_INGESTION_BATCH_LIMITS.records,
  dbSlot,
  acquireBatchAdmission,
  freeStorageFloor: rawFreeStorageFloor,
  loadGovernor,
  corpus = caseLawCorpusDependencies(),
  readStoredRaw,
}: PipelineInput): Promise<IngestionPipelineResult> => {
  const freeStorageFloor = optionalCachedFreeStorageFloor(rawFreeStorageFloor);
  let governedBatchSize: number | undefined;
  const resolveSourceContract = createSourceContractResolver(scopedDb);
  const adapter = getAdapter(source.adapterKey);

  if (!adapter) {
    panic(`Unknown adapter: ${source.adapterKey}`);
  }
  const publisherServed = createPublisherServedReporter({
    lease: sourceLease,
    scopedDb,
  });
  const { readPage, heldDocuments, replayedDocuments, onlyReplayed } =
    createPublisherReadSequence(adapter.key, source.config);

  const partRetries = crawlPartRetryOwner({
    scopedDb,
    sourceId: source.id,
    sourceLease,
    revisionOf: adapter.reconciliation.revisionOf,
    revisionCompatibility: adapter.reconciliation.revisionCompatibility,
  });

  // Started here rather than passed in, so the budget the loop measures a page
  // against is the same one the abort it would get is derived from.
  const deadline = cycle === undefined ? undefined : startCycleDeadline(cycle);

  let cursor = source.syncCursor;
  /** The held page's consecutive unavailable cycles, as last stored. */
  let unavailableStreaks = loadUnavailableStreaks({
    adapterKey: adapter.key,
    config: source.config,
  });
  /** The held page's consecutive cycles on unbuilt items, as last stored. */
  let itemBuildFailureHold = loadItemBuildFailureHold({
    adapterKey: adapter.key,
    config: source.config,
  });
  let orderedHold = orderedDocumentHoldState(source.config);
  // Only crawl-origin holds participate in the adapter's publication cursor.
  const sourceConfig = source.config ?? {};
  const { [ORDERED_DOCUMENT_HOLD_KEY]: _hold, ...configWithoutHold } =
    sourceConfig;
  const publicationConfig =
    orderedHold?.origin === "reconciliation" ? configWithoutHold : sourceConfig;
  const progress: {
    escalatedListingStopKind?: IngestionStopKind;
    completeListingObserved: boolean;
    restartedWalk?: string;
  } = { completeListingObserved: false };
  let inserted = 0;
  let skipped = 0;
  let searchVectorFailures = 0;
  let s3UploadFailures = 0;
  let pagesProcessed = 0;
  let heldCheckpoint: Pick<
    Extract<
      IngestionPipelineResult,
      { outcome: typeof CYCLE_OUTCOME.COMPLETED }
    >,
    "holdCheckpoint"
  > = {};
  /** Pages the publisher answered a request for, whatever they held. */
  let publisherAnsweredPages = 0;
  /** Track recent cursors to detect parking (stagnation or ping-pong). */
  const recentCursors = new Set<string | null>();
  let haltReason: string | null = null;
  let termination: Exclude<
    IngestionCycleTermination,
    { outcome: typeof CYCLE_OUTCOME.COMPLETED }
  > = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
  let checkpointObservationOrder = source.checkpointObservationOrder;
  /**
   * Compiled polarity rules for this cycle. One read per language the cycle
   * meets, rather than one per decision; a rule edited mid-cycle lands on the
   * next one, which is the same bargain the background classifier makes.
   */
  const polarityRules: RuleCache = new Map();

  const maxPages = maxPagesOverride ?? adapter.maxSyncPages ?? MAX_SYNC_PAGES;
  const pageTimeout = adapter.pageTimeoutMs ?? ADAPTER_TIMEOUT.PAGE;

  const applyHoldCheckpoint = (
    held: NonNullable<SyncPage["holdCheckpoint"]>,
    nextCursor: string | null,
  ): void => {
    if (held.reason === undefined) {
      heldCheckpoint = {
        holdCheckpoint: { stopKind: held.stopKind, cursorBefore: cursor },
      };
    } else {
      haltReason = held.reason;
      termination = failedCycleTermination(held.stopKind);
      logCycleTermination({
        termination,
        attributes: {
          adapterKey: adapter.key,
          cursor: nextCursor ?? "",
          reason: haltReason,
          cooldownUntil: held.cooldownUntil,
          inserted,
          skipped,
        },
      });
    }
    cursor = nextCursor;
  };

  const fetchObservedPage = async (
    fetchCursor: string | null,
    pageSignal: AbortSignal,
  ) =>
    await Result.tryPromise({
      try: async () =>
        await sourceLease.beforeRemoteEffect(async () => {
          const hold = await readListingHold(adapter.key, fetchCursor);
          const blocked = hold.isErr() ? hold.error : hold.value;
          if (blocked !== null) {
            return {
              type: "fetch-error",
              error: blocked,
              stopKind: blocked.stopKind,
            } as const;
          }
          // The lease renewal this callback runs behind spends budget of its
          // own, so the page admitted a moment ago may no longer fit. This is
          // the last point before the request where that can still be read.
          if (deadline && !canStartCyclePage(deadline, pageTimeout)) {
            return { type: "budget-exhausted" } as const;
          }
          const observation: { refused?: true } = {};
          const fetch = async () =>
            await readPage(
              async () =>
                await adapter.fetchPage(
                  fetchCursor,
                  publicationConfig,
                  pageSignal,
                  {
                    onDocumentObservation,
                    checkPublisherProceedings,
                    refreshPartRetries: async (items) =>
                      await partRetries.refresh(
                        items,
                        orderedHold?.origin === "reconciliation",
                      ),
                  },
                ),
              { observation, cursor: fetchCursor },
            );
          const crawlHold =
            orderedHold?.origin === "crawl" ? orderedHold : undefined;
          const crawlPart = crawlHold?.canaryPart;
          const fetched = await Result.tryPromise({
            try: async () =>
              crawlPart === undefined || crawlHold === undefined
                ? await withPublisherPartSource(scopedDb, source.id, fetch)
                : await withPublisherPartProbe(
                    scopedDb,
                    source.id,
                    { part: crawlPart, documentId: crawlHold.documentId },
                    fetch,
                  ),
            catch: (cause) => ({
              error: new AdapterFetchError({
                message: cause instanceof Error ? cause.message : String(cause),
                adapterKey: adapter.key,
                cursor: fetchCursor,
                cause,
              }),
              stopKind: pageSignal.aborted
                ? INGESTION_STOP_KIND.DEADLINE
                : ingestionStopKindOf(cause, "adapter"),
            }),
          });
          // A failed fetch is graded when it settles. One that settled before
          // our page or cycle signal fired is the publisher's (or the
          // adapter's) own failure and keeps its grade, even if the lease
          // renewal behind this callback is then held until the signal fires.
          // Only a fetch that settled after the signal is a deadline.
          if (Result.isError(fetched)) {
            return {
              ...fetched.error,
              type: "fetch-error",
            } as const;
          }
          const pageResult = fetched.value;
          if (Result.isError(pageResult)) {
            return {
              error: pageResult.error,
              stopKind: pageSignal.aborted
                ? INGESTION_STOP_KIND.DEADLINE
                : pageResult.error.stopKind,
              type: "fetch-error",
            } as const;
          }
          return {
            observationOrder: await allocateSourceObservationOrder({
              leaseToken: sourceLease.leaseToken,
              scopedDb,
              sourceId: source.id,
            }),
            refused: observation.refused,
            ordered: pageResult.value.orderedDocumentHold !== undefined,
            page: settleablePrefix(pageResult.value),
            type: "fetched",
          } as const;
        }),
      catch: (cause) => cause,
    });

  const cycleTimeoutHalt = () => {
    logger.warn("case_law.ingestion.cycle_timeout", {
      adapterKey: adapter.key,
      cursor: cursor ?? "",
      pagesProcessed,
      inserted,
      skipped,
      remainingMs: deadline ? Math.round(remainingCycleMs(deadline)) : 0,
      pageTimeoutMs: pageTimeout,
    });
    return {
      type: "halt",
      reason: CYCLE_HALT_REASON.TIMEOUT,
      stopKind: INGESTION_STOP_KIND.DEADLINE,
      unusableAnswer: undefined,
    } as const;
  };

  const admitGuardedStep = async (): Promise<GuardedStepAdmission> =>
    await admitGuardedPipelineStep({
      freeStorageFloor,
      loadGovernor,
      signal: deadline?.signal,
      adapterKey: adapter.key,
      cursor,
      pagesProcessed,
      inserted,
      skipped,
    });

  const fetchNextObservedPage = async () => {
    const guarded = await admitGuardedStep();
    if (guarded.type === "halt") {
      return guarded;
    }
    governedBatchSize = guarded.batchSize ?? governedBatchSize;
    // Starting a page the remaining budget cannot cover buys nothing: the
    // cycle deadline aborts it mid-flight, its work is discarded and the
    // cycle is reported as an adapter failure instead of a timeout. Stop on
    // the last completed page, which is where the cursor already stands, and
    // spend no lease renewal on the attempt.
    if (deadline && !canStartCyclePage(deadline, pageTimeout)) {
      return cycleTimeoutHalt();
    }
    const pageSignal = deadline
      ? AbortSignal.any([deadline.signal, AbortSignal.timeout(pageTimeout)])
      : AbortSignal.timeout(pageTimeout);
    recentCursors.add(cursor);
    const observedPageResult = await fetchObservedPage(cursor, pageSignal);
    if (Result.isError(observedPageResult)) {
      if (observedPageResult.error instanceof TimeoutError) {
        return {
          type: "halt",
          reason: databaseTimeoutHaltReason(observedPageResult.error),
          stopKind: INGESTION_STOP_KIND.INTERNAL_ERROR,
        } as const;
      }
      if (observedPageResult.error instanceof Error) {
        throw observedPageResult.error;
      }
      throw new ConcurrentModificationError({
        message: "Case-law source observation failed",
      });
    }
    if (observedPageResult.value.type === "budget-exhausted") {
      return cycleTimeoutHalt();
    }
    if (observedPageResult.value.type === "fetch-error") {
      // Expected operational failure: record one halt in the event/log path;
      // the runner, rather than every attempt, captures sustained stalls.
      const { error, stopKind: pageStopKind } = observedPageResult.value;
      const reason = publisherErrorReason(
        `Page fetch failed: ${error.message}`,
        cooldownOf(error),
      );
      if (
        pageStopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
        !onlyReplayed()
      ) {
        await extendPublisherRefusalHold({
          documents: heldDocuments(),
          error,
          lease: sourceLease,
          minimumHoldMs: adapter.reconciliation.publisherRefusalHoldMs,
          scopedDb,
        });
      }
      STOP_LOGGER[pageStopKind](
        "case_law.ingestion.adapter_halted",
        sanitizeErrorAttributesForOutput({
          adapterKey: adapter.key,
          cursor: cursor ?? "",
          httpStatus: String(error.httpStatus ?? ""),
          cooldownUntil: cooldownOf(error),
          reason,
          stopKind: pageStopKind,
          inserted,
          skipped,
        }),
      );
      return {
        type: "halt",
        reason,
        stopKind: pageStopKind,
        unusableAnswer: unusableAnswerStop(
          pageStopKind,
          observedPageResult.value.error,
        ),
      } as const;
    }
    if (
      !observedPageResult.value.refused &&
      observedPageResult.value.page.publisherRequest ===
        PUBLISHER_REQUEST.ANSWERED
    ) {
      await publisherServed();
    }
    return observedPageResult.value;
  };

  /**
   * Write a page's supplement failures in one insert. Returns a halt reason
   * when the write meets a timeout or a transient database condition.
   */
  const flushIngestionFailures = async (
    failures: readonly IngestionFailureRow[],
  ): Promise<string | null> =>
    failureLedgerHaltReason(
      await recordIngestionFailures({
        scopedDb,
        failures,
        adapterKey: adapter.key,
      }),
    );

  const reparseStoredRaw = adapter.reparseStoredRaw;
  const nextObservationOrder = async (): Promise<bigint> => {
    await sourceLease.beforeDatabaseMark();
    return await allocateSourceObservationOrder({
      leaseToken: sourceLease.leaseToken,
      scopedDb,
      sourceId: source.id,
    });
  };

  /**
   * Acquire the DB slot before processing a page's items (DB-heavy: insert,
   * search index, citation extraction).
   *
   * A page with no decisions never touches the slot: it has no DB
   * work, and acquiring anyway let a cycle-timeout abort land in
   * the gap between the fetch returning and the acquire — breaking
   * out before the cursor advance below ever ran, silently
   * discarding the forward progress the fetch had already made and
   * pinning the adapter to the same cursor on every later cycle.
   */
  const acquirePageSlot = async (page: SyncPage): Promise<PageSlot> => {
    if (!dbSlot || pageItemCount(page) === 0) {
      return PAGE_SLOT.NOT_NEEDED;
    }
    try {
      await dbSlot.acquire(deadline?.signal);
      return PAGE_SLOT.HELD;
    } catch (error) {
      if (deadline?.signal.aborted) {
        return PAGE_SLOT.CYCLE_ENDED;
      }
      throw error;
    }
  };

  const persistDocumentHold = async (
    nextHold: OrderedDocumentHoldState | null,
    recovery?: {
      held: OrderedDocumentHoldState;
      proof: "stored-canary" | "held-part";
    },
  ): Promise<string | null> => {
    if (
      orderedHold?.origin === "reconciliation" &&
      nextHold?.origin !== "reconciliation" &&
      recovery === undefined
    ) {
      return null;
    }
    if (nextHold === null && orderedHold === undefined) {
      return null;
    }
    const current = orderedHold;
    const same =
      current !== undefined &&
      nextHold !== null &&
      current.documentId === nextHold.documentId &&
      current.canaryPart === nextHold.canaryPart &&
      current.origin === nextHold.origin;
    const state =
      nextHold?.canaryPart !== undefined
        ? {
            ...nextHold,
            partWaitKey: same
              ? publisherPartHoldKey(current)
              : `${sourceLease.leaseToken}|${nextHold.documentId}|${nextHold.canaryPart}`,
          }
        : nextHold;
    await sourceLease.beforeDatabaseMark();
    const result = await scopedDb(async (tx) => {
      const changed = await writeOrderedDocumentHold({
        scopedDb: async (run) => await run(tx),
        sourceId: source.id,
        leaseToken: sourceLease.leaseToken,
        state,
      });
      const releasedHold = recovery?.held;
      if (
        changed &&
        recovery?.proof === "stored-canary" &&
        releasedHold?.canaryPart !== undefined
      ) {
        const identityKey = listingIdentityKey({
          type: "document",
          sourceDocumentId: releasedHold.documentId,
        });
        if (identityKey !== null) {
          const terminal = await recordReconciliationCanaryProofTx({
            tx,
            sourceId: source.id,
            identityKey,
            part: releasedHold.canaryPart,
            partProbeRevision: releasedHold.partProbeRevision,
            now: new Date(),
          });
          return { changed, terminal };
        }
      }
      return { changed };
    });
    if (!result.changed) {
      termination = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
      return "Source ingestion lease was lost; cursor held for retry";
    }
    if (result.terminal !== undefined) {
      reportReconciliationItemTerminal(result.terminal);
    }
    orderedHold = state ?? undefined;
    return null;
  };

  const readStoredHoldCanary = async (
    state: OrderedDocumentHoldState,
  ): Promise<DocumentCanaryOutcome> => {
    const timeout = AbortSignal.timeout(pageTimeout);
    return await readDocumentCanary({
      adapterKey: adapter.key,
      scopedDb,
      corpus,
      sourceId: source.id,
      leaseToken: sourceLease.leaseToken,
      state,
      buildDecision: adapter.reconciliation.buildDecision,
      requiredPart: state.canaryPart,
      identityOfStoredListing: adapter.reconciliation.identityOfStoredListing,
      withRemoteEffect: sourceLease.beforeRemoteEffect,
      signal:
        deadline === undefined
          ? timeout
          : AbortSignal.any([deadline.signal, timeout]),
      cycleSignal: deadline?.signal,
      readStoredRaw,
    });
  };

  const inspectDocumentCanary = async (page: SyncPage) => {
    const held = page.orderedDocumentHold;
    return held?.resumeCursor !== undefined &&
      mayReadDocumentCanary(
        held.state,
        Temporal.Now.instant().epochMilliseconds,
      )
      ? await readStoredHoldCanary(held.state)
      : undefined;
  };

  const stateAfterCanary = (
    hold: OrderedDocumentHoldState,
    canary: DocumentCanaryOutcome | undefined,
  ): OrderedDocumentHoldState => {
    if (canary === undefined) {
      return hold;
    }
    if (canary.historicalPartAbsences.length !== 0) {
      logger.info("case_law.ingestion.canary_historical_part_absent", {
        sourceId: source.id,
        part: hold.canaryPart,
        skipped: canary.historicalPartAbsences.length,
      });
    }
    if (canary.historicalNonEnvelopes !== undefined) {
      logger.info("case_law.ingestion.canary_historical_raw_not_enveloped", {
        sourceId: source.id,
        part: hold.canaryPart,
        skipped: canary.historicalNonEnvelopes.length,
      });
    }
    const skippedCanaries = [...canary.retained, ...canary.skipped];
    return {
      ...hold,
      canaryAttempted:
        hold.canaryPart === undefined
          ? canary.type !== "skip-limit"
          : canary.type === "served" || canary.type === "unavailable",
      ...(hold.canaryPart === undefined ||
      skippedCanaries.length > 0 ||
      hold.skippedCanaries !== undefined
        ? { skippedCanaries }
        : {}),
    };
  };

  const probeReconciliationOriginHold = async (): Promise<string | null> => {
    if (orderedHold?.origin !== "reconciliation") {
      return null;
    }
    const held = orderedHold;
    const now = Temporal.Now.instant().epochMilliseconds;
    if (!mayReadDocumentCanary(held, now)) {
      return null;
    }
    // Reserve the recovery window under the source lease before sending.
    const scheduled: OrderedDocumentHoldState = {
      ...held,
      nextCanaryAt: new Date(
        now + RECONCILIATION_RETRY_DELAYS_MS[1],
      ).toISOString(),
    };
    const reservationFailure = await persistDocumentHold(scheduled);
    if (reservationFailure !== null) {
      return reservationFailure;
    }
    const canary = await readStoredHoldCanary(held);
    const noEligibleCanary = canary.type === "none";
    const directly = noEligibleCanary && canary.skipped.length === 0;
    const direct = directly
      ? await sourceLease.beforeRemoteEffect(
          async () =>
            await probeHeldCanaryPart({
              adapterKey: adapter.key,
              scopedDb,
              sourceId: source.id,
              state: held,
              signal: AbortSignal.timeout(pageTimeout),
            }),
        )
      : undefined;
    if (direct !== undefined) {
      logger.info("case_law.ingestion.held_part_probe", {
        sourceId: source.id,
        part: held.canaryPart,
        outcome: direct.type,
        nextCanaryAt: scheduled.nextCanaryAt,
      });
    }
    // A definitive answer releases the surface. The due reconciliation row
    // is still responsible for settling the stored decision.
    if (direct?.type === "served" || direct?.type === "absent") {
      return await persistDocumentHold(null, { held, proof: "held-part" });
    }
    if (canary.type === "served") {
      return await persistDocumentHold(null, { held, proof: "stored-canary" });
    }
    const {
      recoveryProbe: _recoveryProbe,
      recoveryProbeOutcome: _recoveryProbeOutcome,
      ...next
    } = stateAfterCanary(scheduled, canary);
    const directCooldown =
      direct?.type === "refused" && direct.error !== undefined
        ? cooldownOf(direct.error)
        : undefined;
    return await persistDocumentHold({
      ...next,
      ...(noEligibleCanary ? { recoveryProbe: "held-part" as const } : {}),
      ...(direct === undefined ? {} : { recoveryProbeOutcome: direct.type }),
      ...(directCooldown === undefined
        ? {}
        : { marker: { ...next.marker, cooldownUntil: directCooldown } }),
    });
  };

  const recordPagePartRetry = async (
    page: SyncPage,
    observedAt: Date,
    isolatedPart?: CanaryPublisherPart,
  ): Promise<string | null> => {
    if (page.deferredParts === undefined) {
      return null;
    }
    const heldDocumentId = page.orderedDocumentHold?.state.documentId;
    const heldIdentity =
      heldDocumentId === undefined
        ? null
        : listingIdentityKey({
            type: "document",
            sourceDocumentId: heldDocumentId,
          });
    const recorded = await partRetries.recordPage({
      parts: page.deferredParts,
      observedAt,
      heldIdentity,
      isolatedPart,
    });
    if (recorded) {
      return null;
    }
    termination = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
    return "Deferred part retry could not be recorded; cursor held for retry";
  };

  const persistInterruptedCanary = async (
    { orderedDocumentHold: held }: SyncPage,
    canary: DocumentCanaryOutcome | undefined,
  ): Promise<string | null> =>
    held === undefined || canary === undefined
      ? null
      : await persistDocumentHold(stateAfterCanary(held.state, canary));

  const settleOrderedDocumentHold = async ({
    page,
    observation,
    canary,
  }: {
    page: SyncPage;
    observation: { order: bigint; observedAt: Date };
    canary: DocumentCanaryOutcome | undefined;
  }): Promise<string | null> => {
    const held = page.orderedDocumentHold;
    if (held === undefined) {
      return await persistDocumentHold(null);
    }
    cursor = page.unreadItemsHoldCursor ?? cursor;
    const state = stateAfterCanary(held.state, canary);
    if (canary?.type === "served") {
      const failures = s3UploadFailures;
      const halted = await applyPageDecisions({
        decisions: [withStoredReadOutcome(held.listing, held.state.marker)],
        observation,
        requireStoredDecisions: true,
      });
      if (halted !== null) {
        return (await persistDocumentHold(state)) ?? halted;
      }
      if (s3UploadFailures === failures) {
        const partRetryFailure = await recordPagePartRetry(
          page,
          observation.observedAt,
          held.state.canaryPart,
        );
        if (partRetryFailure !== null) {
          return partRetryFailure;
        }
        const failed = await persistDocumentHold(null);
        if (
          failed === null &&
          pagesProcessed === 0 &&
          page.decisions.length === 0
        ) {
          progress.escalatedListingStopKind = held.state.marker.stopKind;
        }
        return failed;
      }
      termination = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
      return (
        (await persistDocumentHold(state)) ??
        "Could not store the held listing; cursor held for retry"
      );
    }

    const partRetryFailure = await recordPagePartRetry(
      page,
      observation.observedAt,
    );
    if (partRetryFailure !== null) {
      return partRetryFailure;
    }
    const persistFailed = await persistDocumentHold(state);
    if (persistFailed !== null) {
      return persistFailed;
    }
    if (canary?.type === "read-timed-out") {
      termination = failedCycleTermination(INGESTION_STOP_KIND.DEADLINE);
      return `Listed document ${state.documentId} held: canary read timed out before the publisher request`;
    }
    const { marker } = state;
    const failure =
      canary?.type === "unavailable" && canary.reason === "publisher"
        ? canary.error
        : undefined;
    if (
      canary?.type === "unavailable" &&
      canary.reason === "stored-copy-unreadable"
    ) {
      // A stored copy failed, not the publisher: no answer was read, so the
      // stop names neither the held answer's kind nor a publisher cooldown.
      termination = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
      return `Listed document ${state.documentId} held: stored canary ${canary.copy} unreadable`;
    }
    termination =
      failure === undefined
        ? failedCycleTermination(marker.stopKind, heldAnswerStop(marker))
        : failedCycleTermination(
            failure.stopKind,
            unusableAnswerStop(failure.stopKind, failure),
          );
    const cooldown =
      failure === undefined ? marker.cooldownUntil : cooldownOf(failure);
    return heldDocumentReason(
      state,
      publisherErrorReason(
        canaryHoldReason({
          canary,
          skips: state.skippedCanaries?.length ?? 0,
          fallback: failure?.message ?? marker.reason,
        }),
        cooldown,
      ),
    );
  };

  /**
   * Apply a page's decisions in admitted parts, each settled before the
   * next starts. Every part carries the page's one observation; the first
   * that stops ends the page with its halt reason, and the cursor holds.
   *
   * The crawl reads a part's stop and its ledger write, not each record's
   * settlement: a record the ledger holds is stepped over, whether it was
   * rejected or met a transient database condition, and the reconciliation
   * lists it again. An unsettled payload holds the cursor through the page's
   * write-failure count.
   */
  const applyPageDecisions = async ({
    decisions,
    observation,
    requireStoredDecisions = false,
  }: {
    requireStoredDecisions?: boolean;
    decisions: SyncPage["decisions"];
    observation: { order: bigint; observedAt: Date };
  }): Promise<string | null> => {
    const effectiveBatchRecordLimit =
      governedBatchSize === undefined
        ? batchRecordLimit
        : Math.min(batchRecordLimit, governedBatchSize);
    for (const batch of admitPageDecisions(
      decisions,
      effectiveBatchRecordLimit,
    )) {
      const guarded = await admitGuardedStep();
      if (guarded.type === "halt") {
        termination = guarded.termination;
        return guarded.reason;
      }
      governedBatchSize = guarded.batchSize ?? governedBatchSize;
      if (
        deadline?.signal.aborted ||
        (await acquireBatchAdmission?.()) === "paused"
      ) {
        termination = failedCycleTermination(INGESTION_STOP_KIND.DEADLINE);
        return CYCLE_HALT_REASON.TIMEOUT;
      }
      if (batch.admission === DECISION_ADMISSION.OVERSIZED_RECORD) {
        // A page's records are applied whatever their size; one over the
        // byte bound goes alone, and is reported.
        logger.warn("case_law.ingestion.oversized_record", {
          adapterKey: adapter.key,
          caseNumber: (
            batch.decisions.at(0) ??
            panic("An admitted page batch contains a decision")
          ).caseNumber,
          cursor: cursor ?? "",
          encodedBytes: batch.encodedBytes,
          limitBytes: CASE_LAW_INGESTION_BATCH_LIMITS.encodedBytes,
        });
      }
      const batchT0 = performance.now();
      // db-await-in-loop: one admitted part at a time, each settled before the next, ordered per observation
      const applied = await applyDecisionBatch(
        {
          batch,
          sourceId: source.id,
          scopedDb,
          observation,
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          corpus,
          polarityRules,
          context: { adapterKey: adapter.key, cursor },
          signal: deadline?.signal,
          insertLimit:
            maxDecisions === undefined ? undefined : maxDecisions - inserted,
        },
        resolveSourceContract,
      );
      loadGovernor?.recordBatchDuration(
        Math.max(1, Math.round(performance.now() - batchT0)),
      );
      inserted += applied.inserted;
      skipped += applied.skipped;
      searchVectorFailures += applied.searchVectorFailures;
      s3UploadFailures += applied.corpusWriteFailures;
      // A reason the batch stopped for wins over the ledger write's own.
      const batchHalt =
        (applied.halt === null
          ? null
          : batchHaltReason(applied.halt, maxDecisions)) ??
        failureLedgerHaltReason(applied.failureLedger);
      if (batchHalt !== null) {
        if (applied.halt?.type === "insert-limit") {
          if (
            applied.failureLedger.type === "written" &&
            applied.corpusWriteFailures === 0
          ) {
            termination = {
              outcome: CYCLE_OUTCOME.PAUSED,
              pauseReason: INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
            };
            return batchHalt;
          }
          termination = failedCycleTermination(
            INGESTION_STOP_KIND.INTERNAL_ERROR,
          );
          return (
            failureLedgerHaltReason(applied.failureLedger) ??
            "Decision allowance reached before all processed inputs were durable"
          );
        }
        termination = failedCycleTermination(
          applied.halt === null
            ? INGESTION_STOP_KIND.INTERNAL_ERROR
            : batchStopKind(applied.halt),
        );
        return batchHalt;
      }
      if (
        requireStoredDecisions &&
        (applied.settlements.length !== batch.batchRecords.length ||
          applied.settlements.some(({ type }) => type === "unsettled"))
      ) {
        termination = failedCycleTermination(INGESTION_STOP_KIND.ADAPTER_ERROR);
        return "The held listing was not stored; cursor held for retry";
      }
    }
    return null;
  };

  /**
   * Place a page's supplements, one at a time, unless the page already
   * halted. Returns the page's halt reason: the one it came with, or one
   * naming a supplement that could not be placed, so the cursor holds and the
   * page is read again.
   */
  const placePageSupplements = async ({
    supplements,
    halted,
    observation,
  }: {
    supplements: SyncPage["supplements"];
    halted: string | null;
    observation: { order: bigint; observedAt: Date };
  }): Promise<string | null> => {
    if (halted !== null || supplements === undefined) {
      return halted;
    }
    if (reparseStoredRaw === undefined) {
      return panic(
        `Adapter ${adapter.key} emits supplements but cannot rebuild the judgments they join`,
      );
    }
    const failures: IngestionFailureRow[] = [];
    let guardHalt: string | null = null;
    for (const supplement of supplements) {
      const guarded = await admitGuardedStep();
      if (guarded.type === "halt") {
        termination = guarded.termination;
        guardHalt = guarded.reason;
        break;
      }
      const placed = (
        await Result.tryPromise({
          try: async () =>
            // db-await-in-loop: each supplement locks its docket and may rewrite its judgment, ordered per observation
            await processSupplement(
              {
                supplement,
                sourceId: source.id,
                scopedDb,
                observedAt: new Date(),
                nextObservationOrder,
                reparseStoredRaw,
                readStoredRaw:
                  readStoredRaw === undefined
                    ? undefined
                    : async (key) => await readStoredRaw(key),
                corpus,
                polarityRules,
              },
              resolveSourceContract,
            ),
          catch: (cause) => cause,
        })
      ).andThen((outcome) => outcome);
      if (Result.isError(placed)) {
        // As a decision's failure is: recorded and stepped over, so one
        // poison supplement cannot pin the source. It is not lost: nothing
        // holds its identity, so the reconciliation lists it again.
        const { error } = placed;
        const { document } = supplement;
        logger.error("case_law.ingestion.supplement_failed", {
          adapterKey: adapter.key,
          caseNumber: document.caseNumber,
          sourceDocumentId: document.sourceDocumentId,
          ...errorSystemFields(error),
          ...pgErrorFields(error),
          "error.detail": wrappedErrorDetail(error),
        });
        captureError(
          error,
          handlerErrorContext("ingestion.placePageSupplements", {
            adapterKey: adapter.key,
            step: "runIngestionPipeline.processSupplement",
          }),
        );
        if (error instanceof TimeoutError) {
          await flushIngestionFailures(failures);
          return databaseTimeoutHaltReason(error);
        }
        const captured = captureFailureEvidence({
          record: { type: "supplement", supplement },
          observation,
        });
        failures.push({
          provisionalDecisionId:
            error instanceof RawSourceRecordError
              ? error.provisionalDecisionId
              : undefined,
          sourceId: source.id,
          caseNumber: document.caseNumber,
          language: document.language,
          errorType: errorTag(error).slice(0, 128),
          errorMessage: wrappedErrorDetail(error).slice(0, 2048),
          cursor,
          ...ingestionFailureRecordIdentity({
            sourceDocumentId: document.sourceDocumentId,
            replayEvidence: Result.isOk(captured) ? captured.value : undefined,
          }),
          ...(Result.isOk(captured) ? { replayEvidence: captured.value } : {}),
        });
        continue;
      }
      const placedOutcome = placed.value;
      switch (placedOutcome.status) {
        case PROCESS_DECISION_STATUS.COMPLETE:
          break;
        case PROCESS_DECISION_STATUS.RETRYABLE:
          await flushIngestionFailures(failures);
          return `Supplement ${supplement.document.sourceDocumentId} not placed (${placedOutcome.reason}); cursor held for retry`;
        case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT:
          failures.push({
            sourceId: source.id,
            caseNumber: supplement.document.caseNumber,
            language: supplement.document.language,
            errorType: "IDENTITY_CONFLICT",
            errorMessage: (placedOutcome.retired
              ? `Supplement ${supplement.document.sourceDocumentId} judgment is retired into an alias`
              : `Supplement ${supplement.document.sourceDocumentId} judgment has an identity conflict on ${placedOutcome.sourceDocumentId}`
            ).slice(0, 2048),
            cursor,
            ...ingestionFailureRecordIdentity({
              sourceDocumentId: supplement.document.sourceDocumentId,
            }),
          });
          break;
        default:
          placedOutcome satisfies never;
          return panic("Unhandled supplement placement status");
      }
    }
    const flushHalt = await flushIngestionFailures(failures);
    return guardHalt ?? flushHalt;
  };

  /**
   * Settle a page's unread items once everything else on it is settled.
   * Items whose read stays unavailable hold the cursor until their bound is
   * spent; refusals and spent items are stored typed. The counts are written
   * only from a cycle in which nothing else held the page, so a cycle that
   * failed for another reason does not count against an item.
   */
  const settlePageUnreadItems = async ({
    unreadItems,
    holdCursor,
    observation,
  }: {
    unreadItems: SyncPage["unreadItems"];
    holdCursor: SyncPage["unreadItemsHoldCursor"];
    observation: { order: bigint; observedAt: Date };
  }): Promise<string | null> => {
    if (
      unreadItems === undefined &&
      Object.keys(unavailableStreaks).length === 0
    ) {
      return null;
    }
    const plan = planUnreadItems(unreadItems, unavailableStreaks);
    if (plan.terminal.length > 0) {
      const s3FailuresBefore = s3UploadFailures;
      const halted = await applyPageDecisions({
        decisions: plan.terminal,
        observation,
      });
      if (halted !== null) {
        return halted;
      }
      if (s3UploadFailures > s3FailuresBefore) {
        // The page's corpus-write hold reports this cycle; the counts stay.
        return null;
      }
    }
    if (!sameStreaks(plan.streaks, unavailableStreaks)) {
      await sourceLease.beforeDatabaseMark();
      const written = await writeUnavailableStreaks({
        scopedDb,
        sourceId: source.id,
        leaseToken: sourceLease.leaseToken,
        streaks: plan.streaks,
      });
      if (!written) {
        termination = failedCycleTermination(
          INGESTION_STOP_KIND.INTERNAL_ERROR,
        );
        return "Source ingestion lease was lost; cursor held for retry";
      }
      unavailableStreaks = plan.streaks;
    }
    if (plan.holding === 0) {
      if (plan.terminal.length > 0) {
        logger.warn("case_law.ingestion.unread_items_stored", {
          adapterKey: adapter.key,
          cursor: cursor ?? "",
          stored: plan.terminal.length,
        });
      }
      return null;
    }
    if (holdCursor !== undefined) {
      cursor = holdCursor;
    }
    termination = failedCycleTermination(
      INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
    );
    return `${plan.holding} listed item(s) unavailable for fewer than ${UNAVAILABLE_CYCLES_BEFORE_MARKING} consecutive cycles; cursor held for retry`;
  };

  /**
   * Retire the page's deliberately excluded items with their reason, in one
   * fenced transaction. A row this cannot retire (a newer listing revision
   * already tracks it, or the lease moved on) is left to the reconciliation
   * walk, which retires it on the same rule; it never holds the page.
   */
  const retireExcludedItems = async (
    excludedItems: NonNullable<SyncPage["excludedItems"]>,
    observation: { order: bigint; observedAt: Date },
  ): Promise<void> => {
    await sourceLease.beforeDatabaseMark();
    const retired = await retireReconciliationItems(scopedDb, {
      sourceId: source.id,
      leaseToken: sourceLease.leaseToken,
      revisionOf: adapter.reconciliation.revisionOf,
      revisionCompatibility: adapter.reconciliation.revisionCompatibility,
      items: excludedItems.map((item) => ({
        slice: item.slice,
        identityKey: item.identityKey,
        payload: item.payload,
        errorTag: listingExclusionErrorTag(item),
      })),
      now: observation.observedAt,
      listingObservedAt: observation.observedAt,
    });
    const unretired = new Set(
      retired.outcome === "recorded"
        ? retired.superseded
        : excludedItems.map(({ identityKey }) => identityKey),
    );
    for (const item of excludedItems) {
      if (unretired.has(item.identityKey)) {
        logger.warn("case_law.ingestion.excluded_item_not_retired", {
          adapterKey: adapter.key,
          cursor: cursor ?? "",
          identityKey: item.identityKey,
          reason: item.reason,
        });
      }
    }
  };

  const storeItemBuildFailureHold = async (
    next: ItemBuildFailureHold | null,
  ): Promise<string | null> => {
    if (
      next?.sourceCursor === itemBuildFailureHold?.sourceCursor &&
      next?.cycles === itemBuildFailureHold?.cycles
    ) {
      return null;
    }
    await sourceLease.beforeDatabaseMark();
    const written = await writeItemBuildFailureHold({
      scopedDb,
      sourceId: source.id,
      leaseToken: sourceLease.leaseToken,
      hold: next,
    });
    if (!written) {
      termination = failedCycleTermination(INGESTION_STOP_KIND.INTERNAL_ERROR);
      return "Source ingestion lease was lost; cursor held for retry";
    }
    itemBuildFailureHold = next;
    return null;
  };

  /**
   * Hold the cursor on items the page could not build, for a bounded number
   * of consecutive cycles; then record each in the failure ledger and let the
   * page advance. Reached only from a cycle in which nothing else held the
   * page, so another failure does not count against the items.
   */
  const settleItemBuildFailures = async (
    page: SyncPage,
    observation: { order: bigint; observedAt: Date },
    identity: ReturnType<typeof planIdentityFailures>,
  ): Promise<string | null> => {
    if (identity.stop) {
      termination = failedCycleTermination(
        INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE,
      );
      return "Consecutive unverified publisher details reached the identity limit";
    }
    const unsettled = [
      ...unsettledItemBuildFailures(page),
      ...identity.unsettled,
    ];
    const plan = planItemBuildFailureHold({
      unsettled,
      prior: itemBuildFailureHold,
      cursor,
    });
    switch (plan.type) {
      case "settled":
        return await storeItemBuildFailureHold(null);
      case "hold": {
        const stored = await storeItemBuildFailureHold(plan.hold);
        if (stored !== null) {
          return stored;
        }
        termination = failedCycleTermination(INGESTION_STOP_KIND.ADAPTER_ERROR);
        return `${String(unsettled.length)} listed item(s) not built for ${String(plan.hold.cycles)} of ${String(UNAVAILABLE_CYCLES_BEFORE_MARKING)} consecutive cycles; cursor held for retry`;
      }
      case "advance": {
        if (identity.held.length > 0) {
          const halted = await applyPageDecisions({
            decisions: identity.held,
            observation,
          });
          if (halted !== null) {
            return halted;
          }
        }
        // Before the cursor moves: an unread item no row names is recovered
        // by the walk of its slices, so a mark that fails ends the cycle
        // with the cursor where it was. A mark is only ever a re-walk owed,
        // so one written past a lost lease costs a walk, never a row.
        const [firstSlice, ...moreSlices] = rewalkSlicesOf(
          plan.failures,
          adapter.reconciliation,
          observation.observedAt,
        );
        if (firstSlice !== undefined) {
          await sourceLease.beforeDatabaseMark();
          await recordSliceUnfinished(scopedDb, {
            sourceId: source.id,
            slices: [firstSlice, ...moreSlices],
          });
        }
        const recorded = await flushIngestionFailures(
          advancedItemFailureRows({
            sourceId: source.id,
            adapterKey: adapter.key,
            cursor,
            cycles: plan.cycles,
            failures: plan.failures,
            observation,
          }),
        );
        if (recorded !== null) {
          return recorded;
        }
        for (const failure of plan.failures) {
          logger.warn("case_law.ingestion.item_build_failure_advanced", {
            adapterKey: adapter.key,
            cursor: cursor ?? "",
            kind: failure.kind,
            reference: failure.reference ?? "",
            cycles: plan.cycles,
          });
        }
        // Kept at its bound, not cleared: if a later hold keeps this page,
        // the next cycle records the items again and passes on, instead of
        // counting them from one. The hold ends when the page settles or
        // the cursor moves.
        return await storeItemBuildFailureHold({
          sourceCursor: cursor,
          cycles: plan.cycles,
        });
      }
      default:
        plan satisfies never;
        return panic(`Unhandled item build failure plan: ${String(plan)}`);
    }
  };

  /**
   * Apply a page's decisions, place its supplements, then settle its unread
   * items. A page with failed corpus writes stops before the unread items:
   * the cycle is held for those writes and does not count against an item.
   */
  const applyPage = async ({
    identity,
    page,
    observation,
    canary,
  }: {
    page: SyncPage;
    identity: ReturnType<typeof planIdentityFailures>;
    observation: { order: bigint; observedAt: Date };
    canary: DocumentCanaryOutcome | undefined;
  }): Promise<string | null> => {
    const s3FailuresBefore = s3UploadFailures;
    const halted = await applyPageDecisions({
      decisions: identity.ready,
      observation,
    });
    // After the page's packs are flushed, so a judgment written on this page
    // is settled before its supplement writes it again, and before the
    // cursor moves, so a supplement that could not be placed holds it.
    const placed = await placePageSupplements({
      supplements: page.supplements,
      halted,
      observation,
    });
    if (placed !== null || s3UploadFailures > s3FailuresBefore) {
      if (placed === CYCLE_HALT_REASON.TIMEOUT) {
        return (await persistInterruptedCanary(page, canary)) ?? placed;
      }
      return placed;
    }
    // An empty list opens no store transaction.
    if (page.excludedItems !== undefined && page.excludedItems.length > 0) {
      await retireExcludedItems(page.excludedItems, observation);
    }
    const unbuilt = await settleItemBuildFailures(page, observation, identity);
    if (unbuilt !== null) {
      return unbuilt;
    }
    if (page.orderedDocumentHold !== undefined) {
      return await settleOrderedDocumentHold({ page, observation, canary });
    }
    const partRetryFailure = await recordPagePartRetry(
      page,
      observation.observedAt,
    );
    if (partRetryFailure !== null) {
      return partRetryFailure;
    }
    if (
      orderedHold !== undefined &&
      pageResolvedDocumentHold(page, orderedHold)
    ) {
      const cleared = await persistDocumentHold(null);
      if (cleared !== null) {
        return cleared;
      }
    }
    return await settlePageUnreadItems({
      unreadItems: page.unreadItems,
      holdCursor: page.unreadItemsHoldCursor,
      observation,
    });
  };

  type ObservedPage = Exclude<
    Awaited<ReturnType<typeof fetchNextObservedPage>>,
    { type: "halt" }
  >;
  const applyObservedPage = async (
    { observationOrder, page }: ObservedPage,
    canary?: DocumentCanaryOutcome,
  ): Promise<boolean> => {
    // Order the observation after the source response exists. A request-start
    // token can invert two overlapping responses and make an older payload
    // dominate a newer one. The source lease prevents those fetches from
    // overlapping; this durable token orders the resulting database writes.
    checkpointObservationOrder = observationOrder;
    publisherAnsweredPages += publisherAnsweredCount(page);
    const observedAt = new Date();

    // Released before the next page fetch so external API calls don't hold
    // the slot. try-finally ensures no slot leak on unexpected exceptions.
    const pageSlot =
      canary?.type === "cycle-ended"
        ? PAGE_SLOT.CYCLE_ENDED
        : await acquirePageSlot(page);
    if (pageSlot === PAGE_SLOT.CYCLE_ENDED) {
      termination = failedCycleTermination(INGESTION_STOP_KIND.DEADLINE);
      // The canary ran before page admission. Record its skips under the
      // source lease while leaving the cursor before any unapplied decisions.
      const persistFailed = await persistInterruptedCanary(page, canary);
      haltReason = persistFailed ?? CYCLE_HALT_REASON.TIMEOUT;
      return false;
    }
    const pageT0 = performance.now();
    const insertedBefore = inserted;
    const skippedBefore = skipped;
    const s3FailuresBefore = s3UploadFailures;
    try {
      const identity = planIdentityFailures(page.decisions);
      haltReason = await applyPage({
        identity,
        page,
        observation: { order: observationOrder, observedAt },
        canary,
      });

      const pageInserted = inserted - insertedBefore;
      const pageSkipped = skipped - skippedBefore;
      const pageS3Failures = s3UploadFailures - s3FailuresBefore;
      if (pageS3Failures > 0 && haltReason === null) {
        // Hold the cursor on a page with failed corpus writes: cursor
        // sources do not re-emit consumed pages, so advancing would leave
        // the preserved source-hash retry unreachable until the source
        // changes again.
        haltReason = `${pageS3Failures} corpus write failure(s); cursor held for retry`;
      }
      logger.info("case_law.ingestion.pipeline_page_done", {
        adapterKey: adapter.key,
        cursor: cursor ?? "",
        nextCursor: page.nextCursor ?? "",
        page: pagesProcessed + 1,
        decisions: page.decisions.length,
        itemBuildFailures: page.itemBuildFailures?.length ?? 0,
        excludedItems: page.excludedItems?.length ?? 0,
        inserted: pageInserted,
        skipped: pageSkipped,
        durationMs: Math.round(performance.now() - pageT0),
        halted: haltReason !== null,
      });

      if (haltReason !== null) {
        logCycleTermination({
          termination,
          attributes: {
            adapterKey: adapter.key,
            cursor: cursor ?? "",
            reason: haltReason,
            inserted,
            skipped,
          },
        });
        return false;
      }

      if (page.holdCheckpoint !== undefined) {
        applyHoldCheckpoint(page.holdCheckpoint, page.nextCursor);
        return false;
      }
      const { completeListingCount = 0 } = page;
      progress.completeListingObserved ||=
        Number.isSafeInteger(completeListingCount) && completeListingCount > 0;
      cursor = cursorAfterPage(page, canary);
      return true;
    } finally {
      if (dbSlot && pageSlot === PAGE_SLOT.HELD) {
        dbSlot.release();
      }
    }
  };

  haltReason = await probeReconciliationOriginHold();
  let terminalHoldPage: ObservedPage | undefined;
  let ordered = false;
  while (haltReason === null && pagesProcessed < maxPages) {
    // db-await-in-loop: the source lease orders each publisher response and its observation before the next page
    const observedPage = await fetchNextObservedPage();
    if (observedPage.type === "halt") {
      haltReason = observedPage.reason;
      termination = haltTerminationOf(observedPage);
      break;
    }
    const { page } = observedPage;
    ordered = observedPage.ordered;
    if (page.orderedDocumentHold !== undefined) {
      terminalHoldPage = observedPage;
      break;
    }
    if (!(await applyObservedPage(observedPage))) {
      break;
    }
    pagesProcessed++;
    if (page.restartedWalk !== undefined) {
      progress.restartedWalk = page.restartedWalk;
      break;
    }
    if (!page.nextCursor || recentCursors.has(page.nextCursor)) {
      break;
    }

    if (adapter.minRequestIntervalMs > 0) {
      await Bun.sleep(adapter.minRequestIntervalMs);
    }
  }

  if (terminalHoldPage !== undefined) {
    const canary = await inspectDocumentCanary(terminalHoldPage.page);
    if (await applyObservedPage(terminalHoldPage, canary)) {
      pagesProcessed++;
    }
  }

  await sourceLease.beforeDatabaseMark();
  const checkpoint = await advanceCorpusIngestionCheckpoint({
    expectedCursor: source.syncCursor,
    nextCursor: cursor,
    scopedDb,
    source: {
      id: source.id,
      leaseToken: sourceLease.leaseToken,
      observationOrder: checkpointObservationOrder,
      ...remainingRefusalsOf({
        config: sourceConfig,
        held: heldDocuments(),
        replayed: replayedDocuments(),
        stoppedByReplay:
          termination.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
          onlyReplayed(),
        stored: pagesProcessed > 0,
        walkStands:
          cursor === source.syncCursor && (cursor !== null || ordered),
      }),
      publisherCheck: publisherCheckOf(
        publisherAnsweredPages,
        progress.completeListingObserved &&
          adapter.reconciliation.wholeSource?.crawlRecovery ===
            "same-complete-listing",
      ),
      type: CORPUS_SOURCE_TYPE.CASE_LAW,
    },
  });
  if (checkpoint.status === INGESTION_CHECKPOINT_STATUS.MISSING) {
    return panic("Case-law ingestion source disappeared before checkpoint");
  }
  if (checkpoint.status === INGESTION_CHECKPOINT_STATUS.SUPERSEDED) {
    logger.warn("case_law.ingestion.checkpoint_superseded", {
      adapterKey: source.adapterKey,
      sourceId: source.id,
    });
  }
  cursor = checkpoint.cursor;

  const counts = {
    inserted,
    skipped,
    searchVectorFailures,
    s3UploadFailures,
    pagesProcessed,
    nextCursor: cursor,
    ...progress,
  };
  if (haltReason === null) {
    return {
      ...counts,
      outcome: CYCLE_OUTCOME.COMPLETED,
      haltReason: null,
      ...heldCheckpoint,
    };
  }
  return {
    ...counts,
    ...termination,
    haltReason,
  };
};

/**
 * Run the ingestion pipeline for a configured source.
 *
 * Fetches pages from the source adapter, processes each
 * decision (segment, extract citations, dedup), and stores
 * results in the database.
 */
export const runIngestionPipeline = async (
  input: PipelineInput,
): Promise<IngestionPipelineResult> => {
  assertRegisteredPublisherGate(input.publisherGate);
  return await withExceptionScope(
    { type: "ingestion", adapterKey: input.source.adapterKey },
    async () =>
      sourceControlsRefusedResult(input) ??
      publisherHeldResult(input) ??
      (await runScopedIngestionPipeline(input)),
  );
};

export { verifyCaseLawLoadDatabaseLoginPosture } from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
