import { panic, Result } from "better-result";

import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  type AdapterKey,
  MAX_CYCLE_MS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import { backoffDelay } from "@stll/concurrency/backoff-delay";
import { createReconciliationLoadGovernor } from "@stll/db-load-gate/reconciliation-governor";
import { handlerErrorContext } from "@stll/errors/exception-context";
import { withExceptionScope } from "@stll/errors/exception-scope-context";
/**
 * Continuous case law ingestion daemon.
 *
 * Each adapter runs in its own independent loop so a slow
 * adapter (e.g. cz-us crawling nalus.usoud.cz) cannot block
 * others from progressing. Cursors are persisted in RDS after
 * each cycle; safe to restart at any time.
 *
 * Per-adapter cycles are capped by MAX_CYCLE_MS (10 min).
 * If an adapter exceeds this, the pipeline aborts gracefully,
 * persists the cursor, and retries next cycle.
 *
 * Usage:
 *   bun --filter @stll/legal-atlas-runner start -- run case-law-ingest [adapter-key]
 *
 * Without arguments, runs all sources in independent loops.
 * With an adapter key, runs only that source once and exits.
 */
import {
  DOCUMENT_FETCH_EVENT,
  documentFetchErrorOutcome,
  type DocumentStageObservation,
} from "@stll/legal-atlas/document-fetch-diagnostics";
import { observeDocumentStageSafely } from "@stll/legal-atlas/document-stage-observer";
import {
  type FailureRun,
  NO_FAILURE_RUN,
} from "@stll/legal-atlas/failure-backoff";
import {
  CYCLE_OUTCOME,
  PUBLISHER_HELD_OUTCOME,
} from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import { caseLawIngestionEvents } from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import {
  getAdapter,
  listAdapters,
  listDeferredDocumentDrains,
  startDocumentFetchBudget,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { runIngestionPipeline } from "@/api/handlers/case-law/ingestion/pipeline";
import {
  createReconciliationTurnHealth,
  expireReconciliationContinuations,
  leasedPublisherProceedingCheck,
  reconciliationLoadGovernorInputs,
  runReconciliationWorkUnit,
  type SliceRetrySchedule,
} from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import {
  createSourceStoredTotalMaintenanceRuntime,
  readSourceReportedTotals,
  recordSourceReportedTotalUnreadable,
  runSourceStoredTotalMaintenanceTurn,
  setSourceReportedTotal,
  SOURCE_STORED_TOTAL_GLOBAL_SPACING,
  sourceTotalOriginOf,
  withSourceTotalProbeLease,
} from "@/api/handlers/case-law/ingestion/source-totals";
import { backfillLegislationSearchIndex } from "@/api/handlers/legislation/search-index";
import { captureError } from "@/api/lib/analytics/capture";
import {
  createCitationAuthoritySweepRuntime,
  loadCitationCourtWeightEntries,
} from "@/api/lib/case-law/citation-authority";
import {
  countPendingCitations,
  tryResolveCitationBatch as tryResolveCitationBatchInTransaction,
} from "@/api/lib/case-law/citation-resolution";
import {
  IngestionStallError,
  ingestionStopKindOf,
} from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { backfillSearchIndex } from "@/api/lib/legal-search/case-law-search-index";
import {
  SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
  withCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  hasPendingDeferredDocuments,
  scopedPendingDocumentTierLoaders,
} from "@/api/lib/legal-search/sk-document-backfill";
import { createPendingDocumentQueue } from "@/api/lib/legal-search/sk-document-queue";
import { logger } from "@/api/lib/observability/logger";
import {
  isCorpusS3Stale,
  isS3Stale,
  refreshCorpusS3,
  refreshS3,
} from "@/api/lib/s3";

import {
  backfillDb,
  createCaseLawSource,
  findCaseLawSource,
  ingestionDb,
} from "../db";
import { LEGAL_ATLAS_RUNNER_ENV } from "../env";
import {
  RECONCILIATION_LOOP_TIMING,
  RECONCILIATION_TURN,
  type ReconciliationSource,
  runCaseLawReconciliationLoop,
} from "./case-law-reconciliation";
import { selectCaseLawRunnerSources } from "./case-law-runner-sources";
import {
  CITATION_RESOLUTION_DRAIN_TIMING,
  CITATION_RESOLUTION_STEP,
  type CitationResolutionStep,
  runCitationResolutionDrain,
  tryResolveCitationBatch,
} from "./citation-resolution-drain";
import { executeIngestionCycle } from "./cycle-execution";
import {
  type CadenceStreaks,
  CYCLE_CADENCE,
  CYCLE_CADENCE_DELAY_MS,
  type CycleCadence,
  cycleMadeProgress,
  INITIAL_CADENCE_STREAKS,
  type LoopPass,
  type RecordableCycleResult,
  stepCadence,
  stepLoopWait,
} from "./cycle-progress";
import {
  createIngestionAlertHealth,
  SOURCE_UNAVAILABLE_AFTER_MS,
} from "./ingestion-alert-health";
import { createIngestionHealthRefresh } from "./ingestion-health";
import { formatLogDetail } from "./log-detail";
import {
  nextRecomputeDelayMs,
  RECOMPUTE_OUTCOME,
  type RecomputeOutcome,
} from "./recompute-schedule";
import {
  DEFERRED_DOCUMENT_DRAIN_TIMING,
  runDeferredDocumentDrain,
} from "./sk-document-drain";
import {
  probeSourceTotalUnderPublisherHold,
  runSourceTotalPoll,
  SOURCE_TOTAL_POLL_TIMING,
} from "./source-total-poll";
import { isTransientConnectionError } from "./transient-connection-error";

const logInfo = (message: string): void => {
  void Bun.write(Bun.stdout, `${message}\n`);
};

const logError = (message: string, detail?: unknown): void => {
  const formattedDetail = formatLogDetail(detail);
  const line = formattedDetail ? `${message} ${formattedDetail}` : message;
  void Bun.write(Bun.stderr, `${line}\n`);
};

const logDocumentStageObservation = async (
  observation: DocumentStageObservation,
): Promise<void> => {
  await observeDocumentStageSafely({
    observation,
    observer: "builtin",
    observe: ({ event, ...attributes }) => {
      logger.info(event, attributes);
    },
    reportFailure: ({ event, ...attributes }, signal) => {
      signal.throwIfAborted();
      logger.warn(event, attributes);
    },
  });
};

/** Set to true once daemon mode starts; single-adapter mode exits on all errors. */
let daemonMode = false;

process.on("unhandledRejection", (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  if (daemonMode && isTransientConnectionError(reason)) {
    logError(`[daemon] DB connection lost (will retry): ${message}`);
    return;
  }
  logError("[daemon] Unhandled rejection:", reason);
  process.exit(1);
});

/**
 * Orchestrator-driven task replacement (a deployment, a rescheduled task)
 * delivers SIGTERM with a bounded kill deadline. Draining finishes the
 * work already in flight but starts nothing new: every write path is
 * checkpointed or content-addressed, so abandoned work is safe, but
 * finishing it avoids redoing the same page on the next start. The
 * force-exit timer ends the process ahead of the orchestrator's SIGKILL
 * even when a loop is mid-sleep on a long interval.
 */
let draining = false;
/** Read via a call so per-site flow analysis cannot misjudge the flag. */
const isDraining = (): boolean => draining;
const DRAIN_FORCE_EXIT_MS = 90_000;
const drainController = new AbortController();

const drainOnSigterm = (): void => {
  process.on("SIGTERM", () => {
    if (isDraining()) {
      return;
    }
    draining = true;
    drainController.abort();
    logInfo("[daemon] SIGTERM received; draining (no new work will start)");
    setTimeout(() => {
      logInfo("[daemon] Drain window elapsed; exiting");
      process.exit(0);
    }, DRAIN_FORCE_EXIT_MS).unref();
  });
};

type SourceDef = {
  adapterKey: AdapterKey;
  name: string;
};

const HEARTBEAT_PATH = "/tmp/ingestion.lock";
const HEALTH_INTERVAL_MS = 30_000;
const SUSTAINED_FAILURE_THRESHOLD = 5;
const SEARCH_INDEX_INTERVAL_MS = 10_000;
// The missing-row probe walks created_at order past every already-projected
// row, so a caught-up projection pays nearly a full scan just to find
// nothing. Back the poll off while it comes up empty; any hit resets to the
// base interval, so a fresh ingest batch is picked up promptly.
const SEARCH_INDEX_IDLE_MAX_MS = 15 * 60_000;
const SEARCH_INDEX_BATCH_SIZE = 20;
const SEARCH_INDEX_DRAIN_CONCURRENCY = 4;
// Deferred documents. The page size is how many rows one tier query
// reads ahead of the walk, and the probe interval is the longest a decision
// a reader asked for waits behind the bulk tier. Neither touches throughput:
// that is the fetch gap and nothing else.
const DEFERRED_DOCUMENT_PAGE_SIZE = 20;
const DEFERRED_DOCUMENT_REQUESTED_POLL_INTERVAL_MS = 5000;
// Citation authority decays slowly; a pass over the corpus every interval
// keeps the materialized ranking signal fresh without per-cycle cost. The
// pass's position is persisted, so a process whose lifetime is shorter than a
// pass still moves it forward. The startup delay keeps a process that exits
// quickly after boot from adding a batch to every start.
const CITATION_AUTHORITY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CITATION_AUTHORITY_STARTUP_DELAY_MS = 5 * 60 * 1000;
// Decisions in the first batch of a process. The shared load governor sizes
// every later batch and the gap after it from the database's health and the
// time each batch takes.
const CITATION_AUTHORITY_BATCH_SIZE =
  LEGAL_ATLAS_RUNNER_ENV.citationAuthorityBatchSize;
// The first failure's delay, doubled per consecutive failure up to the idle
// poll. Fixed, since the governor's gap narrows on a healthy database.
const CITATION_AUTHORITY_FAILURE_BASE_MS = 2000;
// Poll gap once the corpus is current, and the ceiling any failure backoff
// settles at. Short relative to the refresh interval, so the first decisions
// to fall due are picked up promptly rather than at the next interval mark.
const CITATION_AUTHORITY_IDLE_DELAY_MS = 10 * 60 * 1000;

// Cadence backoff (thresholds, delays and the state machine live in
// ./cycle-progress): a caught-up adapter polls daily. One that keeps
// re-fetching decisions it already holds polls hourly because that signal can
// also describe a legitimate forward re-ingest. Either resets to the fast
// cadence on the next cycle that writes a row. This keeps us from hammering
// court servers in steady state without stalling a catch-up walk for months.

/** Log line for entering a cadence, so a transition is greppable. */
const CADENCE_ENTRY_MESSAGE = {
  [CYCLE_CADENCE.FAST]: "Resuming fast cadence",
  [CYCLE_CADENCE.CAUGHT_UP]: "Caught up; switching to daily polling",
  [CYCLE_CADENCE.UNPRODUCTIVE_BACKOFF]:
    "Re-fetching stored decisions without writing any; switching to hourly polling",
} as const satisfies Record<CycleCadence, string>;

// Liveness watchdog. A self-scheduling timer measures how late it fires
// versus its interval; sustained lag means the event loop is starved (a
// runaway cycle or a wedged connection pool) and the daemon is making no
// progress. After enough consecutive starved ticks it exits so ECS can
// relaunch a fresh task, instead of sitting alive-but-stuck forever (the
// per-adapter retry/backoff only recovers from *thrown* errors, not from
// awaits that never settle). Thresholds are well above any healthy pause:
// idle adapters keep the loop responsive, so lag stays near zero.
const WATCHDOG_TICK_MS = 10_000;
const WATCHDOG_LAG_THRESHOLD_MS = 90_000;
const WATCHDOG_MAX_STARVED_TICKS = 3;

/**
 * A single tick this far behind is conclusive on its own.
 *
 * Consecutive starved ticks only detect a loop that stays blocked
 * across several tick intervals. One long synchronous block does the
 * opposite: it delivers no tick at all while it runs, then exactly one
 * very late tick, after which the loop is idle and the next tick is
 * punctual — so the streak resets and never reaches the limit. A
 * runaway that freezes the daemon for half an hour at a time is
 * therefore invisible to the streak, which is the shape this ceiling
 * catches.
 */
const WATCHDOG_FATAL_LAG_MS = 300_000;

// Hard wall-clock ceiling on a single held cycle. The lag watchdog catches a
// CPU-starved loop, but a cycle wedged on an await that ignores the per-cycle
// signal (e.g. a DB call before/after the pipeline's AbortSignal) leaves the
// loop responsive AND keeps its concurrency slot, which would park every other
// adapter. If a cycle outlives this ceiling — well above the longest adapter
// maxCycleMs (30m) plus slack — the worker is wedged: exit so ECS relaunches.
const CYCLE_HARD_DEADLINE_MS = 45 * 60 * 1000;
const BACKFILL_DEADLINE_TRANSACTION_GRACE_MS = 60_000;

// Hard wall-clock backstop for one backfill batch (the search-index loops).
// Every external await inside a batch is individually bounded — corpus S3
// reads via the corpus-storage ceiling, the database via the dedicated
// backfill transaction handle in ../db (statement_timeout + wall-clock
// grace) — so this is a pure backstop: it guards against any FUTURE
// unbounded await slipping into a batch, where the batch would never return
// and the loop would stop making progress silently while the event loop
// stays responsive (invisible to the lag watchdog). Sizing basis: the
// realistic worst case of a fully-bounded batch is batch size × per-item
// bounded I/O over the drain concurrency (e.g. 20 items drained 4 at a
// time, reads bounded at a minute each) plus a handful of bounded DB
// transactions. 45 minutes — matching the adapter cycle's ceiling — sits far
// above that with headroom, so it never fires on a merely-slow batch while a
// genuine wedge still exits within a bounded window.
const BACKFILL_HARD_DEADLINE_MS = 45 * 60 * 1000;
const SEARCH_INDEX_HARD_DEADLINE_MS = Math.max(
  BACKFILL_HARD_DEADLINE_MS,
  Math.ceil(SEARCH_INDEX_BATCH_SIZE / SEARCH_INDEX_DRAIN_CONCURRENCY) *
    (LEGAL_ATLAS_RUNNER_ENV.dbBackfillTransactionTimeoutMs +
      BACKFILL_DEADLINE_TRANSACTION_GRACE_MS),
);
type Semaphore = {
  acquire: (signal?: AbortSignal) => Promise<void>;
  release: () => void;
};

/**
 * Fair counting semaphore: bounds how many holders run concurrently and
 * hands the slot to the longest-waiting acquirer on release. An optional
 * abort signal removes a pending waiter and rejects with AbortError.
 */
const createSemaphore = (label: string, capacity: number): Semaphore => {
  const max = Math.max(1, capacity);
  let active = 0;
  const queue: (() => void)[] = [];

  const acquire = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      throw new DOMException(`${label} acquisition aborted`, "AbortError");
    }
    if (active < max) {
      active++;
      await Promise.resolve();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const entry = () => {
        signal?.removeEventListener("abort", onAbort);
        active++;
        resolve();
      };
      const onAbort = () => {
        const idx = queue.indexOf(entry);
        if (idx !== -1) {
          queue.splice(idx, 1);
        }
        reject(new DOMException(`${label} acquisition aborted`, "AbortError"));
      };
      queue.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const release = (): void => {
    if (active === 0) {
      panic(`${label} semaphore released without an active acquisition`);
    }
    active--;
    const next = queue.shift();
    if (next) {
      next();
      return;
    }
  };

  return { acquire, release };
};

/**
 * Max adapters doing DB-heavy work (insert + search index +
 * citation extraction) simultaneously. The pipeline acquires
 * a slot before processing decisions and releases it before
 * the next external API fetch, so court API I/O runs freely
 * in parallel while DB pressure is capped.
 */
const MAX_CONCURRENT_DB_WRITES = Math.max(
  1,
  LEGAL_ATLAS_RUNNER_ENV.maxConcurrentDbWrites,
);
const dbWriteSemaphore = createSemaphore("DB slot", MAX_CONCURRENT_DB_WRITES);

let storedTotalMaintenance:
  ReturnType<typeof createSourceStoredTotalMaintenanceRuntime> | undefined;
const getStoredTotalMaintenance = () => {
  storedTotalMaintenance ??=
    createSourceStoredTotalMaintenanceRuntime(ingestionDb);
  return storedTotalMaintenance;
};

/**
 * Max adapter cycles running concurrently. Unlike the DB-write slot, this
 * also covers the fetch + finaldoc-enrich + AST-parse phase, which is
 * CPU-heavy and otherwise unbounded: every source would crawl its backlog
 * at once and saturate a small worker, so no page completes within its
 * cycle budget. Bounding cycles lets a few sources make real progress and
 * advance their cursors instead of collapsing under N-way contention.
 */
const MAX_CONCURRENT_ADAPTER_CYCLES = Math.max(
  1,
  LEGAL_ATLAS_RUNNER_ENV.maxConcurrentAdapterCycles,
);
const cycleSemaphore = createSemaphore(
  "adapter cycle",
  MAX_CONCURRENT_ADAPTER_CYCLES,
);

/** Adapter keys holding a cycle slot right now. */
const inFlightCycles = new Set<string>();

/**
 * Adapter keys that have held a cycle slot since the watchdog last
 * looked, cleared only by the watchdog itself.
 *
 * The in-flight set alone cannot attribute a stall. A synchronous block
 * ends before any timer runs, so the cycle's own cleanup — a microtask —
 * removes its key first, and the watchdog callback, a macrotask, then
 * sees an empty set and reports the very thing it exists to identify as
 * "none". Accumulating until the watchdog drains it keeps the culprit
 * visible even though it finished during the freeze.
 */
const cyclesSinceWatchdogTick = new Set<string>();

const alertHealth = createIngestionAlertHealth({
  now: () => performance.now(),
  stallThreshold: SUSTAINED_FAILURE_THRESHOLD,
  sourceUnavailableAfterMs: SOURCE_UNAVAILABLE_AFTER_MS,
});

const reconciliationHealth = createReconciliationTurnHealth();
const writeHeartbeat = () => {
  if (!reconciliationHealth.healthy()) {
    return;
  }
  void Bun.write(
    HEARTBEAT_PATH,
    Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }),
  ).catch(() => {
    // Non-fatal; health check will notice staleness
  });
};

/**
 * Pages walked by any adapter since this process started.
 *
 * Counts `pagesProcessed`, not `inserted`, for the reason `cycleMadeProgress`
 * documents: a page parked on a persistent corpus-write failure breaks out
 * before the page counter increments, but reports rows written on every retry.
 * Counting inserts would make this rise fastest in exactly the stall it exists
 * to expose.
 *
 * It counts pages walked, not distance travelled: the pipeline increments
 * before its stagnation check, and a caught-up adapter that re-returns its
 * current cursor (cz-nss yields `${today}:0` once it reaches today) walks one
 * page per poll without the persisted cursor moving. That is deliberate here.
 * Being caught up is healthy — `cycleMadeProgress` treats a completed cycle as
 * progress even with nothing to show for it — so this is an activity counter
 * to read beside uptime, not a measure of new ground covered. Do not build a
 * stall alarm on it without first distinguishing the two.
 */
let pagesSinceStart = 0;

/**
 * Record that the daemon is running, and how far it has got.
 *
 * The file heartbeat above is overwritten in place, so it carries only the
 * latest timestamp and no history. This line is the durable counterpart.
 *
 * Written through `logInfo` rather than the OTel logger: that pipeline
 * deliberately configures no external exporter and mirrors only ERROR records
 * to stderr, so an INFO record there reaches nothing. A liveness signal that
 * is silently discarded is worse than none, because the absence looks
 * identical to a dead daemon.
 *
 * It belongs to the health loop rather than to any single unit of work: a
 * line emitted by a periodic job only appears if the process outlives that
 * job's period, so tying the record to the shortest loop keeps it independent
 * of how long any individual piece of work takes.
 *
 * Uptime comes from `process.uptime()`, not a wall-clock difference: an NTP
 * correction would make a `Date.now()` delta jump or run backwards, and this
 * value exists to be read when diagnosing restarts, which is exactly when a
 * fabricated lifetime would mislead. It also measures from process start
 * rather than from any point this module chooses.
 */
const logHeartbeat = (): void => {
  logInfo(
    JSON.stringify(
      alertHealth.record({
        uptimeSec: Math.round(process.uptime()),
        pagesSinceStart,
        activeCycles: inFlightCycles.size,
      }),
    ),
  );
};

/**
 * Start the event-loop liveness watchdog (daemon mode only). Self-schedules
 * every WATCHDOG_TICK_MS and compares actual delay to the expected interval;
 * each tick whose lag exceeds WATCHDOG_LAG_THRESHOLD_MS counts as starved,
 * and WATCHDOG_MAX_STARVED_TICKS in a row triggers a process exit so ECS
 * relaunches a healthy task. A single fast tick clears the streak.
 */
const startEventLoopWatchdog = (): void => {
  let starvedTicks = 0;
  let expectedAt = performance.now() + WATCHDOG_TICK_MS;

  const tick = () => {
    const lag = performance.now() - expectedAt;
    if (lag > WATCHDOG_LAG_THRESHOLD_MS) {
      starvedTicks++;
      // Whatever held a cycle slot across the stall is the prime
      // suspect: nothing else was running. Without this the log shows
      // only the lag, and the adapters whose timers fired late on
      // recovery look like the cause rather than the casualties.
      // Joined rather than an array: log attributes are scalars.
      const suspects = new Set([...cyclesSinceWatchdogTick, ...inFlightCycles]);
      const inFlight = [...suspects].join(",");
      logger.error("case_law.ingestion.event_loop_starved", {
        lagMs: Math.round(lag),
        starvedTicks,
        inFlightCycles: inFlight,
      });
      logError(
        `[watchdog] event loop starved: lag=${Math.round(lag)}ms ` +
          `(${starvedTicks}/${WATCHDOG_MAX_STARVED_TICKS}) ` +
          `in-flight: ${inFlight || "none"}`,
      );
      if (lag > WATCHDOG_FATAL_LAG_MS) {
        logError(
          `[watchdog] single block exceeded ${WATCHDOG_FATAL_LAG_MS}ms; ` +
            "exiting for ECS restart",
        );
        process.exit(1);
      }
      if (starvedTicks >= WATCHDOG_MAX_STARVED_TICKS) {
        logError(
          "[watchdog] sustained event-loop starvation; exiting for ECS restart",
        );
        process.exit(1);
      }
    } else {
      starvedTicks = 0;
    }
    // Drained every tick, so the next report names only cycles that ran
    // within the window it measured.
    cyclesSinceWatchdogTick.clear();
    expectedAt = performance.now() + WATCHDOG_TICK_MS;
    // unref: the watchdog observes the loop, it must not be the sole handle
    // keeping the process alive once everything else has finished.
    setTimeout(tick, WATCHDOG_TICK_MS).unref();
  };

  setTimeout(tick, WATCHDOG_TICK_MS).unref();
};

/**
 * Run one loop iteration under a hard wall-clock backstop. The lag watchdog
 * only catches a CPU-starved event loop; an await wedged on I/O-wait (a stalled
 * socket that never settles) keeps the loop responsive yet parks the loop's
 * forward progress forever. Bounding each iteration guarantees such a wedge
 * eventually exits the task so ECS relaunches a healthy one, instead of a
 * silent, indefinite freeze. The timer is unref'd so it never keeps the process
 * alive on its own, and cleared once the iteration settles. This is the same
 * mechanism the adapter cycle uses, shared so every daemon loop is covered.
 */
const runWithHardDeadline = async <T>(
  label: string,
  deadlineMs: number,
  operation: () => Promise<T>,
): Promise<T> => {
  const deadline = setTimeout(() => {
    logError(
      `[${label}] iteration exceeded ${deadlineMs}ms hard deadline (wedged await); exiting for ECS restart`,
    );
    process.exit(1);
  }, deadlineMs);
  deadline.unref();
  try {
    return await operation();
  } finally {
    clearTimeout(deadline);
  }
};

// Adapters to skip. Set DISABLED_ADAPTERS env var to a
// comma-separated list of adapter keys (e.g. "sk-courts,pl-courts").
const activation = LEGAL_ATLAS_RUNNER_ENV.adapterActivation;
const DISABLED_ADAPTER_KEYS = activation.disabledAdapters;
const SOURCES = selectCaseLawRunnerSources({
  adapters: listAdapters(),
  ...activation,
});

if (DISABLED_ADAPTER_KEYS.size > 0) {
  logInfo(`Disabled adapters: ${[...DISABLED_ADAPTER_KEYS].join(", ")}`);
}

/**
 * The adapters the daemon runs on its own schedule. One whose manifest says
 * its cycles run on request is run only when named on the command line.
 */
const STANDING_SOURCES = SOURCES.filter(
  ({ adapterKey }) =>
    ADAPTER_MANIFESTS[adapterKey].schedule === ADAPTER_SCHEDULE.STANDING,
);

const ensureSource = async (
  adapterKey: AdapterKey,
  name: string,
  initialCursor: string | null,
) => {
  const existing = await findCaseLawSource(adapterKey);

  if (existing) {
    return existing;
  }

  const created = await createCaseLawSource({
    adapterKey,
    name,
    syncCursor: initialCursor,
  });

  if (!created) {
    panic(`Failed to create source row for adapter "${adapterKey}"`);
  }

  return created;
};

const daysAgoCursor = (days: number): string =>
  Temporal.Now.plainDateISO("UTC").subtract({ days }).toString();

/**
 * Run a single ingestion cycle for one adapter.
 * "timeout" means the cycle hit MAX_CYCLE_MS but progress
 * was made (cursor advanced) — not a true failure.
 */
type CycleBounds = {
  maxPages?: number | undefined;
  maxDecisions?: number | undefined;
};

type CycleAttempt =
  | { type: "drained" }
  | { type: "lease_busy" }
  | { type: typeof PUBLISHER_HELD_OUTCOME; heldUntilMs: number }
  | { cycle: RecordableCycleResult; type: "ran" };

const runOneCycle = async (
  adapterKey: AdapterKey,
  name: string,
  bounds: CycleBounds = {},
): Promise<CycleAttempt> => {
  const initialCursor =
    adapterKey === ADAPTER_KEYS.CZ_REGIONAL ? daysAgoCursor(7) : null;

  const configuredSource = await ensureSource(adapterKey, name, initialCursor);
  // The owner releases the lease in its own `finally`, whatever the cycle
  // does; a failed release fails the cycle rather than leave the source
  // leased unnoticed until the lease expires.
  const leased = await withCaseLawSourceIngestionLease(
    { scopedDb: ingestionDb, sourceId: configuredSource.id },
    async (sourceLease) => {
      const { source } = sourceLease;
      const cursorBefore = source.syncCursor;

      logInfo(`[${adapterKey}] Ingesting (cursor: ${cursorBefore ?? "start"})`);

      const startedAt = new Date();
      const t0 = performance.now();
      const adapter = getAdapter(adapterKey);
      const execution = await executeIngestionCycle({
        cursorBefore,
        describeFailure: (error) => ({
          stopKind: ingestionStopKindOf(error),
          message: `[${errorTag(error)}] ${error instanceof Error ? error.message : String(error)}`,
        }),
        recordPages: (pages) => {
          pagesSinceStart += pages;
        },
        runPipeline: async () =>
          await runIngestionPipeline({
            source,
            sourceLease,
            scopedDb: ingestionDb,
            checkPublisherProceedings: leasedPublisherProceedingCheck(
              sourceLease,
              ingestionDb,
            ),
            dbSlot: dbWriteSemaphore,
            cycle: {
              budgetMs: adapter?.maxCycleMs ?? MAX_CYCLE_MS,
              abortEarlyOn: [drainController.signal],
            },
            ...(bounds.maxPages !== undefined && { maxPages: bounds.maxPages }),
            ...(bounds.maxDecisions !== undefined && {
              maxDecisions: bounds.maxDecisions,
            }),
          }),
      });
      return { source, cursorBefore, startedAt, t0, execution };
    },
  );
  if (leased === null) {
    logInfo(`[${adapterKey}] Source is leased by another ingestion worker`);
    return {
      type: "lease_busy",
    };
  }
  const { source, cursorBefore, startedAt, t0, execution } = leased;

  if (drainController.signal.aborted) {
    return { type: "drained" };
  }

  const { result, cycle, errorMessage } = execution;
  if (cycle.outcome === PUBLISHER_HELD_OUTCOME) {
    return { type: cycle.outcome, heldUntilMs: cycle.heldUntilMs };
  }
  const { outcome } = cycle;
  const durationMs = Math.round(performance.now() - t0);
  const cursorAfter = result !== null ? result.nextCursor : cursorBefore;

  try {
    await ingestionDb(async (tx) => {
      await tx.insert(caseLawIngestionEvents).values({
        sourceId: source.id,
        status: outcome,
        pauseReason:
          cycle.outcome === CYCLE_OUTCOME.PAUSED ? cycle.pauseReason : null,
        inserted: result?.inserted ?? 0,
        skipped: result?.skipped ?? 0,
        searchVectorFailures: result?.searchVectorFailures ?? 0,
        pagesProcessed: result?.pagesProcessed ?? 0,
        cursorBefore,
        cursorAfter,
        durationMs,
        errorMessage,
        startedAt,
      });
    });
  } catch (eventError) {
    logError(`[${adapterKey}] Failed to write ingestion event:`, eventError);
  }

  if (outcome === CYCLE_OUTCOME.COMPLETED) {
    logInfo(
      `[${adapterKey}] Inserted: ${result?.inserted ?? 0}, ` +
        `Skipped: ${result?.skipped ?? 0}, ` +
        `Pages: ${result?.pagesProcessed ?? 0}, ` +
        `Duration: ${durationMs}ms`,
    );
  } else if (cycle.outcome === CYCLE_OUTCOME.PAUSED) {
    logInfo(
      `[${adapterKey}] Paused: ${cycle.pauseReason} ` +
        `(inserted: ${cycle.inserted}, pages: ${cycle.pagesProcessed})`,
    );
  } else if (outcome === CYCLE_OUTCOME.TIMEOUT) {
    logInfo(
      `[${adapterKey}] Timed out after ${durationMs}ms ` +
        `(inserted: ${result?.inserted ?? 0}, pages: ${result?.pagesProcessed ?? 0})`,
    );
  } else {
    logError(`[${adapterKey}] Failed: ${errorMessage ?? "no error recorded"}`);
  }

  return { cycle, type: "ran" };
};

/**
 * Independent loop for a single adapter. Runs forever,
 * catching all errors so it never crashes.
 */

const runAdapterLoop = async ({ adapterKey, name }: SourceDef) =>
  await withExceptionScope({ type: "ingestion", adapterKey }, async () => {
    /** The failure run for backoff; not reset by the alert threshold. */
    let failureRun: FailureRun = NO_FAILURE_RUN;
    /** Quiet and unproductive streaks; drive the inter-cycle delay. */
    let streaks: CadenceStreaks = INITIAL_CADENCE_STREAKS;
    let cadence: CycleCadence = CYCLE_CADENCE.FAST;

    while (true) {
      if (isDraining()) {
        return;
      }
      let leaseBusy = false;
      let heldUntilMs: number | undefined;
      /** Null when no cycle ran, so the turn folds no evidence. */
      let finishedCycle: RecordableCycleResult | null = null;
      try {
        // Bound concurrent cycles: the fetch/enrich/parse phase runs outside
        // the DB-write slot, so without this every source crawls its backlog
        // at once and saturates the worker. Held only for the cycle and
        // released before the inter-cycle delay, so idle adapters free the slot.
        await cycleSemaphore.acquire();
        // A loop that queued on acquire() passed the drain check before the
        // signal arrived; hand the slot back instead of starting a new cycle.
        if (isDraining()) {
          cycleSemaphore.release();
          return;
        }
        let attempt: CycleAttempt;
        // Hard wall-clock backstop on the held slot. runOneCycle has awaits that
        // ignore the per-cycle abort signal (the source lookup before it is
        // created, the event write after the pipeline); if one wedges on a
        // broken connection the cycle never returns and the slot parks every
        // other adapter. The lag watchdog can't see an I/O-wait hang (the loop
        // stays responsive), so bound it here: if a cycle outlives the ceiling,
        // exit so ECS relaunches a healthy task.
        inFlightCycles.add(adapterKey);
        cyclesSinceWatchdogTick.add(adapterKey);
        try {
          attempt = await runWithHardDeadline(
            adapterKey,
            CYCLE_HARD_DEADLINE_MS,
            async () => await runOneCycle(adapterKey, name),
          );
        } finally {
          inFlightCycles.delete(adapterKey);
          cycleSemaphore.release();
        }
        if (attempt.type === "lease_busy") {
          // Another healthy task owns this source during a rolling handoff.
          // This is neither source progress nor a failure; retry promptly without
          // mutating the source's accumulated health or cadence evidence.
          leaseBusy = true;
        } else if (attempt.type === "drained") {
          return;
        } else if (attempt.type === PUBLISHER_HELD_OUTCOME) {
          heldUntilMs = attempt.heldUntilMs;
        } else {
          const { cycle } = attempt;
          const { outcome } = cycle;

          // A stall is a cycle that advanced no page, whatever its outcome; a halt
          // or a timeout that still walked pages moved the cursor.
          const madeProgress = cycleMadeProgress(cycle);
          finishedCycle = cycle;

          // A failed cycle that advanced nothing extends the failure run
          // (`stepLoopWait`) and folds no cadence evidence.
          if (outcome !== CYCLE_OUTCOME.FAILED || madeProgress) {
            // How the cycle ended does not decide the cadence; what it wrote
            // does. An adapter whose page budget outlasts its cycle deadline
            // times out every cycle, so keying the cadence on a clean outcome
            // pinned a source re-fetching its stored corpus to the fast cadence
            // forever, holding a cycle slot against sources with work.
            const step = stepCadence(streaks, cycle);
            streaks = step.streaks;
            if (step.cadence !== cadence) {
              cadence = step.cadence;
              const message =
                cycle.holdCheckpointStopKind === undefined
                  ? CADENCE_ENTRY_MESSAGE[cadence]
                  : "Listing checkpoint held; switching to hourly polling";
              logInfo(`[${adapterKey}] ${message}`);
            }
            if (step.unproductiveRescan) {
              logger.error("case_law.ingestion.unproductive_rescan", {
                adapterKey,
                ...step.unproductiveRescan,
              });
            }
          }
        }
      } catch (error) {
        // A thrown cycle made no forward progress either.
        finishedCycle = {
          outcome: CYCLE_OUTCOME.FAILED,
          stopKind: ingestionStopKindOf(error),
          inserted: 0,
          skipped: 0,
          pagesProcessed: 0,
          cursorAdvanced: false,
        };
        const msg = error instanceof Error ? error.message : String(error);
        if (isTransientConnectionError(error)) {
          logError(`[${adapterKey}] DB connection error (will retry): ${msg}`);
        } else {
          logError(`[${adapterKey}] Unexpected error:`, error);
        }
      }

      if (finishedCycle !== null) {
        const { stall, stopKind, disposition } = alertHealth.step(
          adapterKey,
          finishedCycle,
        );
        if (stall.sustained !== null) {
          const fields = {
            adapterKey,
            noProgressStreak: stall.sustained,
            stopKind,
          };
          if (disposition === "source_unavailable") {
            logInfo(
              JSON.stringify({
                message: "case_law.ingestion.source_unavailable",
                ...fields,
              }),
            );
          } else {
            logger.error("case_law.ingestion.sustained_failure", fields);
          }
          if (stall.capture) {
            captureError(
              new IngestionStallError({
                message: `Source made no progress for ${stall.sustained} consecutive cycles`,
                adapterKey,
                code: adapterKey,
                noProgressCycles: stall.sustained,
              }),
              handlerErrorContext("runners.runAdapterLoop", { adapterKey }),
            );
          }
        }
      }

      writeHeartbeat();
      // Failure backoff wins when active, by why the latest cycle stopped; a
      // publisher hold waits until it lifts; otherwise the cadence the last
      // returned cycle earned.
      let pass: LoopPass;
      if (heldUntilMs !== undefined) {
        pass = {
          type: "publisher-held",
          heldForMs: heldUntilMs - Temporal.Now.instant().epochMilliseconds,
        };
      } else if (finishedCycle !== null) {
        pass = { type: "cycle", cycle: finishedCycle };
      } else if (leaseBusy) {
        pass = { type: "lease-busy" };
      } else {
        pass = panic(
          "A loop pass ended with neither a cycle, a publisher hold nor a busy lease",
        );
      }
      const wait = stepLoopWait({
        run: failureRun,
        pass,
        cadenceDelayMs: CYCLE_CADENCE_DELAY_MS[cadence],
      });
      failureRun = wait.run;
      await Bun.sleep(wait.delayMs);
    }
  });

type IngestCliArgs = {
  filterKey: string | undefined;
  maxPages: number | undefined;
  maxDecisions: number | undefined;
};

const parseIngestArgs = (argv: readonly string[]): IngestCliArgs | null => {
  const args: IngestCliArgs = {
    filterKey: undefined,
    maxPages: undefined,
    maxDecisions: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--max-pages" || arg === "--max-decisions") {
      const parsed = Number(argv[i + 1]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        logError(`${arg} requires a positive integer`);
        return null;
      }
      if (arg === "--max-pages") {
        args.maxPages = parsed;
      } else {
        args.maxDecisions = parsed;
      }
      i += 1;
      continue;
    }
    if (arg !== undefined && !arg.startsWith("--") && !args.filterKey) {
      args.filterKey = arg;
      continue;
    }
    logError(`Unknown option: ${arg ?? "(missing)"}`);
    return null;
  }
  return args;
};

export const runCaseLawIngest = async (
  argv: readonly string[],
): Promise<number> => {
  const parsed = parseIngestArgs(argv);
  if (parsed === null) {
    return 64;
  }
  const { filterKey, maxPages, maxDecisions } = parsed;

  if ((maxPages !== undefined || maxDecisions !== undefined) && !filterKey) {
    logError(
      "--max-pages/--max-decisions require an adapter key (bounded sample runs are single-adapter)",
    );
    return 64;
  }

  drainOnSigterm();

  // Single adapter: run once and exit (useful for debugging and for
  // bounded staging sample runs).
  if (filterKey) {
    const match = SOURCES.find((s) => s.adapterKey === filterKey);
    if (!match) {
      logError(
        `Unknown adapter: ${filterKey}. ` +
          `Valid keys: ${SOURCES.map((s) => s.adapterKey).join(", ")}`,
      );
      return 1;
    }
    // Independent: separate S3 clients (distinct module-level vars in
    // apps/api/src/lib/s3.ts), no shared state. runOneCycle depends on
    // both completing first, so it stays sequential after.
    await Promise.all([refreshS3(), refreshCorpusS3()]);
    if (isDraining()) {
      return 0;
    }
    const attempt = await runOneCycle(match.adapterKey, match.name, {
      maxPages,
      maxDecisions,
    });
    if (attempt.type !== "ran") {
      return 0;
    }
    return attempt.cycle.outcome === CYCLE_OUTCOME.COMPLETED ||
      attempt.cycle.outcome === CYCLE_OUTCOME.PAUSED
      ? 0
      : 1;
  }

  if (STANDING_SOURCES.length === 0) {
    logError("No adapters enabled. Check DISABLED_ADAPTERS env var.");
    return 1;
  }

  // All adapters: independent concurrent loops.
  daemonMode = true;
  logInfo("Ingestion daemon started.");
  startEventLoopWatchdog();
  await refreshS3();
  await refreshCorpusS3();
  writeHeartbeat();

  const adapterLoops: Promise<void>[] = [];
  for (const source of STANDING_SOURCES) {
    adapterLoops.push(runAdapterLoop(source));
  }

  // Health loop: heartbeat + S3 credential refresh.
  const refreshHealth = createIngestionHealthRefresh({
    clock: () => Temporal.Now.instant().epochMilliseconds,
    emitStoredTotalHeartbeat: getStoredTotalMaintenance().emitHoldHeartbeat,
    observeHeartbeatFailure:
      getStoredTotalMaintenance().observeHeartbeatFailure,
    refreshCredentials: async () => {
      if (isS3Stale()) {
        await refreshS3();
      }
      if (isCorpusS3Stale()) {
        await refreshCorpusS3();
      }
    },
  });
  const healthLoop = (async () => {
    while (true) {
      if (isDraining()) {
        return;
      }
      await Bun.sleep(HEALTH_INTERVAL_MS);
      if (isDraining()) {
        return;
      }
      writeHeartbeat();
      logHeartbeat();
      try {
        await refreshHealth();
      } catch (error) {
        logError("Health refresh failed:", error);
      }
    }
  })();

  // Search index backfill loop: indexes decisions that were
  // inserted without a tsvector (the pipeline no longer computes
  // tsvectors inline). Runs at low priority outside the DB slot
  // semaphore with bounded concurrency and a generous statement
  // timeout so long texts don't block other work.
  const searchIndexLoop = (async () => {
    // Gated on storage, not on the legal-search provider: global search
    // reads case_law_search_documents directly whatever LEGAL_SEARCH_PROVIDER
    // is set to, so this projection has consumers under every provider. What
    // ends it is canonical storage, where a new row carries no Postgres text
    // to project. Rows created meanwhile stay pending, and the backfill
    // catches them up if the mode is ever rolled back.
    if (corpusStorageMode() === "canonical") {
      return;
    }
    let pollMs = SEARCH_INDEX_INTERVAL_MS;
    let reportedParkedCount = -1;
    while (true) {
      if (isDraining()) {
        return;
      }
      await Bun.sleep(pollMs);
      if (isDraining()) {
        return;
      }
      try {
        const { found, indexed, parked } = await runWithHardDeadline(
          "search-index",
          SEARCH_INDEX_HARD_DEADLINE_MS,
          async () =>
            await backfillSearchIndex(backfillDb, SEARCH_INDEX_BATCH_SIZE),
        );
        // Back off only when the probe found nothing: a batch that was
        // found but failed to index is pending work and keeps the base
        // retry cadence.
        pollMs =
          found === 0
            ? backoffDelay(1, {
                baseMs: pollMs,
                maxMs: SEARCH_INDEX_IDLE_MAX_MS,
              })
            : SEARCH_INDEX_INTERVAL_MS;
        if (indexed > 0) {
          logInfo(`[search-index] Indexed ${indexed} decisions (backfill)`);
        }
        if (parked.count !== reportedParkedCount) {
          logInfo(
            `[search-index] ${parked.count} parked decisions require per-document repair`,
          );
          reportedParkedCount = parked.count;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (isTransientConnectionError(error)) {
          logError(`[search-index] DB connection error (will retry): ${msg}`);
        } else {
          logError("[search-index] Backfill error:", error);
        }
      }
    }
  })();

  // Citation-authority refresh loop: keeps the materialized ranking signal
  // current, in bounded batches. The whole-corpus form was one UPDATE over
  // every decision, which on this corpus outruns its statement timeout and
  // rolls back — spending the work and keeping none of it, every time. A batch
  // is a keyset slice, it writes only the decisions whose value moved, and its
  // position is persisted with it, so a replaced task resumes the pass.
  //
  // Runs via the ingestion role outside the DB slot, and every batch is
  // admitted by the shared load governor, which holds the sweep while the
  // database is stopped or unreadable and shrinks and spaces it while it is
  // degraded. The try-lock is per batch rather than per sweep, so a rolling
  // deployment costs one batch's contention instead of a sweep's worth of
  // progress.
  const advanceCitationAuthoritySweep = createCitationAuthoritySweepRuntime(
    ingestionDb,
    {
      initialSize: CITATION_AUTHORITY_BATCH_SIZE,
      intervalMs: CITATION_AUTHORITY_INTERVAL_MS,
    },
  );
  const logCitationAuthorityFailure = (
    error: unknown,
    message = isTransientConnectionError(error)
      ? "[citation-authority] DB connection error (will retry):"
      : "[citation-authority] Recompute error:",
  ): void => {
    logError(message, error);
  };
  const citationAuthorityLoop = (async () => {
    await Bun.sleep(CITATION_AUTHORITY_STARTUP_DELAY_MS);
    let consecutiveFailures = 0;
    let writtenSinceLog = 0;
    let scannedSinceLog = 0;
    // The governor's gap after the last batch it admitted.
    let batchDelayMs = CITATION_AUTHORITY_FAILURE_BASE_MS;
    while (true) {
      if (isDraining()) {
        return;
      }
      let outcome: RecomputeOutcome = RECOMPUTE_OUTCOME.FAILED;
      let holdDelayMs = 0;
      try {
        // The weights load inside the deadline that covers the work they
        // feed: their loader reads through the API's root pool on a cache
        // miss, and a reaped connection there would otherwise wedge the
        // recompute loop with nothing watching it.
        const turn = await runWithHardDeadline(
          "citation-authority",
          BACKFILL_HARD_DEADLINE_MS,
          async () =>
            await advanceCitationAuthoritySweep(loadCitationCourtWeightEntries),
        );
        switch (turn.type) {
          case "held": {
            outcome = RECOMPUTE_OUTCOME.HELD;
            holdDelayMs = Math.max(
              0,
              turn.holdUntil - Temporal.Now.instant().epochMilliseconds,
            );
            const line = `[citation-authority] Held by the load governor (${turn.verdict.kind}) for ${Math.round(holdDelayMs / 1000)} s`;
            if (turn.heldTooLong) {
              logError(`${line}; held past the governor's limit`);
            } else {
              logInfo(line);
            }
            break;
          }
          case "failed":
            logCitationAuthorityFailure(turn.cause);
            break;
          case "stopped":
            // The governor stopped the sweep for this process; a release
            // that fixes the query starts it again.
            logCitationAuthorityFailure(
              turn.cause,
              `[citation-authority] Stopped by the load governor: its smallest batch timed out ${String(turn.timeouts)} times in a row; fix the query or its index`,
            );
            return;
          case "ran": {
            batchDelayMs = turn.sleepMs;
            const { step } = turn;
            if (step === null) {
              outcome = RECOMPUTE_OUTCOME.SKIPPED;
            } else if (step.type === "current") {
              outcome = RECOMPUTE_OUTCOME.CURRENT;
            } else if (step.type === "idle") {
              outcome = RECOMPUTE_OUTCOME.IDLE;
              logInfo(
                "[citation-authority] Idle (no resolved citations to rank yet)",
              );
            } else {
              outcome = RECOMPUTE_OUTCOME.ADVANCED;
              scannedSinceLog += step.batch.scanned;
              writtenSinceLog += step.batch.written;
              if (step.skippedAgain.length > 0) {
                logCitationAuthorityFailure(
                  step.skippedAgain.join(", "),
                  "[citation-authority] Held by another writer in two passes in a row, value not refreshed:",
                );
              }
              if (step.passComplete) {
                logInfo(
                  `[citation-authority] Pass complete (${scannedSinceLog} decisions examined, ${writtenSinceLog} rewritten, ${step.skippedTotal} skipped)`,
                );
                scannedSinceLog = 0;
                writtenSinceLog = 0;
              }
            }
            break;
          }
          default:
            turn satisfies never;
            panic("Unhandled citation authority turn");
        }
      } catch (error) {
        logCitationAuthorityFailure(error);
      }
      consecutiveFailures =
        outcome === RECOMPUTE_OUTCOME.FAILED ? consecutiveFailures + 1 : 0;
      await Bun.sleep(
        nextRecomputeDelayMs(
          outcome === RECOMPUTE_OUTCOME.HELD
            ? {
                outcome,
                holdDelayMs,
                consecutiveFailures,
                batchDelayMs,
                failureBaseMs: CITATION_AUTHORITY_FAILURE_BASE_MS,
                idleDelayMs: CITATION_AUTHORITY_IDLE_DELAY_MS,
              }
            : {
                outcome,
                consecutiveFailures,
                batchDelayMs,
                failureBaseMs: CITATION_AUTHORITY_FAILURE_BASE_MS,
                idleDelayMs: CITATION_AUTHORITY_IDLE_DELAY_MS,
              },
        ),
      );
    }
  })();

  // The standing citation-resolution walk: settles every citation the corpus
  // holds against the decisions it holds, continuously, because the answer
  // changes as the crawl proceeds. A decision arriving under a key nothing
  // matched makes unmatched citations resolvable; a second decision under a
  // key that had one holder retracts the edge drawn to the first. Both are put
  // back in the queue by the ingestion pipeline, so the queue never
  // permanently empties.
  //
  // Overlapping runner replicas during a rolling deployment take a
  // transaction-scoped advisory lock per batch, so the replacement finds the
  // walk held and asks again rather than duplicating its work.
  const citationResolutionLoop = (async () => {
    if (!LEGAL_ATLAS_RUNNER_ENV.caseLawCitationResolutionEnabled) {
      return;
    }
    const batchSize = LEGAL_ATLAS_RUNNER_ENV.citationResolutionBatchSize;
    const batchDelayMs = LEGAL_ATLAS_RUNNER_ENV.citationResolutionBatchDelayMs;
    logInfo(
      `[citation-resolution] Enabled (${batchSize} citations per ${batchDelayMs}ms)`,
    );
    await runCitationResolutionDrain({
      settleBatch: async (): Promise<CitationResolutionStep> => {
        const signal = AbortSignal.any([
          drainController.signal,
          AbortSignal.timeout(BACKFILL_HARD_DEADLINE_MS),
        ]);
        const batch = await runWithHardDeadline(
          "citation-resolution",
          BACKFILL_HARD_DEADLINE_MS,
          async () =>
            await tryResolveCitationBatch({
              limit: batchSize,
              signal,
              resolveBatch: async (limit) =>
                await tryResolveCitationBatchInTransaction(backfillDb, {
                  limit,
                }),
            }),
        );
        switch (batch.type) {
          case "busy":
            return { type: CITATION_RESOLUTION_STEP.BUSY };
          case "aborted":
            return batch.counts.scanned === 0
              ? { type: CITATION_RESOLUTION_STEP.DRAINED }
              : {
                  type: CITATION_RESOLUTION_STEP.SETTLED,
                  counts: batch.counts,
                };
          case "settled":
            return batch.counts.scanned === 0
              ? { type: CITATION_RESOLUTION_STEP.DRAINED }
              : {
                  type: CITATION_RESOLUTION_STEP.SETTLED,
                  counts: batch.counts,
                };
          default: {
            batch satisfies never;
            return panic(
              `Unhandled citation batch outcome: ${JSON.stringify(batch)}`,
            );
          }
        }
      },
      // Bounded like the batch is. A rejection is safe — the loop catches it
      // and reports the window anyway — but a hang is not: the summary flush
      // is awaited inside the walk, so a gauge query that never returns parks
      // the whole thing. The database's statement timeout normally covers
      // this, and `DB_BACKFILL_TRANSACTION_TIMEOUT_MS=0` deliberately removes
      // that cover.
      readPending: async () =>
        await runWithHardDeadline(
          "citation-resolution-gauge",
          BACKFILL_HARD_DEADLINE_MS,
          async () => await countPendingCitations(backfillDb),
        ),
      errorTag,
      isDraining,
      now: () => Temporal.Now.instant().epochMilliseconds,
      report: (summary) => {
        // Work waiting and nothing examined is the one outcome a log of
        // successes cannot express, so it leaves a structured record of its
        // own rather than a number inside the line below.
        if (summary.idleContradictionWindows !== null) {
          logger.error("case_law.citation_resolution.idle_contradiction", {
            pending: summary.pending ?? 0,
            windows: summary.idleContradictionWindows,
            lastErrorType: summary.lastErrorTag ?? "none",
            ...summary.lastErrorPgFields,
          });
        }
        // A citing jurisdiction with no declared resolution policy is a
        // registry gap, not sweep noise: those citations are never examined,
        // and the fix is a declaration.
        if (summary.undeclaredJurisdiction > 0) {
          logger.error("case_law.citation_resolution.undeclared_jurisdiction", {
            citations: summary.undeclaredJurisdiction,
          });
        }
        logInfo(
          `[citation-resolution] case_law.citation_resolution.swept ` +
            `batches=${summary.batches} ` +
            `scanned=${summary.scanned} ` +
            `resolved=${summary.resolved} ` +
            `unmatched=${summary.unmatched} ` +
            `ambiguous=${summary.ambiguous} ` +
            `jurisdictionBlocked=${summary.jurisdictionBlocked} ` +
            `undeclaredJurisdiction=${summary.undeclaredJurisdiction} ` +
            `pending=${summary.pending ?? "unknown"} ` +
            `drained=${summary.drained} ` +
            `busy=${summary.busy} ` +
            `errored=${summary.errored} ` +
            `lastErrorType=${summary.lastErrorTag ?? "none"}`,
        );
      },
      sleep: async (ms) => {
        await Bun.sleep(ms);
      },
      timing: { ...CITATION_RESOLUTION_DRAIN_TIMING, batchDelayMs },
    });
  })();

  // Legislation pg-fts projection loop (mirrors searchIndexLoop). The
  // corpus daemon maintains both families' search projections.
  const legislationSearchIndexLoop = (async () => {
    // Ungated, unlike its case-law sibling: legislation stays dual-write by
    // scope decision, so its rows always carry the text this projection
    // needs and it must always keep building.
    let pollMs = SEARCH_INDEX_INTERVAL_MS;
    while (true) {
      if (isDraining()) {
        return;
      }
      await Bun.sleep(pollMs);
      if (isDraining()) {
        return;
      }
      try {
        const { found, indexed } = await runWithHardDeadline(
          "legislation-search-index",
          SEARCH_INDEX_HARD_DEADLINE_MS,
          async () =>
            await backfillLegislationSearchIndex(
              backfillDb,
              SEARCH_INDEX_BATCH_SIZE,
            ),
        );
        pollMs =
          found === 0
            ? backoffDelay(1, {
                baseMs: pollMs,
                maxMs: SEARCH_INDEX_IDLE_MAX_MS,
              })
            : SEARCH_INDEX_INTERVAL_MS;
        if (indexed > 0) {
          logInfo(`[legislation-search-index] Indexed ${indexed} documents`);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (isTransientConnectionError(error)) {
          logError(
            `[legislation-search-index] DB connection error (will retry): ${msg}`,
          );
        } else {
          logError("[legislation-search-index] Backfill error:", error);
        }
      }
    }
  })();

  // Deferred document walks, one per adapter whose manifest declares a
  // `deferred` document stage: such an adapter ingests metadata only, so
  // every page it stores leaves decisions with nothing readable until this
  // fetches and parses their document. Continuous rather than scheduled,
  // because the fetch gap is already the constraint and an outer interval
  // could only hold it below that. Gated: these are the loops here that
  // fetch from a publisher outside an adapter crawl. Each walk paces its own
  // publisher with the configured gap.
  //
  // Overlapping runner replicas each pace their own clock, so the aggregate
  // fetch rate briefly multiplies during a rolling deployment. Accepted
  // rather than leased: the queue's per-document claims keep the work
  // correct and unduplicated, the service runs one task otherwise, and the
  // overlap is bounded by the deployment window.
  const deferredDocumentLoops = LEGAL_ATLAS_RUNNER_ENV.skDocumentBackfillEnabled
    ? listDeferredDocumentDrains().map(
        async ({ adapterKey, processDocument }) => {
          const fetchDelayMs = LEGAL_ATLAS_RUNNER_ENV.skDocumentFetchDelayMs;
          logInfo(
            `[deferred-documents] Enabled source=${adapterKey} (one fetch per ${fetchDelayMs}ms)`,
          );
          await runDeferredDocumentDrain({
            documentObservations: {
              source: adapterKey,
              observe: async (observation) => {
                if (observation.event === DOCUMENT_FETCH_EVENT.window) {
                  await logDocumentStageObservation(observation);
                }
              },
              hasPending: async () => {
                const pending = await Result.tryPromise({
                  try: async () =>
                    await hasPendingDeferredDocuments(backfillDb, adapterKey),
                  catch: (error) => error,
                });
                if (Result.isError(pending)) {
                  await logDocumentStageObservation(
                    documentFetchErrorOutcome(adapterKey, pending.error),
                  );
                  throw pending.error;
                }
                return pending.value;
              },
            },
            queue: createPendingDocumentQueue({
              loaders: scopedPendingDocumentTierLoaders(backfillDb, adapterKey),
              pageSize: DEFERRED_DOCUMENT_PAGE_SIZE,
              requestedPollIntervalMs:
                DEFERRED_DOCUMENT_REQUESTED_POLL_INTERVAL_MS,
            }),
            // The unit bounds itself (download timeout, wall-clock budget) and
            // the transaction handle bounds its writes; the hard deadline is the
            // same backstop the other loops carry, for a future await that slips
            // in unbounded and would otherwise park the walk forever.
            fetchDocument: async (decision, onDocumentObservation) =>
              await runWithHardDeadline(
                `deferred-documents ${adapterKey}`,
                BACKFILL_HARD_DEADLINE_MS,
                async () =>
                  await processDocument({
                    onDocumentObservation,
                    decisionId: decision.id,
                    scopedDb: backfillDb,
                    signal: startDocumentFetchBudget(),
                  }),
              ),
            isDraining,
            now: () => Temporal.Now.instant().epochMilliseconds,
            report: (summary) => {
              logInfo(
                `[deferred-documents] case_law.deferred_documents.swept ` +
                  `source=${adapterKey} ` +
                  `attempted=${summary.attempted} ` +
                  `filled=${summary.filled} ` +
                  `unavailable=${summary.unavailable} ` +
                  `claimed=${summary.claimed} ` +
                  `superseded=${summary.superseded} ` +
                  `deferred=${summary.deferred} ` +
                  `parked=${summary.parked} ` +
                  `publisherStatus=${summary.failures["publisher-status"]} ` +
                  `network=${summary.failures.network} ` +
                  `tooLarge=${summary.failures["too-large"]} ` +
                  `unparseable=${summary.failures.unparseable} ` +
                  `lastFailure=${summary.lastFailureDetail ?? "none"} ` +
                  `failed=${summary.failed} ` +
                  `lastErrorType=${summary.failed === 0 ? "none" : errorTag(summary.lastError)} ` +
                  `lastErrorKind=${summary.lastErrorDiagnostic?.kind ?? "none"} ` +
                  `lastHttpStatus=${summary.lastErrorDiagnostic?.httpStatus ?? "none"} ` +
                  `lastHttpStatusClass=${summary.lastErrorDiagnostic?.httpStatusClass ?? "none"}`,
              );
            },
            sleep: async (ms) => {
              await Bun.sleep(ms);
            },
            timing: { ...DEFERRED_DOCUMENT_DRAIN_TIMING, fetchDelayMs },
          });
        },
      )
    : [];

  // The standing listing reconciliation: for every source whose adapter can
  // be asked what its publisher lists for a slice, keep verifying that what is
  // listed is held, ingest the misses, and park what repeatedly refuses so the
  // hunt reaches a fixed point instead of re-fetching the same unservable
  // document forever. On unless a deployment turns it off.
  //
  // Each unit takes the source's ingestion lease, so overlapping runner
  // replicas during a rolling deployment cannot interleave two writers on one
  // source; the replacement simply finds the source leased and asks again.
  const reconciliationLoop = (async () => {
    if (!LEGAL_ATLAS_RUNNER_ENV.caseLawReconciliationEnabled) {
      return;
    }
    const fetchDelayMs = LEGAL_ATLAS_RUNNER_ENV.reconciliationFetchDelayMs;
    const reconcilable: ReconciliationSource[] = [];
    // One governor for every source's walks and owed-item batches: the turns
    // are serial, and the database they read and write is shared. A held
    // source's turns come back no later than the loop's longest idle sleep.
    const { admitOwedBatch, listingAdmission } =
      createReconciliationLoadGovernor(
        reconciliationLoadGovernorInputs(ingestionDb),
      );
    let nextExpirySweep = 0;
    const expire = async () => {
      const at = new Date();
      if (at.getTime() >= nextExpirySweep) {
        nextExpirySweep = at.getTime() + SOURCE_LEASE_RENEWAL_TIMEOUT_MS;
        await expireReconciliationContinuations(
          backfillDb,
          at,
          listingAdmission,
        );
      }
    };
    for (const { adapterKey, name } of SOURCES) {
      const adapter = getAdapter(adapterKey);
      const reconciliation = adapter?.reconciliation;
      // Every case-law adapter implements the capability. Absence here means
      // the configured source key has no registered adapter.
      if (reconciliation === undefined) {
        continue;
      }
      const source = await ensureSource(adapterKey, name, null);
      // One schedule per source, living as long as this process: a slice whose
      // walk threw is held out of that source's selection order until its
      // retry comes due, so it cannot be handed back on every turn.
      const sliceRetries: SliceRetrySchedule = new Map();
      // When this source's previous turn began in this process, so each turn
      // logs the rotation it waited.
      let previousTurnAtMs: number | undefined;
      reconcilable.push({
        adapterKey,
        runWorkUnit: async () => {
          const sleep = async (ms: number) => {
            await Bun.sleep(ms);
          };
          const turnAtMs = Temporal.Now.instant().epochMilliseconds;
          const sinceLastTurnMs =
            previousTurnAtMs === undefined
              ? undefined
              : turnAtMs - previousTurnAtMs;
          previousTurnAtMs = turnAtMs;
          const outcome = await runReconciliationWorkUnit({
            adapterKey,
            sourceId: source.id,
            reconciliation,
            reparseStoredRaw: adapter?.reparseStoredRaw,
            scopedDb: backfillDb,
            now: () => new Date(),
            sinceLastTurnMs,
            fetchDelayMs,
            sleep,
            sliceRetries,
            signal: drainController.signal,
            databaseWindowMs:
              LEGAL_ATLAS_RUNNER_ENV.dbBackfillTransactionTimeoutMs +
              BACKFILL_DEADLINE_TRANSACTION_GRACE_MS,
            admitOwedBatch,
            listingAdmission,
            admitTurn: async ({ signal, run }) => {
              await expire();
              return await run({
                reconciliation,
                signal: AbortSignal.any([signal, drainController.signal]),
                sleep,
              });
            },
            onAbandonedTurn: reconciliationHealth.record,
          });
          switch (outcome.type) {
            case "worked":
            case "yielded":
              return {
                turn: RECONCILIATION_TURN.WORKED,
                counts: outcome.summary,
              };
            case "leased":
              return { turn: RECONCILIATION_TURN.LEASED };
            case "crawl-held":
              return { turn: RECONCILIATION_TURN.CRAWL_HELD };
            case "idle":
              return { turn: RECONCILIATION_TURN.IDLE };
            case "misconfigured":
              return { turn: RECONCILIATION_TURN.MISCONFIGURED };
            case "aborted":
              return outcome.cause?.type === "lease-lost"
                ? {
                    turn: RECONCILIATION_TURN.LEASE_LOST,
                    leaseRenewalUnconfirmed:
                      outcome.cause.reason === "unconfirmed",
                  }
                : {
                    turn: RECONCILIATION_TURN.ABORTED,
                    retrySource:
                      (outcome.cause?.type === "phase-wedge" ||
                        outcome.cause?.type === "turn-deadline") &&
                      outcome.cause.unit !== "slice",
                  };
            default: {
              outcome satisfies never;
              return panic(
                `Unhandled reconciliation outcome: ${JSON.stringify(outcome)}`,
              );
            }
          }
        },
      });
    }
    if (reconcilable.length === 0) {
      return;
    }
    logInfo(
      `[reconciliation] Enabled for ${reconcilable
        .map(({ adapterKey }) => adapterKey)
        .join(", ")} (one fetch per ${fetchDelayMs}ms)`,
    );
    await runCaseLawReconciliationLoop({
      sources: reconcilable,
      isDraining,
      now: () => Temporal.Now.instant().epochMilliseconds,
      report: (summary) => {
        logInfo(
          `[reconciliation] case_law.reconciliation.swept ` +
            `worked=${summary.worked} ` +
            `idle=${summary.idle} ` +
            `leased=${summary.leased} crawlHeld=${summary.crawlHeld} ` +
            `leaseLost=${summary.leaseLost} ` +
            `misconfigured=${summary.misconfigured} ` +
            `listed=${summary.listed} ` +
            `keyable=${summary.keyable} ` +
            `unidentifiable=${summary.unidentifiable} ` +
            `held=${summary.heldBefore} ` +
            `scheduled=${summary.scheduled} ` +
            `written=${summary.written} ` +
            `parked=${summary.parked} ` +
            `terminal=${summary.terminal} ` +
            `resolved=${summary.resolved} ` +
            `deferred=${summary.deferred} ` +
            `pruned=${summary.pruned} ` +
            `failed=${summary.failed} ` +
            `errored=${summary.errored} ` +
            `erroredSources=${summary.erroredSources.join(",") || "none"} ` +
            `lastErrorType=${summary.errored === 0 ? "none" : errorTag(summary.lastError)}`,
        );
      },
      sleep: async (ms) => {
        await Bun.sleep(ms);
      },
      timing: { ...RECONCILIATION_LOOP_TIMING, unitDelayMs: fetchDelayMs },
    });
  })();

  // Publisher-reported totals: the denominator held-vs-total coverage is
  // measured against. Only some publishers expose a count; those adapters
  // are asked here, and the rest keep the figure an operator recorded. The
  // cadence is when a source was last recorded or asked, not this loop's
  // interval, so a deployment neither loses a cycle nor re-asks every
  // publisher on boot.
  const sourceTotalLoop = (async () => {
    const now = () => Temporal.Now.instant().epochMilliseconds;
    // The enabled set, not the registry: a poll is an external request like
    // any other, so it must not reach a publisher an operator disabled.
    const pollableAdapters = SOURCES.flatMap(({ adapterKey }) => {
      const adapter = getAdapter(adapterKey);
      if (adapter === undefined) {
        logError(
          `[source-totals] No adapter registered for source ${adapterKey}`,
        );
        return [];
      }
      return [adapter];
    });

    await runSourceTotalPoll({
      adapters: pollableAdapters,
      isDraining,
      now,
      probeHeldTotal: async (adapterKey, minimumHoldMs, probe) => {
        const source = await findCaseLawSource(adapterKey);
        if (source === undefined || !source.enabled) {
          return null;
        }
        return await probeSourceTotalUnderPublisherHold({
          now,
          probe,
          withLease: async (work) =>
            await withSourceTotalProbeLease(
              {
                isDraining,
                minimumHoldMs,
                scopedDb: ingestionDb,
                sourceId: source.id,
              },
              work,
            ),
        });
      },
      readTotals: async () => await readSourceReportedTotals(ingestionDb),
      recordTotal: async ({ adapterKey, asOf, basis, total }) =>
        await setSourceReportedTotal({
          scopedDb: ingestionDb,
          adapterKey,
          total,
          asOf,
          origin: sourceTotalOriginOf(basis),
          // The sweep reads the publisher at the moment its figure describes.
          readAt: asOf,
        }),
      recordUnreadable: async (unreadable) => {
        await recordSourceReportedTotalUnreadable({
          scopedDb: ingestionDb,
          ...unreadable,
        });
      },
      report: (summary) => {
        // An adapter the sources table does not carry is registry drift: a
        // number was read from a publisher and then had nowhere to go. That
        // is a defect, not sweep noise, so it leaves a structured record of
        // its own rather than a count inside the line below.
        if (summary.unknownSource > 0) {
          logger.error("case_law.source_totals.unknown_source", {
            "caseLawSourceTotals.unknownSource": summary.unknownSource,
          });
        }
        logInfo(
          `[source-totals] case_law.source_totals.polled ` +
            `polled=${summary.polled} ` +
            `recorded=${summary.recorded} ` +
            `noCount=${summary.noCount} ` +
            `failed=${summary.failed} ` +
            `unknownSource=${summary.unknownSource} ` +
            `lastErrorType=${summary.lastErrorTag ?? "none"}`,
        );
      },
      sleep: async (ms) => {
        await Bun.sleep(ms);
      },
      timing: SOURCE_TOTAL_POLL_TIMING,
    });
  })();

  // Stored counts: one refresh turn per pass on a deadline of its own, the
  // only path that counts, so a count never waits for a cycle that happens to
  // end with time to spare.
  const storedTotalLoop = (async () => {
    while (true) {
      if (isDraining()) {
        return;
      }
      await Bun.sleep(SOURCE_STORED_TOTAL_GLOBAL_SPACING);
      if (isDraining()) {
        return;
      }
      // The turn observes its own failures and returns how it ended.
      await runSourceStoredTotalMaintenanceTurn(getStoredTotalMaintenance(), {
        abortEarlyOn: [drainController.signal],
      });
    }
  })();

  await Promise.all([
    ...adapterLoops,
    healthLoop,
    storedTotalLoop,
    searchIndexLoop,
    citationResolutionLoop,
    citationAuthorityLoop,
    legislationSearchIndexLoop,
    ...deferredDocumentLoops,
    reconciliationLoop,
    sourceTotalLoop,
  ]);
  return 0;
};
