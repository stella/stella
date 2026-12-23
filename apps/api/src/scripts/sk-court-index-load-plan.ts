import { panic, Result } from "better-result";
import * as v from "valibot";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import type { HealthConfig } from "@stll/db-load-gate/health";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { CASE_LAW_CORPUS_MIRROR_STATUS } from "@/api/db/schema";
import { joinSkCourtIndex } from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import { buildSkNssIndexDecision } from "@/api/handlers/case-law/ingestion/adapters/sk-nss-index";
import { buildSkNssSentences } from "@/api/handlers/case-law/ingestion/adapters/sk-nss-sentences";
import {
  type BulkLoadGovernor,
  type ChunkGovernorHold,
  createChunkGovernor,
  measuredMs,
  sleepUnlessStopped,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import type { SafeId } from "@/api/lib/branded-types";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import {
  type RenewingCaseLawSourceIngestionLease,
  type WaitForSourceLeaseTimer,
  withRenewingCaseLawSourceIngestionLease,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import type {
  SkCollectionIssueError,
  SkCourtIndexHeldDecision,
  SkCourtIndexJoinOutcome,
  SkCourtIndexPdfOutcome,
  SkCourtIndexReadEntry,
  SkCourtIndexRun,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  SK_COURT_INDEX_RUN_FILES,
  SkCourtIndexRunError,
} from "@/api/scripts/sk-court-index-run-file";

/**
 * Database and publisher plan for `sk-court-index-load.ts`, without its
 * entrypoint, so the choice of records and the load itself run in tests.
 */

type CompleteRun = Extract<SkCourtIndexRun, { status: "complete" }>;

export type SkCourtIndexLoadPlan = {
  /** Records the portal and every other source lack: their text is loaded. */
  texts: readonly SkCourtIndexReadEntry[];
  /**
   * Records this source holds whose corpus write has not finished. No replay
   * covers an import source, so the load writes them again, which settles them.
   */
  unsettled: readonly SkCourtIndexReadEntry[];
  /** Records with sentences or keywords, whoever holds the decision. */
  sentences: readonly SkCourtIndexReadEntry[];
  /** Records this source holds whole; their document is not read again. */
  alreadyLoaded: number;
  /** Records the portal holds. */
  heldByPortal: number;
  /** Every record whose text is neither loaded nor held, with the reason. */
  reported: readonly SkCourtIndexJoinOutcome[];
};

/**
 * What a load would write. A text is loaded only for a decision no source
 * holds: another decision of the same file, an ambiguous or a conflicting
 * match is reported and left alone.
 */
export const planSkCourtIndexLoad = (
  run: CompleteRun,
  held: readonly SkCourtIndexHeldDecision[],
): SkCourtIndexLoadPlan => {
  const records = new Map(
    run.entries.flatMap((entry) =>
      entry.status === "read" ? [[entry.record.ecli, entry]] : [],
    ),
  );
  const recordOf = (ecli: string) =>
    records.get(ecli) ?? panic("A planned record must have been read");
  const pending = new Set(
    held.flatMap(({ corpusMirrorStatus, id }) =>
      corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING ? [id] : [],
    ),
  );
  const texts: SkCourtIndexReadEntry[] = [];
  const unsettled: SkCourtIndexReadEntry[] = [];
  const reported: SkCourtIndexJoinOutcome[] = [];
  let alreadyLoaded = 0;
  let heldByPortal = 0;
  for (const outcome of joinSkCourtIndex(run.entries, held)) {
    switch (outcome.status) {
      case "matched":
        heldByPortal += 1;
        break;
      case "not-held":
        texts.push(recordOf(outcome.ecli));
        break;
      case "held-by-other-source":
        if (
          outcome.held.some(
            ({ adapterKey }) => adapterKey !== IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
          )
        ) {
          reported.push(outcome);
        } else if (
          outcome.held.some(({ decisionId }) => pending.has(decisionId))
        ) {
          unsettled.push(recordOf(outcome.ecli));
        } else {
          alreadyLoaded += 1;
        }
        break;
      case "ambiguous":
      case "conflicting":
      case "ecli-differs":
      case "unreadable":
        reported.push(outcome);
        break;
      default:
        outcome satisfies never;
        return panic("Unhandled index join outcome");
    }
  }
  return {
    texts,
    unsettled,
    sentences: [...records.values()].filter(
      ({ record: { keywords, legalSentences } }) =>
        keywords.values.length > 0 || legalSentences.length > 0,
    ),
    alreadyLoaded,
    heldByPortal,
    reported,
  };
};

/** What became of one record of a load. */
const loadOutcomeSchema = v.variant("status", [
  v.strictObject({ ecli: v.string(), status: v.literal("written") }),
  /** The portal published it since the plan was made. */
  v.strictObject({ ecli: v.string(), status: v.literal("held-by-portal") }),
  /** The index lists the record without a document. */
  v.strictObject({ ecli: v.string(), status: v.literal("no-document") }),
  /** The index no longer lists the record where the walk found it. */
  v.strictObject({ ecli: v.string(), status: v.literal("not-listed") }),
  /** The document gives no decision to store. */
  v.strictObject({
    ecli: v.string(),
    status: v.literal("incomplete"),
    reason: v.picklist(["no-text", "rejected", "check-failed", "unchecked"]),
    detail: v.string(),
  }),
  /** No answer about the record; it is asked for again. */
  v.strictObject({
    ecli: v.string(),
    status: v.literal("failed"),
    reason: v.string(),
  }),
]);

export type SkCourtIndexLoadOutcome = v.InferOutput<typeof loadOutcomeSchema>;

/**
 * Why no request may follow: the site's rules, this deployment's switch, or
 * the publisher's own refusal of a request.
 */
type LoadRefusal =
  | { status: "refused"; reason: "robots-denied" | "disabled" }
  | {
      status: "refused";
      reason: "publisher-refused";
      httpStatus: number | null;
      /** The record it was asked for; a later run asks for the others first. */
      ecli: string;
    };

/** The database's load held the run past the governor's longest hold. */
type LoadHeld = {
  status: "held";
  verdict: ChunkGovernorHold["verdict"];
};

type WriteOutcome =
  { status: "written" } | { status: "failed"; reason: string };

type WriteRecord = (record: IngestionResult) => Promise<WriteOutcome>;

/**
 * Runs one phase under its own source's lease, taken when the phase starts and
 * released when it ends. Null when another run holds the source.
 */
type UnderSourceLease = <T>(
  phase: (lease: {
    write: WriteRecord;
    /** Marks the lease before a record; rejects once it is lost. */
    renew: () => Promise<void>;
    /** Aborted once the lease is lost or the run is stopped. */
    signal: AbortSignal;
  }) => Promise<T>,
) => Promise<T | null>;

type WriterOptions = {
  lease: RenewingCaseLawSourceIngestionLease;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
};

/**
 * Writes one record through the pipeline. Every transaction of it checks the
 * lease: another run may own the source by the time a later one opens.
 */
const writerFor =
  ({ lease, signal, sourceId }: WriterOptions): WriteRecord =>
  async (input) => {
    await lease.beforeDatabaseMark();
    const observationOrder = await allocateSourceObservationOrder({
      leaseToken: lease.leaseToken,
      scopedDb: lease.fencedDb,
      sourceId,
    });
    const written = await processDecision({
      input,
      sourceId,
      scopedDb: lease.fencedDb,
      observedAt: new Date(),
      observationOrder,
      signal,
    });
    if (written.isErr()) {
      // A stopped run or a lost lease is no failure of the record.
      signal.throwIfAborted();
      return { status: "failed", reason: errorTag(written.error) };
    }
    if (written.value.status === PROCESS_DECISION_STATUS.RETRYABLE) {
      signal.throwIfAborted();
      return { status: "failed", reason: written.value.reason };
    }
    return { status: "written" };
  };

/**
 * One phase's lease, renewed on its own timer as well as before each record:
 * a hold of the load governor can outlast a lease.
 */
export const underRenewingSourceLease =
  ({
    scopedDb,
    sourceId,
    signal: stopSignal,
    waitForTimer,
  }: {
    scopedDb: ScopedDb;
    sourceId: SafeId<"caseLawSource">;
    signal: AbortSignal;
    waitForTimer?: WaitForSourceLeaseTimer;
  }): UnderSourceLease =>
  async (phase) => {
    const owned = await withRenewingCaseLawSourceIngestionLease(
      { scopedDb, sourceId, signal: stopSignal, waitForTimer },
      async ({ lease, signal }) =>
        await phase({
          write: writerFor({ lease, signal, sourceId }),
          renew: lease.beforeDatabaseMark,
          signal,
        }),
    );
    if (owned === null) {
      return null;
    }
    switch (owned.type) {
      case "finished":
        return owned.value;
      case "failed":
        throw owned.error;
      case "lease-lost":
        throw new ConcurrentModificationError({ message: owned.message });
      default:
        owned satisfies never;
        return panic("Unhandled end of a source lease");
    }
  };

export type SkCourtIndexLoadPorts = {
  readDecisionPdf: (
    ecli: string,
    signal: AbortSignal,
  ) => Promise<Result<SkCourtIndexPdfOutcome, SkCollectionIssueError>>;
  portalHoldsEcli: (ecli: string) => Promise<boolean>;
  underTextLease: UnderSourceLease;
  underSentenceLease: UnderSourceLease;
  governor: BulkLoadGovernor;
  onHold: (hold: ChunkGovernorHold) => void;
};

type Admitted<T> = { status: "ran"; value: T } | LoadHeld;

/**
 * Runs one record's database work under the shared load governor's leave. The
 * leave covers that work alone: it is never held while the publisher answers.
 */
type GovernedRecord = {
  read: <T>(work: () => Promise<T>) => Promise<Admitted<T>>;
  write: <T>(work: () => Promise<T>) => Promise<Admitted<T>>;
};

const governRecords = (
  { governor, onHold }: Pick<SkCourtIndexLoadPorts, "governor" | "onHold">,
  signal: AbortSignal,
): GovernedRecord => {
  const chunks = createChunkGovernor({
    governor,
    initialSize: 1,
    minSize: 1,
    signal,
    onHold,
  });
  const { clock, sleep } = governor;
  let nextWorkAt = clock();
  const governed = async <T>(
    work: () => Promise<T>,
    ended: (durationMs: number) => void,
  ): Promise<Admitted<T>> => {
    // The gap owed after the last work; time the publisher took counts to it.
    const owedMs = nextWorkAt - clock();
    if (owedMs > 0) {
      await sleepUnlessStopped(sleep, owedMs, signal);
    }
    const admission = await chunks.admit();
    if (admission.type === "stopped") {
      return { status: "held", verdict: admission.verdict };
    }
    const startedAt = clock();
    const worked = await Result.tryPromise({
      try: work,
      catch: (cause) => cause,
    });
    nextWorkAt = clock() + admission.sleepMs;
    if (worked.isErr()) {
      chunks.refused();
      throw worked.error;
    }
    ended(measuredMs(clock, startedAt));
    return { status: "ran", value: worked.value };
  };
  return {
    read: async (work) => await governed(work, chunks.surveyed),
    write: async (work) => await governed(work, chunks.committed),
  };
};

type RecordLease = {
  write: WriteRecord;
  renew: () => Promise<void>;
  signal: AbortSignal;
  governed: GovernedRecord;
};

const loadText = async (
  entry: SkCourtIndexReadEntry,
  {
    portalHoldsEcli,
    readDecisionPdf,
  }: Pick<SkCourtIndexLoadPorts, "portalHoldsEcli" | "readDecisionPdf">,
  { governed, renew, signal, write }: RecordLease,
): Promise<SkCourtIndexLoadOutcome | LoadHeld | LoadRefusal> => {
  const { ecli } = entry.record;
  // Asked before the request too: a held run sends the publisher nothing.
  const before = await governed.read(async () => {
    await renew();
    return await portalHoldsEcli(ecli);
  });
  if (before.status === "held") {
    return before;
  }
  if (before.value) {
    return { ecli, status: "held-by-portal" };
  }
  const read = await readDecisionPdf(ecli, signal);
  // Whatever an aborted request answers says nothing about the record.
  signal.throwIfAborted();
  if (read.isErr()) {
    return { ecli, status: "failed", reason: read.error.message };
  }
  switch (read.value.status) {
    case "robots-denied":
    case "disabled":
      return { status: "refused", reason: read.value.status };
    case "publisher-refused":
      return {
        status: "refused",
        reason: read.value.status,
        httpStatus: read.value.httpStatus,
        ecli,
      };
    case "no-document":
    case "not-listed":
      return { ecli, status: read.value.status };
    case "read":
      break;
    default:
      read.value satisfies never;
      return panic("Unhandled decision document outcome");
  }
  const { bytes } = read.value;
  // A damaged file throws where it is opened: it fails this record alone.
  const attempted = await Result.tryPromise({
    try: async () => await buildSkNssIndexDecision(entry, bytes),
    catch: (cause) => cause,
  });
  if (attempted.isErr()) {
    return { ecli, status: "failed", reason: errorTag(attempted.error) };
  }
  const built = attempted.value;
  if (built.isErr()) {
    const { message, reason } = built.error;
    return reason === "check-interrupted"
      ? { ecli, status: "failed", reason: message }
      : { ecli, status: "incomplete", reason, detail: message };
  }
  const { value: decision } = built;
  const stored = await governed.write(
    async (): Promise<SkCourtIndexLoadOutcome> =>
      // The document read can take a while; the portal's own row always wins.
      (await portalHoldsEcli(ecli))
        ? { ecli, status: "held-by-portal" }
        : { ecli, ...(await write(decision)) },
  );
  return stored.status === "held" ? stored : stored.value;
};

/** Failed records in a row before a load stops. */
const FAILURES_BEFORE_STOP = 5;

type LoadEnd =
  | { status: "finished" }
  /** Repeated failures in a row. */
  | { status: "stopped" }
  /** Another run holds the source of the phase that did not start. */
  | { status: "busy" }
  /** The lease or the database failed; the outcomes before it stand. */
  | { status: "interrupted"; cause: unknown }
  | LoadHeld
  | LoadRefusal;

/** The longest a held load keeps the maintenance lane from other passes. */
const MAX_HELD_MS = 15 * 60_000;

type SkCourtIndexLoadGovernorOptions = Pick<
  BulkLoadGovernor,
  "clock" | "sleep"
> & {
  config: HealthConfig;
  verdictReader: (config: HealthConfig) => BulkLoadGovernor["readVerdict"];
};

/**
 * The load governor of one run, from the only configuration it is given. The
 * verdict is read under that configuration, so a busy window holds the load.
 * The hold itself is counted under tighter settings: the source lease is
 * renewed through the maintenance lane's session, so a held load keeps the
 * lane and has to end soon, inside a busy window as well.
 */
export const skCourtIndexLoadGovernor = ({
  clock,
  config,
  sleep,
  verdictReader,
}: SkCourtIndexLoadGovernorOptions): BulkLoadGovernor => ({
  readVerdict: verdictReader(config),
  config: { ...config, busyWindows: [], maxHeldMs: MAX_HELD_MS },
  clock,
  sleep,
});

export type SkCourtIndexLoadResult = {
  end: LoadEnd;
  texts: readonly SkCourtIndexLoadOutcome[];
  sentences: readonly SkCourtIndexLoadOutcome[];
};

type LoadPhase = { end: LoadEnd; outcomes: SkCourtIndexLoadOutcome[] };

type LoadRecord = (
  entry: SkCourtIndexReadEntry,
  lease: RecordLease,
) => Promise<SkCourtIndexLoadOutcome | LoadHeld | LoadRefusal>;

const loadEach = async (
  records: readonly SkCourtIndexReadEntry[],
  load: (entry: SkCourtIndexReadEntry) => ReturnType<LoadRecord>,
  outcomes: SkCourtIndexLoadOutcome[],
): Promise<LoadEnd> => {
  let failures = 0;
  for (const record of records) {
    // One record at a time under one source lease and one publisher budget.
    const loaded = await Result.tryPromise({
      try: async () => await load(record),
      catch: (cause) => cause,
    });
    if (loaded.isErr()) {
      return { status: "interrupted", cause: loaded.error };
    }
    const outcome = loaded.value;
    if (outcome.status === "held") {
      return outcome;
    }
    if (outcome.status === "refused") {
      if (outcome.reason === "publisher-refused") {
        const { ecli, reason } = outcome;
        outcomes.push({ ecli, status: "failed", reason });
      }
      return outcome;
    }
    outcomes.push(outcome);
    failures = outcome.status === "failed" ? failures + 1 : 0;
    if (failures === FAILURES_BEFORE_STOP) {
      return { status: "stopped" };
    }
  }
  return { status: "finished" };
};

const loadPhase = async (
  records: readonly SkCourtIndexReadEntry[],
  underLease: UnderSourceLease,
  ports: Pick<SkCourtIndexLoadPorts, "governor" | "onHold">,
  load: LoadRecord,
): Promise<LoadPhase> => {
  const outcomes: SkCourtIndexLoadOutcome[] = [];
  // Collected outside the lease: one lost at the end still leaves its outcomes.
  const leased = await Result.tryPromise({
    try: async () =>
      await underLease(async ({ renew, signal, write }) => {
        const lease = {
          governed: governRecords(ports, signal),
          renew,
          signal,
          write,
        };
        return await loadEach(
          records,
          async (entry) => await load(entry, lease),
          outcomes,
        );
      }),
    catch: (cause) => cause,
  });
  return {
    end: leased.isErr()
      ? { status: "interrupted", cause: leased.error }
      : (leased.value ?? { status: "busy" }),
    outcomes,
  };
};

/**
 * Load `limit` texts and then every sentence record, so a sentence finds the
 * decision this run wrote. A sentence without a decision is parked by its
 * writer; a later run of the same walk attaches it once the decision is held.
 * A refusal ends the load before its next request, and so does a hold of the
 * database-load governor past its longest; a shorter one only delays it.
 */
export const loadSkCourtIndex = async (
  plan: Pick<SkCourtIndexLoadPlan, "sentences" | "texts">,
  limit: number,
  ports: SkCourtIndexLoadPorts,
): Promise<SkCourtIndexLoadResult> => {
  const texts = await loadPhase(
    plan.texts.slice(0, limit),
    ports.underTextLease,
    ports,
    async (entry, lease) => await loadText(entry, ports, lease),
  );
  if (texts.end.status !== "finished") {
    return { end: texts.end, texts: texts.outcomes, sentences: [] };
  }
  const sentences = await loadPhase(
    plan.sentences,
    ports.underSentenceLease,
    ports,
    async (entry, { governed, renew, write }) => {
      const written = await governed.write(async () => {
        await renew();
        return await write(buildSkNssSentences(entry));
      });
      return written.status === "held"
        ? written
        : { ecli: entry.record.ecli, ...written.value };
    },
  );
  return {
    end: sentences.end,
    texts: texts.outcomes,
    sentences: sentences.outcomes,
  };
};

/**
 * Save a run's outcomes, and give the maintenance lane back as soon as they
 * are saved when the governor ended the run.
 */
export const settleSkCourtIndexLoad = async <T>(
  loaded: SkCourtIndexLoadResult,
  {
    releaseLane,
    save,
  }: {
    releaseLane: () => Promise<void>;
    save: (loaded: SkCourtIndexLoadResult) => Promise<T>;
  },
): Promise<T> => {
  const saved = await save(loaded);
  if (loaded.end.status === "held") {
    await releaseLane();
  }
  return saved;
};

const loadLedgerSchema = v.object({
  /** The walk the outcomes belong to, by its content. */
  walk: v.string(),
  texts: v.array(loadOutcomeSchema),
  sentences: v.array(loadOutcomeSchema),
});

/** The last outcome of every record any run over one walk asked for. */
export type SkCourtIndexLoadLedger = v.InferOutput<typeof loadLedgerSchema>;

/**
 * The outcomes earlier runs recorded for this walk; none when nothing was
 * saved or the saved file belongs to another walk.
 */
export const readSkCourtIndexLoadLedger = (
  run: CompleteRun,
  saved: unknown,
): SkCourtIndexLoadLedger => {
  const walk = sha256Hex(JSON.stringify(run));
  if (saved === null) {
    return { walk, texts: [], sentences: [] };
  }
  const parsed = v.safeParse(loadLedgerSchema, saved);
  if (!parsed.success) {
    throw new SkCourtIndexRunError({
      message: `${SK_COURT_INDEX_RUN_FILES.LOAD} is not a saved load; remove it to ask for every record again`,
    });
  }
  return parsed.output.walk === walk
    ? parsed.output
    : { walk, texts: [], sentences: [] };
};

const latestOutcomes = (
  earlier: readonly SkCourtIndexLoadOutcome[],
  later: readonly SkCourtIndexLoadOutcome[],
) => [
  ...new Map(
    [...earlier, ...later].map((outcome) => [outcome.ecli, outcome]),
  ).values(),
];

export const extendSkCourtIndexLoadLedger = (
  ledger: SkCourtIndexLoadLedger,
  { sentences, texts }: Pick<SkCourtIndexLoadResult, "sentences" | "texts">,
): SkCourtIndexLoadLedger => ({
  walk: ledger.walk,
  texts: latestOutcomes(ledger.texts, texts),
  sentences: latestOutcomes(ledger.sentences, sentences),
});

/**
 * The planned texts a run asks for: none the publisher already answered for
 * without a decision to store, and those that failed after those never asked
 * for, so neither holds the others back from a limited run.
 */
export const textsToAskFor = (
  texts: readonly SkCourtIndexReadEntry[],
  ledger: SkCourtIndexLoadLedger,
): SkCourtIndexReadEntry[] => {
  const earlier = new Map(ledger.texts.map((entry) => [entry.ecli, entry]));
  const fresh: SkCourtIndexReadEntry[] = [];
  const failed: SkCourtIndexReadEntry[] = [];
  for (const entry of texts) {
    const status = earlier.get(entry.record.ecli)?.status;
    switch (status) {
      case "incomplete":
      case "no-document":
      case "not-listed":
        break;
      case "failed":
        failed.push(entry);
        break;
      // Neither was stored nor held when this run planned: ask again.
      case "written":
      case "held-by-portal":
      case undefined:
        fresh.push(entry);
        break;
      default:
        status satisfies never;
        return panic("Unhandled earlier load outcome");
    }
  }
  return [...fresh, ...failed];
};

/**
 * How many texts of the walk ended how, and whether each one has ended.
 * `plan` is the plan before this run and `ledger` includes this run, whose own
 * outcomes are `texts`. The database says what is held, so an earlier run's
 * "written" or "held-by-portal" settles nothing the plan still lists.
 */
export const summarizeSkCourtIndexTexts = (
  plan: SkCourtIndexLoadPlan,
  ledger: SkCourtIndexLoadLedger,
  texts: readonly SkCourtIndexLoadOutcome[],
): { settled: boolean; counts: Record<string, number> } => {
  const counts = new Map<string, number>([
    ["loaded", plan.alreadyLoaded],
    ["held-by-portal", plan.heldByPortal],
  ]);
  const count = (name: string) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  for (const { status } of plan.reported) {
    count(status);
  }
  const outcomes = new Map(
    [
      ...ledger.texts.filter(
        ({ status }) => status !== "written" && status !== "held-by-portal",
      ),
      ...texts,
    ].map((entry) => [entry.ecli, entry]),
  );
  let settled = true;
  for (const {
    record: { ecli },
  } of plan.unsettled) {
    // Only a write of this run, or the portal's own copy, settles the row.
    const outcome = texts.find((entry) => entry.ecli === ecli)?.status;
    switch (outcome) {
      case "written":
        count("loaded");
        break;
      case "held-by-portal":
        count(outcome);
        break;
      case "failed":
      case "incomplete":
      case "no-document":
      case "not-listed":
      case undefined:
        settled = false;
        count("corpus-write-pending");
        break;
      default:
        outcome satisfies never;
        return panic("Unhandled load outcome");
    }
  }
  for (const {
    record: { ecli },
  } of plan.texts) {
    const outcome = outcomes.get(ecli);
    switch (outcome?.status) {
      case undefined:
        settled = false;
        count("not-asked");
        break;
      case "failed":
        settled = false;
        count("failed");
        break;
      case "written":
        count("loaded");
        break;
      case "incomplete":
        count(`incomplete:${outcome.reason}`);
        break;
      case "held-by-portal":
      case "no-document":
      case "not-listed":
        count(outcome.status);
        break;
      default:
        outcome satisfies never;
        return panic("Unhandled load outcome");
    }
  }
  return { settled, counts: Object.fromEntries(counts) };
};
