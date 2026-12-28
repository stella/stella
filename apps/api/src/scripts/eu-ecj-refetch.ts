import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import { withPublisherRequestRateLimit } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import type { RegisteredPublisherGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { printError } from "@stll/errors";

import { caseLawSources } from "@/api/db/schema";
import {
  ECJ_LISTING_TIMEOUT_MS,
  isValidCelex,
  listCelexVariants,
  readDecisionsByCelex,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  isHeldPublisherPartDeferral,
  withPublisherPartSource,
} from "@/api/handlers/case-law/ingestion/pipeline/held-publisher-part";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { createSourceContractResolver } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import {
  type CaseLawIngestionHandle,
  enterCaseLawMaintenanceLane,
} from "@/api/lib/case-law/maintenance-lane";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { holdCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import {
  openEcjFormexRefreshSource,
  runEcjFormexRefresh,
} from "@/api/scripts/eu-ecj-formex-refresh";
import { runEuEcjLanguageBackfill } from "@/api/scripts/eu-ecj-language-backfill";
import { fenceCaseLawSourceTransactions } from "@/api/scripts/eu-ecj-maintenance/journal";
import { operatorFlags } from "@/api/scripts/operator-flags";
import { openScriptStop } from "@/api/scripts/script-stop";

/**
 * Refresh named EU decisions through the ingestion pipeline. Full refetches
 * take a CELEX list; Formex refreshes take stored row or document identities
 * and request only the manifestation named in each row's stored notice.
 *
 * Formex runs journal each outcome durably and release both the maintenance
 * lane and source ingestion lease between batches. Reuse --results-out to
 * recover after interruption, optionally with --after <row-id>.
 * A publisher rate-limit stop exits 1, matching a halted or stopped full
 * refetch.
 *
 * bun run src/scripts/eu-ecj-refetch.ts --formex-only --ids-file ids.txt \
 *   --apply --results-out results.jsonl --requests-per-second 1
 */

const DEFAULT_DELAY_MS = 500;
/** Consecutive failed CELEX before the run halts; mirrors the crawl. */
const FAILURE_HALT_THRESHOLD = 10;
/** Whole-CELEX budget: one listing plus every language variant behind it. */
const CELEX_FETCH_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_FAILED_OUT = "eu-ecj-refetch-failed.json";

const USAGE = `Usage: bun run src/scripts/eu-ecj-refetch.ts [options]

  --formex-only       Replace only Formex from the stored notice.
  --ids-file <path>    Row ids or CELEX:lang, one per line (Formex mode).
  --results-out <path> Per-row JSONL results; required with Formex --apply.
                       Keep its .pending.json sidecar when resuming.
  --requests-per-second <n> Publisher requests per second (default 2, max 2).
  --census <path>      Census report whose refetchableCelex list is visited.
  --celex <a,b,c>      Visit these CELEX numbers instead of a census file.
  --celex-file <path>  Visit the JSON string array in this file (e.g. a
                       previous run's failed set).
  --apply              Fetch and write. Formex dry runs fetch without writing.
  --limit <n>          Maximum CELEX or stored rows to visit this run.
  --after <id>         Resume after a CELEX or Formex row id (sorted order).
  --delay-ms <n>       Pause between decisions (default ${DEFAULT_DELAY_MS}).
  --failed-out <path>  Where failed CELEX are written (default ${DEFAULT_FAILED_OUT}).
  --missing-languages  Instead: fill in language versions no row holds, month
                       by month (see --missing-languages --help).
  --maintenance       Run a bounded maintenance mode (see --maintenance --help).

A publisher rate-limit stop exits 1; resume after its reported cooldown.`;

type FormexOnlyOptions = {
  publisherGate: RegisteredPublisherGate;
  flagValue: ReturnType<typeof operatorFlags>["flagValue"];
  apply: boolean;
  limit: number | null;
  after: string | null;
  resultsOut: string | undefined;
};
type StoredFormexRefreshOptions = Omit<FormexOnlyOptions, "flagValue"> & {
  idsFile: string;
};

type AcquireFormexBatchOptions<TDb, TLease> = {
  enterLane: () => Promise<{ ingestionDb: TDb; release: () => Promise<void> }>;
  acquireSourceLease: (
    ingestionDb: TDb,
  ) => Promise<{ lease: TLease; release: () => Promise<void> } | null>;
};

export const acquireFormexBatch = async <TDb, TLease>({
  enterLane,
  acquireSourceLease,
}: AcquireFormexBatchOptions<TDb, TLease>): Promise<{
  ingestionDb: TDb;
  sourceLease: TLease;
  release: () => Promise<void>;
} | null> => {
  const lane = await enterLane();
  let held: Awaited<ReturnType<typeof acquireSourceLease>>;
  try {
    held = await acquireSourceLease(lane.ingestionDb);
  } catch (error) {
    await lane.release();
    throw error;
  }
  if (held === null) {
    await lane.release();
    return null;
  }
  return {
    ingestionDb: lane.ingestionDb,
    sourceLease: held.lease,
    release: async () => {
      try {
        await held.release();
      } finally {
        await lane.release();
      }
    },
  };
};

const runStoredFormexRefresh = async ({
  publisherGate,
  idsFile,
  apply,
  limit,
  after,
  resultsOut,
}: StoredFormexRefreshOptions) => {
  await refreshS3();
  if (apply) {
    await refreshCorpusS3();
  }
  const resultsPath = resultsOut ?? "eu-ecj-refetch-results.jsonl";
  using stop = openScriptStop(process, ["SIGINT", "SIGTERM"]);
  const { signal } = stop;
  const { ingestionDb, source } = await openEcjFormexRefreshSource(signal);
  if (source === undefined) {
    console.error("No case-law source configured for adapter eu-ecj");
    return null;
  }
  return await runEcjFormexRefresh({
    publisherGate,
    signal,
    ingestionDb,
    sourceId: source.id,
    idsFile,
    resultsOut: resultsPath,
    apply,
    after,
    limit,
    acquireBatch: async () =>
      await acquireFormexBatch({
        enterLane: async () =>
          await enterCaseLawMaintenanceLane({ mode: "until-stopped", signal }),
        acquireSourceLease: async (batchDb) =>
          await holdCaseLawSourceIngestionLease({
            scopedDb: batchDb,
            sourceId: source.id,
          }),
      }),
  });
};

const runFormexOnly = async ({
  publisherGate,
  flagValue,
  apply,
  limit,
  after,
  resultsOut,
  refresh,
}: FormexOnlyOptions & {
  refresh: typeof runStoredFormexRefresh;
}): Promise<number> => {
  const idsFile = flagValue("ids-file");
  if (
    idsFile === undefined ||
    ["celex", "celex-file", "census"].some(
      (name) => flagValue(name) !== undefined,
    )
  ) {
    console.error(
      "--formex-only requires --ids-file and cannot use CELEX list flags",
    );
    return 1;
  }
  const summary = await refresh({
    publisherGate,
    idsFile,
    apply,
    limit,
    after,
    resultsOut,
  });
  if (summary === null) {
    return 1;
  }
  const resultsPath = resultsOut ?? "eu-ecj-refetch-results.jsonl";
  switch (summary.type) {
    case "complete":
      console.log(
        JSON.stringify({
          type: summary.type,
          rows: summary.results.length,
          resultsOut: resultsPath,
        }),
      );
      return 0;
    case "rate-limited":
      console.log(
        JSON.stringify({
          type: summary.type,
          rows: summary.results.length,
          blockedId: summary.blockedId,
          resumeAfter: summary.resumeAfter,
          cooldownUntilEpochMs: summary.cooldownUntilEpochMs,
        }),
      );
      console.log(
        summary.resumeAfter === null
          ? "Resume with the same arguments and no --after cursor."
          : `Resume with the same arguments and --after ${summary.resumeAfter}.`,
      );
      return 1;
    default:
      summary satisfies never;
      return panic("Unhandled Formex refresh summary");
  }
};

type CelexInputOptions = {
  censusPath: string | undefined;
  celexFlag: string | undefined;
  celexFilePath: string | undefined;
};
const loadRequestedCelex = async ({
  censusPath,
  celexFlag,
  celexFilePath,
}: CelexInputOptions): Promise<string[]> => {
  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");

  const isCensusReport = (
    value: unknown,
  ): value is { refetchableCelex: string[] } =>
    typeof value === "object" &&
    value !== null &&
    "refetchableCelex" in value &&
    isStringArray(value.refetchableCelex);

  return await (async (): Promise<string[]> => {
    if (celexFlag !== undefined) {
      return celexFlag.split(",").map((celex) => celex.trim());
    }
    if (celexFilePath !== undefined) {
      const parsed: unknown = JSON.parse(await Bun.file(celexFilePath).text());
      if (!isStringArray(parsed)) {
        console.error(`${celexFilePath} is not a JSON array of CELEX strings`);
        process.exit(1);
      }
      return parsed;
    }
    if (censusPath === undefined) {
      return panic("exactly one CELEX source was checked above");
    }
    const parsed: unknown = JSON.parse(await Bun.file(censusPath).text());
    if (!isCensusReport(parsed)) {
      console.error(`${censusPath} is not a census report`);
      process.exit(1);
    }
    return parsed.refetchableCelex;
  })();
};

const validateRequestedCelex = (
  requestedCelex: readonly string[],
  after: string | null,
): void => {
  // Validated here, before the lease: a malformed entry deep in the plan
  // would otherwise burn the consecutive-failure budget mid-run and could
  // halt a valid recovery.
  const malformed = requestedCelex.filter((celex) => !isValidCelex(celex));
  if (malformed.length > 0) {
    console.error(
      `Invalid CELEX number(s): ${malformed.slice(0, 5).join(", ")}${malformed.length > 5 ? ` (+${malformed.length - 5} more)` : ""}`,
    );
    process.exit(1);
  }
  if (after !== null && !isValidCelex(after)) {
    console.error(`--after must be a CELEX number, got: ${after}`);
    process.exit(1);
  }
};

type CelexRunOptions = {
  publisherGate: RegisteredPublisherGate;
  delayMs: number;
  failedOutPath: string;
};
type CelexRefreshOptions = Omit<FormexOnlyOptions, "resultsOut"> &
  CelexRunOptions;
type ReadCelexUnderLeaseOptions = {
  celex: string;
  publisherGate: RegisteredPublisherGate;
  sourceLease: Pick<CaseLawSourceIngestionLease, "beforeRemoteEffect">;
  counts: { variantsExpected: number };
  signal: AbortSignal;
};
const readCelexUnderLease = async ({
  celex,
  publisherGate,
  sourceLease,
  counts,
  signal,
}: ReadCelexUnderLeaseOptions) => {
  // The expected listing count detects variants missing from the full read.
  const expected = await sourceLease.beforeRemoteEffect(
    async () =>
      await listCelexVariants({
        publisherGate,
        celexNumbers: [celex],
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(ECJ_LISTING_TIMEOUT_MS),
        ]),
      }),
  );
  signal.throwIfAborted();
  counts.variantsExpected += expected.length;
  const results = await sourceLease.beforeRemoteEffect(
    async () =>
      await readDecisionsByCelex({
        publisherGate,
        celexNumbers: [celex],
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(CELEX_FETCH_TIMEOUT_MS),
        ]),
      }),
  );
  return { expected, results };
};

type CelexRefetchResult =
  | { type: "completed" }
  | { type: "completed-with-deferrals"; deferredCelex: readonly string[] }
  | { type: "halted"; reason: string; deferredCelex: readonly string[] };

export const createCelexRefetchTracker = () => {
  const failed: string[] = [];
  const deferred: string[] = [];
  let consecutiveFailures = 0;
  return {
    failed,
    deferred,
    consecutiveFailures: () => consecutiveFailures,
    async visit(celex: string, refetch: () => Promise<"failed" | "completed">) {
      let outcome: "failed" | "completed";
      try {
        outcome = await refetch();
      } catch (error) {
        if (isHeldPublisherPartDeferral(error)) {
          deferred.push(celex);
          console.error(`${celex}: deferred while a publisher part is held`);
          return "deferred";
        }
        outcome = "failed";
        printError(`${celex}: failed`, error);
      }
      if (outcome === "failed") {
        failed.push(celex);
        consecutiveFailures += 1;
      } else {
        consecutiveFailures = 0;
      }
      return outcome;
    },
    finish(reason: string | null): CelexRefetchResult {
      if (reason !== null) {
        return { type: "halted", reason, deferredCelex: deferred };
      }
      return deferred.length === 0
        ? { type: "completed" }
        : { type: "completed-with-deferrals", deferredCelex: deferred };
    },
  };
};

type CelexRefetchCounts = {
  visited: number;
  variantsExpected: number;
  variantsFetched: number;
  complete: number;
  retryable: number;
  missingVariants: number;
};

type CelexWalkReport = {
  result: CelexRefetchResult;
  lastVisited: string | null;
  counts: CelexRefetchCounts;
  planned: number;
  tracker: ReturnType<typeof createCelexRefetchTracker>;
  failedOutPath: string;
};

/** Prints what became of the run and keeps the failed CELEX; the exit code. */
const reportCelexWalk = async ({
  result,
  lastVisited,
  counts,
  planned,
  tracker,
  failedOutPath,
}: CelexWalkReport): Promise<number> => {
  const failedCelex = tracker.failed;
  console.log("--- outcomes ---");
  console.log(`celex visited:     ${counts.visited} of ${planned}`);
  console.log(`celex deferred:    ${tracker.deferred.length}`);
  console.log(JSON.stringify(result));
  console.log(`variants listed:   ${counts.variantsExpected}`);
  console.log(`variants fetched:  ${counts.variantsFetched}`);
  console.log(`written:           ${counts.complete}`);
  console.log(`retryable:         ${counts.retryable}`);
  console.log(`variants missing:  ${counts.missingVariants}`);
  if (failedCelex.length > 0) {
    await Bun.write(failedOutPath, `${JSON.stringify(failedCelex, null, 2)}\n`);
    console.log(`celex failed:      ${failedCelex.length} → ${failedOutPath}`);
    console.log(`retry them with:   --celex-file ${failedOutPath} --apply`);
  }
  if (result.type === "halted") {
    console.log(`halted:            ${result.reason}`);
  }
  if (lastVisited !== null && counts.visited < planned) {
    console.log(`resume with:       --after ${lastVisited}`);
  }
  return result.type === "halted" ? 1 : 0;
};

type RefetchPlannedOptions = CelexRunOptions & {
  plan: readonly string[];
  ingestionDb: CaseLawIngestionHandle;
  stop: ReturnType<typeof openScriptStop>;
};

/** Visits the planned CELEX under the lane its caller holds. */
const refetchPlanned = async ({
  plan,
  ingestionDb,
  stop,
  publisherGate,
  delayMs,
  failedOutPath,
}: RefetchPlannedOptions): Promise<number> => {
  await refreshS3();
  await refreshCorpusS3();

  const source = (
    await ingestionDb((tx) =>
      tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.EU_ECJ))
        .limit(1),
    )
  ).at(0);
  if (!source) {
    console.error("No case-law source configured for adapter eu-ecj");
    return 1;
  }

  const held = await holdCaseLawSourceIngestionLease({
    scopedDb: ingestionDb,
    sourceId: source.id,
  });
  if (held === null) {
    console.error(
      "Source eu-ecj is being ingested right now (lease held). Retry later.",
    );
    return 1;
  }
  const sourceLease = held.lease;
  const fencedDb = fenceCaseLawSourceTransactions(ingestionDb, sourceLease);

  stop.signal.addEventListener("abort", () => {
    console.error("interrupt received; finishing the current decision…");
  });
  const stopped = () => stop.signal.aborted;
  /** The pause between two CELEX; a stop ends it, and the loop then asks. */
  const pause = async () => {
    await Promise.allSettled([stop.sleep(delayMs)]);
  };

  const resolveSourceContract = createSourceContractResolver(ingestionDb);

  const counts = {
    visited: 0,
    variantsExpected: 0,
    variantsFetched: 0,
    complete: 0,
    retryable: 0,
    missingVariants: 0,
  };
  const tracker = createCelexRefetchTracker();
  const failedCelex = tracker.failed;
  let walk: { result: CelexRefetchResult; lastVisited: string | null };
  try {
    walk = await withPublisherPartSource(fencedDb, source.id, async () => {
      let lastAttempted: string | null = null;
      for (const celex of plan) {
        if (stopped()) {
          return {
            result: tracker.finish("interrupted"),
            lastVisited: lastAttempted,
          };
        }
        if (tracker.consecutiveFailures() >= FAILURE_HALT_THRESHOLD) {
          return {
            result: tracker.finish(
              `${FAILURE_HALT_THRESHOLD} consecutive CELEX failed`,
            ),
            lastVisited: lastAttempted,
          };
        }
        counts.visited += 1;
        lastAttempted = celex;
        const outcome = await tracker.visit(celex, async () => {
          let celexFailed = false;
          const { expected, results } = await readCelexUnderLease({
            celex,
            publisherGate,
            sourceLease,
            counts,
            signal: stop.signal,
          });
          if (results.length < expected.length) {
            // The missing variants stay stored as they were; the CELEX goes to
            // the failed set so a retry revisits every variant.
            counts.missingVariants += expected.length - results.length;
            celexFailed = true;
            console.error(
              `${celex}: fetched ${results.length} of ${expected.length} listed variants`,
            );
          }
          for (const decision of results) {
            await sourceLease.beforeDatabaseMark();
            if (stopped()) {
              // Its other variants stay as they were, so a retry revisits it.
              celexFailed = true;
              break;
            }
            counts.variantsFetched += 1;
            // db-await-in-loop: lease-guarded counter: every write needs its own monotonic observation order
            const observationOrder = await allocateSourceObservationOrder({
              leaseToken: sourceLease.leaseToken,
              scopedDb: ingestionDb,
              sourceId: source.id,
            });
            // db-await-in-loop: per-decision ingest pipeline, ordered by the observation number allocated just above
            const written = await processDecision(
              {
                input: decision,
                sourceId: source.id,
                scopedDb: fencedDb,
                observedAt: new Date(),
                observationOrder,
                refresh: DECISION_REFRESH.ALWAYS,
              },
              resolveSourceContract,
            );
            if (written.isErr()) {
              celexFailed = true;
              printError(`${celex}: failed`, written.error);
              continue;
            }
            const processed = written.value;
            switch (processed.status) {
              case PROCESS_DECISION_STATUS.COMPLETE:
                counts.complete += 1;
                break;
              case PROCESS_DECISION_STATUS.RETRYABLE:
                counts.retryable += 1;
                celexFailed = true;
                console.error(
                  `${celex} (${decision.language}): retryable — ${processed.reason}`,
                );
                break;
              default:
                processed satisfies never;
                panic("Unhandled decision write status");
            }
          }
          return celexFailed ? "failed" : "completed";
        });
        if (stopped() && outcome !== "completed") {
          // Asked here too: after the last CELEX the loop asks no more.
          return {
            result: tracker.finish("interrupted"),
            lastVisited: lastAttempted,
          };
        }
        if (outcome === "deferred") {
          await pause();
          continue;
        }
        if (counts.visited % 25 === 0) {
          console.error(
            `progress: ${counts.visited}/${plan.length} celex, ${counts.complete} variants written, ${failedCelex.length} celex failed`,
          );
        }
        await pause();
      }
      return { result: tracker.finish(null), lastVisited: lastAttempted };
    });
  } finally {
    await held.release();
  }
  return await reportCelexWalk({
    ...walk,
    counts,
    planned: plan.length,
    tracker,
    failedOutPath,
  });
};

const runCelexRefresh = async ({
  publisherGate,
  flagValue,
  apply,
  limit,
  after,
  delayMs,
  failedOutPath,
}: CelexRefreshOptions): Promise<number> => {
  const censusPath = flagValue("census");
  const celexFlag = flagValue("celex");
  const celexFilePath = flagValue("celex-file");
  const sourcesGiven = [censusPath, celexFlag, celexFilePath].filter(
    (value) => value !== undefined,
  );
  if (sourcesGiven.length !== 1) {
    console.error(
      "Exactly one of --census, --celex or --celex-file is required.",
    );
    console.error(USAGE);
    process.exit(1);
  }

  const requestedCelex = await loadRequestedCelex({
    censusPath,
    celexFlag,
    celexFilePath,
  });

  validateRequestedCelex(requestedCelex, after);

  const plan = [...new Set(requestedCelex)]
    .toSorted()
    .filter((celex) => after === null || celex > after)
    .slice(0, limit ?? undefined);

  console.log(`=== EU-ECJ RE-FETCH ===`);
  console.log(`mode:        ${apply ? "apply" : "plan only"}`);
  console.log(`celex total: ${new Set(requestedCelex).size}`);
  console.log(
    `this run:    ${plan.length}${after === null ? "" : ` (after ${after})`}`,
  );
  if (!apply) {
    console.log(
      "Plan only: nothing fetched, nothing written. Re-run with --apply.",
    );
    return 0;
  }

  using stop = openScriptStop(process, ["SIGINT", "SIGTERM"]);
  const { ingestionDb, release } = await enterCaseLawMaintenanceLane({
    mode: "until-stopped",
    signal: stop.signal,
  });
  try {
    return await refetchPlanned({
      plan,
      ingestionDb,
      stop,
      publisherGate,
      delayMs,
      failedOutPath,
    });
  } finally {
    await release();
  }
};

/** Selects the missing-language-versions backfill instead of a refetch. */
const MISSING_LANGUAGES_FLAG = "--missing-languages";

/** A stop ends a wait by rejecting it; the run then ends without its report. */
const isStop = (cause: unknown) =>
  cause instanceof Error && cause.name === "AbortError";

type EuEcjRefetchOptions = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  formexRefresh?: typeof runStoredFormexRefresh;
  missingLanguages?: typeof runEuEcjLanguageBackfill;
};
export const runEuEcjRefetch = async (
  argv: readonly string[],
  options: EuEcjRefetchOptions,
): Promise<number> => {
  const running = runSelectedRefetch(argv, options);
  const ended = await Result.tryPromise({
    try: async () => await running,
    catch: (cause) => cause,
  });
  if (Result.isError(ended) && isStop(ended.error)) {
    console.error("Stopped while waiting. Run the same command to go on.");
    return 1;
  }
  return await running;
};

const runSelectedRefetch = async (
  argv: readonly string[],
  {
    publisherGate,
    formexRefresh = runStoredFormexRefresh,
    missingLanguages = runEuEcjLanguageBackfill,
  }: EuEcjRefetchOptions,
): Promise<number> => {
  if (argv[0] === "--maintenance") {
    const { runEuEcjMaintenance } =
      await import("@/api/scripts/eu-ecj-maintenance");
    return await runEuEcjMaintenance(argv.slice(1), publisherGate);
  }
  if (
    argv.some(
      (arg) => arg === "--maintenance" || arg.startsWith("--maintenance="),
    )
  ) {
    console.error(
      JSON.stringify({
        type: "incompatible-mode",
        flag: "--maintenance",
        message:
          "Use --maintenance as the first argument to enter bounded maintenance",
      }),
    );
    return 2;
  }
  if (argv.includes(MISSING_LANGUAGES_FLAG)) {
    return await missingLanguages(
      argv.filter((arg) => arg !== MISSING_LANGUAGES_FLAG),
      publisherGate,
    );
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { flagValue, hasFlag, positiveInteger } = operatorFlags(USAGE, argv);

  const rateFlag = flagValue("requests-per-second");
  const requestsPerSecond = rateFlag === undefined ? 2 : Number(rateFlag);
  if (
    !Number.isFinite(requestsPerSecond) ||
    requestsPerSecond <= 0 ||
    requestsPerSecond > 2
  ) {
    console.error("--requests-per-second must be greater than 0 and at most 2");
    return 1;
  }
  return await withPublisherRequestRateLimit({
    gateId: "cellar-eu",
    requestsPerSecond,
    operation: async () => {
      const apply = hasFlag("apply");
      const limitFlag = flagValue("limit");
      const limit =
        limitFlag === undefined ? null : positiveInteger(limitFlag, 0, "limit");
      const after = flagValue("after") ?? null;
      const delayMs = positiveInteger(
        flagValue("delay-ms"),
        DEFAULT_DELAY_MS,
        "delay-ms",
      );
      const failedOutPath = flagValue("failed-out") ?? DEFAULT_FAILED_OUT;

      const resultsOut = flagValue("results-out");
      if (apply && hasFlag("formex-only") && resultsOut === undefined) {
        console.error("--results-out is required with --apply");
        return 1;
      }
      if (hasFlag("formex-only")) {
        return await runFormexOnly({
          publisherGate,
          refresh: formexRefresh,
          flagValue,
          apply,
          limit,
          after,
          resultsOut,
        });
      }
      if (flagValue("ids-file") !== undefined || resultsOut !== undefined) {
        console.error("--ids-file and --results-out require --formex-only");
        return 1;
      }
      return await runCelexRefresh({
        publisherGate,
        flagValue,
        apply,
        limit,
        after,
        delayMs,
        failedOutPath,
      });
    },
  });
};

if (import.meta.main) {
  const publisherGate = registerSharedPublisherGate();
  process.exit(await runEuEcjRefetch(process.argv.slice(2), { publisherGate }));
}
