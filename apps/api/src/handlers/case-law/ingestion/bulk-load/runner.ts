import { panic, Result } from "better-result";

import { TimeoutError } from "@stll/concurrency/with-timeout";
import type { VerdictKind } from "@stll/db-load-gate/health";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { CaseLawBulkLoadWrites } from "@/api/db/schema";
import {
  admitBulkLoad,
  validateBulkLoadSource,
} from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import type {
  BulkChunkInput,
  BulkLoadLog,
  PreparedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import { loadBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import type { LoadedBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-gate";
import {
  type BulkLoadGovernor,
  type ChunkGovernor,
  createChunkGovernor,
  sleepUnlessStopped,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import {
  type BulkChunkCounts,
  type BulkLoadShardKey,
  markBulkLoadShardObjectsTx,
  openBulkLoadShardTx,
  readBulkLoadPartProgress,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  type AdmittedBulkPart,
  type AdmittedBulkShard,
  type BulkPartObjects,
  bulkShardFileKey,
  pinBulkShard,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  encodePriorSave,
  priorSaveKey,
} from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import type {
  BulkLoadRefusal,
  BulkLoadRefusedError,
} from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  replaceBulkChunk,
  type ReplaceBulkChunkOptions,
} from "@/api/handlers/case-law/ingestion/bulk-load/replace-chunk";
import {
  type BulkPartSurvey,
  surveyBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/survey";
import {
  percentile,
  readWriteCounters,
  readWriteDelta,
  type WriteDelta,
} from "@/api/handlers/case-law/ingestion/bulk-load/write-counters";
import {
  BULK_SHARD_FILES,
  type BulkPartClaim,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type { SafeId } from "@/api/lib/branded-types";
import type { MaintenanceLaneOutcome } from "@/api/lib/case-law/maintenance-lane";
import type { PopulationFoldSummary } from "@/api/lib/case-law/population-fold";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import type { RdsFreeStorageReading } from "@/api/lib/db/ebs-balance-reader";
import { errorTag } from "@/api/lib/errors/error-tag";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { CORPUS_UPLOAD_INTENT_LEASE_MS } from "@/api/lib/legal-search/corpus-upload-lease";
import {
  getPgErrorCode,
  isPgError,
  PG_ERROR,
  pgCancellation,
} from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

type BulkLoadLane = { foldPopulation: () => Promise<PopulationFoldSummary> };

/**
 * The write door: each call runs its work with write handles, holding the
 * maintenance lane for that call only, so a load of many hours never keeps
 * the periodic passes out between its chunks. Busy when the lane stayed
 * held past the door's wait.
 */
export type BulkLoadWriteDoor = <T>(
  work: (
    scopedDb: ScopedDb,
    laneSignal: AbortSignal,
    lane: BulkLoadLane,
  ) => Promise<T>,
) => Promise<
  | {
      type: "ran";
      value: T;
      timings?: { laneMs: number; sessionOpenMs: number };
    }
  | { type: "busy" }
  | { type: "overran" }
>;

export const bulkLoadDoorOutcome = <T = never>(
  ran: MaintenanceLaneOutcome<T> & { laneMs: number; sessionOpenMs: number },
) => {
  switch (ran.status) {
    case "ran":
      return {
        type: "ran" as const,
        value: ran.value,
        timings: { laneMs: ran.laneMs, sessionOpenMs: ran.sessionOpenMs },
      };
    case "overran":
      return { type: "overran" as const };
    case "busy":
      return { type: "busy" as const };
    default:
      ran satisfies never;
      return panic("Unhandled maintenance lane outcome");
  }
};

/** How chunks are sized and retried. */
type BulkLoadChunking = {
  /** The first chunk's size and the largest any chunk takes. */
  initial: number;
  /** The smallest chunk: one that still overruns at this size stops the load. */
  floor: number;
  /**
   * Same-size tries of one chunk position before the load stops. A chunk
   * that overruns is halved instead, which the floor bounds: at most
   * log2(initial / floor) halvings, then the load stops.
   */
  attempts: number;
  /**
   * How long staging plus the wait for the graph may take before the
   * chunk's upload reservations may lapse: a chunk refused after this long
   * is halved, not tried again at its size.
   */
  leaseBudgetMs: number;
};

/** Why a load stopped before its part was loaded. */
type BulkLoadRunStop =
  | { type: "limit-reached" }
  | {
      type: "unreported-commit";
      shardId: string;
      fromRecord: number;
      toRecord: number;
    }
  /** A refusal no retry changes: its message says what to correct. */
  | { type: "refused"; refusal: BulkLoadRefusal; message: string }
  /** The shared load governor held the load past its longest hold. */
  | { type: "governor-stopped"; verdict: VerdictKind }
  /** An operator cancelled a statement during the chunk or its counter sample. */
  | {
      type: "operator-cancelled";
      phase: "before" | "after" | "chunk" | "staging";
      shardId: string;
      fromRecord: number;
    }
  /** A chunk at the floor size still overran its lease or its time. */
  | { type: "floor-overran"; shardId: string; fromRecord: number; size: number }
  | {
      type: "bookkeeping-lane-busy" | "bookkeeping-overran";
      shardId: string;
      phase: "shard-open" | "finalization";
    }
  /** One chunk position was tried `attempts` times without committing. */
  | {
      type: "attempts-exhausted";
      shardId: string;
      fromRecord: number;
      last: ChunkRetry;
    };

/** Why a chunk is tried again at the same position. */
type ChunkRetry =
  | "payloads-unstaged"
  | "prior-unsaved"
  | "upload-held"
  | "identity-raced"
  | "slug-raced"
  | "stored-moved"
  | "stored-unread"
  | "ledger-moved"
  | "gate-busy"
  | "lane-busy";

/** One committed chunk's numbers, as the load logs them. */
type ChunkMeasure = BulkChunkCounts & {
  delta: WriteDelta | null;
  decisions: number;
  excepted: number;
  chunkMs: number;
  gateHoldMs: number;
};

type BulkLoadRunSummary = BulkChunkCounts & {
  chunks: number;
  decisions: number;
  excepted: number;
  walBytes: number | null;
  tuplesInserted: number | null;
  tuplesUpdated: number | null;
  walBytesPerDecision: number | null;
  tuplesInsertedPerDecision: number | null;
  tuplesUpdatedPerDecision: number | null;
  chunkMsP50: number | null;
  chunkMsP95: number | null;
  gateHoldMsP50: number | null;
  gateHoldMsP95: number | null;
  /** Tries refused before they committed, and what they wrote all the same. */
  refusedTries: number;
  refusedWalBytes: number | null;
  refusedTuplesInserted: number | null;
  refusedTuplesUpdated: number | null;
  shardsMarked: number;
};

type BulkLoadRunOutcome =
  | {
      type: "surveyed";
      admission: { requiredBytes: number; freeBytes: number };
      survey: BulkPartSurvey;
    }
  | { type: "loaded"; summary: BulkLoadRunSummary }
  | { type: "stopped"; stop: BulkLoadRunStop; summary: BulkLoadRunSummary };

export type BulkLoadRunOptions = {
  objects: BulkPartObjects;
  /** Tag objects of the transform's output as loaded, so their expiry may take them. */
  tagLoaded: (
    key: string,
    versionId: string,
  ) => Promise<
    "tagged" | "expired" | "changed-version" | "missing-version" | "unconfirmed"
  >;
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
  outputBucket: string;
  outputPrefix: string;
  extract: string;
  part: string;
  /** The list of left-out decisions stated as read (`readBulkLoadPart`). */
  leftOutSha256: string | null;
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
  jurisdiction: string;
  mode: CorpusStorageMode;
  /** Insert the part's new decisions, or replace the stored ones that differ. */
  writes: CaseLawBulkLoadWrites;
  maxDecisions?: number;
  /** Read-only transactions: admission, the survey, progress and counters. */
  read: ScopedDb;
  write: BulkLoadWriteDoor;
  putPacks: typeof putCorpusPacks;
  /**
   * Where a replacement stores what it writes over, before it writes; null
   * for a load that only inserts. A chunk whose save fails is tried again,
   * then stops the load: nothing is replaced that a restore could not write
   * back.
   */
  priorRows: {
    prefix: string;
    put: (
      key: string,
      bytes: Uint8Array,
      options: { signal: AbortSignal; sendBeforeMs: number },
    ) => Promise<void>;
  } | null;
  /** `prepareBulkChunk` in a deployment. */
  prepare: (
    input: BulkChunkInput,
  ) => Promise<Result<PreparedBulkChunk, BulkLoadRefusedError>>;
  readFreeStorage: () => Promise<RdsFreeStorageReading>;
  governor: BulkLoadGovernor;
  chunking: BulkLoadChunking;
  /** Admission, part completeness and the pre-check survey; writes nothing. */
  dryRun: boolean;
  log: BulkLoadLog;
  signal?: AbortSignal;
};

const RETRY_DELAY_MS = 1000;
const RETRY_DELAY_CAP_MS = 30_000;

/** A timer may fire early, and a lease is over only past its end. */
const LEASE_WAKE_MARGIN_MS = 1000;

/**
 * The wait after which another writer's upload reservation is over, so the
 * next try takes a stopped writer's reservation over.
 */
const leaseWaitMs = (remainingMs: number): number =>
  Math.min(CORPUS_UPLOAD_INTENT_LEASE_MS, remainingMs) + LEASE_WAKE_MARGIN_MS;

const causes = (error: unknown): unknown[] => {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && chain.length < 16) {
    chain.push(current);
    current = isRecord(current) ? current["cause"] : undefined;
  }
  return chain;
};

/**
 * A chunk failure the load acts on rather than stops at: the graph or a row
 * stayed locked past the lane's lock budget (tried again as it is), or a
 * statement or the lane's work deadline ran out (the chunk is too big).
 */
export const chunkFailureOf = (
  error: unknown,
): "gate-busy" | "overran" | null => {
  if (isPgError(error, PG_ERROR.LOCK_NOT_AVAILABLE)) {
    return "gate-busy";
  }
  const cancellation = pgCancellation(error);
  if (
    cancellation === "statement_timeout" ||
    (cancellation === undefined &&
      causes(error).some(
        (cause) =>
          TimeoutError.is(cause) ||
          (cause instanceof DOMException && cause.name === "TimeoutError"),
      ))
  ) {
    return "overran";
  }
  return null;
};

const emptySummary = (): BulkLoadRunSummary => ({
  chunks: 0,
  decisions: 0,
  inserted: 0,
  replaced: 0,
  unchanged: 0,
  excepted: 0,
  walBytes: 0,
  tuplesInserted: 0,
  tuplesUpdated: 0,
  walBytesPerDecision: null,
  tuplesInsertedPerDecision: null,
  tuplesUpdatedPerDecision: null,
  chunkMsP50: null,
  chunkMsP95: null,
  gateHoldMsP50: null,
  gateHoldMsP95: null,
  refusedTries: 0,
  refusedWalBytes: 0,
  refusedTuplesInserted: 0,
  refusedTuplesUpdated: 0,
  shardsMarked: 0,
});

const summaryOf = (
  { measures, refusedWrites }: Pick<RunContext, "measures" | "refusedWrites">,
  shardsMarked: number,
): BulkLoadRunSummary => {
  const totalOf = (
    deltas: readonly (WriteDelta | null)[],
    key: keyof WriteDelta,
  ) => {
    let total = 0;
    for (const delta of deltas) {
      if (delta === null) {
        return null;
      }
      total += delta[key];
    }
    return total;
  };
  const refused = (key: keyof WriteDelta) => totalOf(refusedWrites, key);
  const deltas = measures.map(({ delta }) => delta);
  const sum = (pick: (measure: ChunkMeasure) => number) =>
    measures.reduce((total, measure) => total + pick(measure), 0);
  const decisions = sum(({ decisions: count }) => count);
  const perDecision = (total: number | null) =>
    decisions === 0 || total === null ? null : total / decisions;
  const walBytes = totalOf(deltas, "walBytes");
  const tuplesInserted = totalOf(deltas, "tuplesInserted");
  const tuplesUpdated = totalOf(deltas, "tuplesUpdated");
  const chunkMs = measures.map(({ chunkMs: ms }) => ms);
  const gateHoldMs = measures.map(({ gateHoldMs: ms }) => ms);
  return {
    chunks: measures.length,
    decisions,
    inserted: sum(({ inserted }) => inserted),
    replaced: sum(({ replaced }) => replaced),
    unchanged: sum(({ unchanged }) => unchanged),
    excepted: sum(({ excepted }) => excepted),
    walBytes,
    tuplesInserted,
    tuplesUpdated,
    walBytesPerDecision: perDecision(walBytes),
    tuplesInsertedPerDecision: perDecision(tuplesInserted),
    tuplesUpdatedPerDecision: perDecision(tuplesUpdated),
    chunkMsP50: percentile(chunkMs, 0.5),
    chunkMsP95: percentile(chunkMs, 0.95),
    gateHoldMsP50: percentile(gateHoldMs, 0.5),
    gateHoldMsP95: percentile(gateHoldMs, 0.95),
    refusedTries: refusedWrites.length,
    refusedWalBytes: refused("walBytes"),
    refusedTuplesInserted: refused("tuplesInserted"),
    refusedTuplesUpdated: refused("tuplesUpdated"),
    shardsMarked,
  };
};

export const MAX_PILOT_DECISIONS = 500;

const insertPilot = (options: BulkLoadRunOptions) => {
  const { maxDecisions } = options;
  if (
    maxDecisions !== undefined &&
    (options.dryRun ||
      options.writes !== "insert" ||
      !Number.isSafeInteger(maxDecisions) ||
      maxDecisions < 1 ||
      maxDecisions > MAX_PILOT_DECISIONS)
  ) {
    return panic(
      `--max-decisions requires --apply --writes insert and an integer from 1 to ${MAX_PILOT_DECISIONS}`,
    );
  }
  let remaining = maxDecisions ?? Infinity;
  return {
    end: (records: BulkChunkInput["records"], from: number, size: number) =>
      Math.min(records.length, from + Math.min(size, remaining)),
    committed: (chunk: PreparedBulkChunk, loaded: LoadedBulkChunk) => {
      if (maxDecisions === undefined) {
        return;
      }
      // The insert ledger partitions committed lines into inserts and exceptions.
      const excepted = new Set(loaded.exceptions.map(({ line }) => line));
      for (const { line, decisionId, record } of chunk.decisions) {
        if (!excepted.has(line)) {
          options.log("case_law.bulk_load.decision_inserted", {
            sourceId: options.sourceId,
            decisionId,
            sourceDocumentId: record.sourceDocumentId,
          });
        }
      }
      remaining -= chunk.toRecord - chunk.fromRecord;
    },
    stop: (): BulkLoadRunStop | null =>
      remaining === 0 ? { type: "limit-reached" } : null,
  };
};

/** What every chunk of one load shares. */
type RunContext = BulkLoadRunOptions & {
  pilot: ReturnType<typeof insertPilot>;
  starts: ReadonlyMap<string, number>;
  location: string;
  admitted: AdmittedBulkPart;
  governor: BulkLoadGovernor;
  chunks: ChunkGovernor;
  /** The largest chunk the lease allows, halved by each overrun. */
  leaseCap: { size: number };
  previousCommitAt?: number;
  measures: ChunkMeasure[];
  /** What each refused try wrote before it was refused. */
  refusedWrites: (WriteDelta | null)[];
};

/** Where the shard's ledger stands after a chunk, or why the load stopped. */
type ChunkOutcome =
  | { type: "advanced"; nextRecord: number }
  | { type: "stopped"; stop: BulkLoadRunStop };

type ChunkAttempt =
  | {
      type: "committed";
      loaded: LoadedBulkChunk;
      foldMs: number;
      fold:
        | PopulationFoldSummary
        | { outcome: "failed" }
        | { outcome: "cancelled" };
      interChunkMs: number | null;
      prepareMs: number;
      laneMs: number;
      sessionOpenMs: number;
      recheckMs: number;
      chunkMs: number;
      sleepMs: number;
    }
  | { type: "readmit"; sleepMs: number }
  | { type: "resize"; size: number }
  | { type: "retry"; reason: Exclude<ChunkRetry, "upload-held"> }
  | { type: "retry"; reason: "upload-held"; forMs: number }
  | { type: "overran" }
  | { type: "stopped"; stop: BulkLoadRunStop };

const refusedStop = (error: BulkLoadRefusedError): BulkLoadRunStop => ({
  type: "refused",
  refusal: error.refusal,
  message: error.message,
});

const operatorCancelled = (
  shardId: string,
  fromRecord: number,
  phase: Extract<BulkLoadRunStop, { type: "operator-cancelled" }>["phase"],
): Extract<ChunkAttempt, { type: "stopped" }> => ({
  type: "stopped",
  stop: { type: "operator-cancelled", shardId, fromRecord, phase },
});

type CommittedChunk = Extract<ChunkAttempt, { type: "committed" }>;

const timingLogFields = ({ loaded }: CommittedChunk) => {
  const { phases, ...timings } = loaded.timings;
  return {
    ...timings,
    phaseObservationOrderMs: phases.observationOrderMs,
    phaseClaimMs: phases.claimMs,
    phaseProjectionLockMs: phases.projectionLockMs,
    phaseGenerationRefusalMs: phases.generationRefusalMs,
    phasePrecheckMs: phases.precheckMs,
    phaseWriteMs: phases.writeMs,
    phaseDependentsMs: phases.dependentsMs,
    phaseRecordMs: phases.recordMs,
    phaseCommitMs: phases.commitMs,
  };
};

const foldSummaryOf = (
  fold: CommittedChunk["fold"],
): PopulationFoldSummary | null => {
  switch (fold.outcome) {
    case "done":
    case "contended":
    case "bounded":
      return fold;
    case "failed":
    case "cancelled":
      return null;
    default: {
      fold satisfies never;
      return panic("Unhandled population fold outcome", fold);
    }
  }
};

const foldLogFields = ({ fold, foldMs }: CommittedChunk) => {
  const summary = foldSummaryOf(fold);
  return {
    foldMs,
    foldOutcome: fold.outcome,
    foldDeltas: summary?.deltas ?? null,
    foldCalendarDeltas: summary?.calendarDeltas ?? null,
    foldSteps: summary?.steps ?? null,
  };
};

const foldCommittedChunk = async (
  context: RunContext,
  {
    lane,
    signal,
    shardId,
    fromRecord,
  }: {
    lane: BulkLoadLane;
    signal: AbortSignal;
    shardId: string;
    fromRecord: number;
  },
): Promise<CommittedChunk["fold"]> => {
  const fold = await Result.tryPromise({
    try: async () => await lane.foldPopulation(),
    catch: (cause: unknown) => cause,
  });
  if (fold.isOk()) {
    return fold.value;
  }
  signal.throwIfAborted();
  context.signal?.throwIfAborted();
  const cause = fold.error;
  const cancellation = pgCancellation(cause);
  if (cancellation === "user_request") {
    return { outcome: "cancelled" };
  }
  if (cancellation === "unknown") {
    return panic("A bulk load fold was cancelled", cause);
  }
  // The ledger already advanced. A fold timeout must never resize
  // or replay this chunk. The scheduler can drain what remains.
  context.log("case_law.bulk_load.population_fold_failed", {
    shardId,
    fromRecord,
    errorClass: errorTag(cause),
    sqlState: getPgErrorCode(cause),
  });
  return { outcome: "failed" };
};

type Recheck = Awaited<ReturnType<ChunkGovernor["recheck"]>>;

/** A recheck that stops, holds or shrinks the chunk defers it, unloaded. */
const admitRecheck = (
  context: RunContext,
  admission: Recheck,
  records: number,
):
  | { type: "deferred"; attempt: ChunkAttempt }
  | Extract<Recheck, { type: "run" }> => {
  if (admission.type === "stopped") {
    return {
      type: "deferred",
      attempt: {
        type: "stopped",
        stop: { type: "governor-stopped", verdict: admission.verdict },
      },
    };
  }
  if (admission.type === "hold") {
    return {
      type: "deferred",
      attempt: {
        type: "readmit",
        sleepMs: Math.max(0, admission.until - context.governor.clock()),
      },
    };
  }
  if (records > admission.size) {
    return {
      type: "deferred",
      attempt: { type: "resize", size: admission.size },
    };
  }
  return admission;
};

type ChunkAttemptOptions = {
  key: BulkLoadShardKey;
  members: Uint8Array;
  records: BulkChunkInput["records"];
  fromRecord: number;
  toRecord: number;
};

const chunkLoaderOf = (writes: CaseLawBulkLoadWrites) => {
  switch (writes) {
    case "insert":
      return loadBulkChunk;
    case "replace":
      return replaceBulkChunk;
    default:
      writes satisfies never;
      return panic("Unhandled bulk load writes");
  }
};

/** Stores what one try of a chunk replaces, under that try's own key. */
const priorSaver = (
  { priorRows, part }: RunContext,
  {
    key: { runId, shardId },
    fromRecord,
    toRecord,
    signal,
  }: Pick<ChunkAttemptOptions, "key" | "fromRecord" | "toRecord"> & {
    signal: AbortSignal;
  },
): ReplaceBulkChunkOptions["savePrior"] => {
  const saves = () =>
    priorRows ?? panic("A replacement has nowhere to save what it replaces");
  return {
    keyOf: ({ order }) =>
      priorSaveKey(
        { priorRowsPrefix: saves().prefix, runId, part },
        { shardId, fromRecord, toRecord, order },
      ),
    put: async (saveKey, decisions, { sendBeforeMs }) => {
      await saves().put(saveKey, await encodePriorSave(decisions), {
        signal,
        sendBeforeMs,
      });
    },
  };
};

/** One try of one chunk: prepare it from the shard, then load it. */
const attemptChunk = async (
  context: RunContext,
  { key, members, records, fromRecord, toRecord }: ChunkAttemptOptions,
): Promise<ChunkAttempt> => {
  // Prepared again on every try: a refused chunk's reservations hold its
  // decision ids until their lease ends.
  const { clock } = context.governor;
  const preparing = clock();
  const prepared = await context.prepare({
    members,
    records,
    fromRecord,
    toRecord,
    jurisdiction: context.jurisdiction,
  });
  const prepareMs = Math.max(0, clock() - preparing);
  if (prepared.isErr()) {
    return { type: "stopped", stop: refusedStop(prepared.error) };
  }
  const settled: {
    chunk?: CommittedChunk;
    signal?: AbortSignal;
  } = {};
  const entering = clock();
  const ran = await Result.tryPromise({
    try: async () =>
      await context.write(async (scopedDb, signal, lane) => {
        signal.throwIfAborted();
        const checking = clock();
        const admission = await context.chunks.recheck();
        const recheckMs = Math.max(0, clock() - checking);
        signal.throwIfAborted();
        const run = admitRecheck(context, admission, toRecord - fromRecord);
        if (run.type === "deferred") {
          return { type: "not-loaded" as const, attempt: run.attempt };
        }
        const interChunkMs =
          context.previousCommitAt === undefined
            ? null
            : Math.max(0, clock() - context.previousCommitAt);
        const started = performance.now();
        const load = await Result.tryPromise({
          try: async () =>
            await chunkLoaderOf(context.writes)({
              scopedDb,
              putPacks: context.putPacks,
              key,
              adapterKey: context.adapterKey,
              jurisdiction: context.jurisdiction,
              chunk: prepared.value,
              grant: run.grant,
              mode: context.mode,
              log: context.log,
              signal,
              savePrior: priorSaver(context, {
                key,
                fromRecord,
                toRecord,
                signal,
              }),
            }),
          catch: (cause: unknown) => cause,
        });
        if (load.isErr()) {
          signal.throwIfAborted();
          return { type: "failed" as const, cause: load.error };
        }
        const loaded = load.value;
        const chunkMs = performance.now() - started;
        if (loaded.isOk()) {
          context.previousCommitAt = clock();
          context.pilot.committed(prepared.value, loaded.value);
          // A lane deadline during the fold cannot undo the acknowledged commit.
          const committed: CommittedChunk = {
            interChunkMs,
            prepareMs,
            recheckMs,
            laneMs: Math.max(0, checking - entering),
            sessionOpenMs: 0,
            type: "committed",
            loaded: loaded.value,
            chunkMs,
            sleepMs: run.sleepMs,
            foldMs: 0,
            fold: { outcome: "failed" },
          };
          settled.chunk = committed;
          settled.signal = signal;
          const foldStarted = performance.now();
          try {
            committed.fold = await foldCommittedChunk(context, {
              lane,
              signal,
              shardId: key.shardId,
              fromRecord,
            });
          } finally {
            committed.foldMs = Math.round(performance.now() - foldStarted);
          }
          return committed;
        }
        signal.throwIfAborted();
        return {
          type: "refused" as const,
          error: loaded.error,
          chunkMs,
        };
      }),
    catch: (cause: unknown) => cause,
  });
  const failureOf = (cause: unknown): ChunkAttempt => {
    context.signal?.throwIfAborted();
    if (pgCancellation(cause) === "user_request") {
      return operatorCancelled(key.shardId, fromRecord, "chunk");
    }
    const failure = chunkFailureOf(cause);
    if (failure === null) {
      // Neither a busy graph nor an overrun: stop loudly; a rerun resumes
      // from the ledger.
      return panic("A bulk load chunk failed", cause);
    }
    return failure === "overran"
      ? { type: "overran" }
      : { type: "retry", reason: failure };
  };
  if (ran.isErr()) {
    // The lane also checks its deadline after the callback returns. That
    // check cannot undo a commit the transaction already acknowledged.
    if (
      settled.chunk !== undefined &&
      settled.signal?.aborted === true &&
      ran.error === settled.signal.reason &&
      chunkFailureOf(ran.error) === "overran"
    ) {
      return settled.chunk;
    }
    return failureOf(ran.error);
  }
  switch (ran.value.type) {
    case "overran":
      return settled.chunk ?? ran.value;
    case "busy":
      return { type: "retry", reason: "lane-busy" };
    case "ran":
      break;
  }
  const granted = ran.value.value;
  if (granted.type === "failed") {
    return failureOf(granted.cause);
  }
  if (granted.type === "not-loaded") {
    return granted.attempt;
  }
  if (granted.type === "committed") {
    return { ...granted, ...ran.value.timings };
  }
  const { error, chunkMs } = granted;
  const { refusal } = error;
  switch (refusal.type) {
    case "stored-unread":
    case "prior-unsaved":
    case "payloads-unstaged": {
      const { failures } = error;
      if (
        failures?.some((cause) => pgCancellation(cause) === "user_request") ===
        true
      ) {
        return operatorCancelled(key.shardId, fromRecord, "staging");
      }
      const cancelled = failures?.find(
        (cause) => pgCancellation(cause) === "unknown",
      );
      if (cancelled !== undefined) {
        return panic("A bulk load chunk was cancelled", cancelled);
      }
      return chunkMs >= context.chunking.leaseBudgetMs ||
        failures?.some((cause) => chunkFailureOf(cause) === "overran") === true
        ? { type: "overran" }
        : { type: "retry", reason: refusal.type };
    }
    case "identity-raced":
    case "slug-raced":
    case "stored-moved":
    case "ledger-moved":
      return { type: "retry", reason: refusal.type };
    case "upload-held":
      return { type: "retry", reason: refusal.type, forMs: refusal.forMs };
    // A try again would meet the same refusal: stop with its reason.
    case "part-unloadable":
    case "source-mismatch":
    case "identity-unsupported":
    case "storage-unread":
    case "storage-short":
    case "whole-generation-upserts":
    case "generation-unknown":
    case "chunk-invalid":
    case "ledger-mismatch":
    case "raw-unpackable":
    case "prior-refused":
      return { type: "stopped", stop: refusedStop(error) };
    default: {
      refusal satisfies never;
      return panic("Unhandled bulk load refusal", refusal);
    }
  }
};

const writesPerDecision = (delta: WriteDelta | null, decisions: number) => ({
  walBytesPerDecision: delta === null ? null : delta.walBytes / decisions,
  tuplesInsertedPerDecision:
    delta === null ? null : delta.tuplesInserted / decisions,
  tuplesUpdatedPerDecision:
    delta === null ? null : delta.tuplesUpdated / decisions,
});

const unreportedCommit = (
  shardId: string,
  fromRecord: number,
  toRecord: number,
): BulkLoadRunStop => ({
  type: "unreported-commit",
  shardId,
  fromRecord,
  toRecord,
});

const movedChunk = async (
  context: RunContext,
  { key: { runId, shardId }, fromRecord }: ChunkAttemptOptions,
  tried: ChunkAttempt,
): Promise<ChunkOutcome | null> => {
  if (
    tried.type !== "overran" &&
    !(tried.type === "retry" && tried.reason === "ledger-moved")
  ) {
    return null;
  }
  const progress = await readPartProgress(context, runId);
  const next = progress.find((row) => row.shardId === shardId)?.nextRecord;
  if (next === undefined || next === fromRecord) {
    return null;
  }
  return tried.type === "overran" || context.maxDecisions !== undefined
    ? { type: "stopped", stop: unreportedCommit(shardId, fromRecord, next) }
    : { type: "advanced", nextRecord: next };
};

/**
 * Load the chunk that starts where the shard's ledger stands: admitted by
 * the governor, sized by it and by the lease, tried again when a retry can
 * change its outcome, halved when it overran, and stopped with its reason
 * otherwise. Reads the ledger again after a move, so the chunk it commits
 * may start later than the one it first tried.
 */
const loadNextChunk = async (
  context: RunContext,
  shard: {
    key: BulkLoadShardKey;
    members: Uint8Array;
    records: BulkChunkInput["records"];
  },
  initialFrom: number,
): Promise<ChunkOutcome> => {
  const { chunking, governor } = context;
  const fromRecord = initialFrom;
  const cancelled = (
    cause: unknown,
    phase: "before" | "after",
  ): BulkLoadRunStop | null =>
    pgCancellation(cause) === "user_request"
      ? operatorCancelled(shard.key.shardId, fromRecord, phase).stop
      : null;
  let recheckedSize = chunking.initial;
  let attempt = 0;
  for (;;) {
    context.signal?.throwIfAborted();
    const since = governor.clock();
    const admission = await context.chunks.admit();
    const admissionMs = Math.max(0, governor.clock() - since);
    if (admission.type === "stopped") {
      return {
        type: "stopped",
        stop: { type: "governor-stopped", verdict: admission.verdict },
      };
    }
    const grant = Math.min(
      admission.size,
      context.leaseCap.size,
      recheckedSize,
    );
    if (grant < recheckedSize) {
      recheckedSize = grant;
      attempt = 0;
    }
    const toRecord = context.pilot.end(shard.records, fromRecord, grant);
    const size = toRecord - fromRecord;
    const before = await Result.tryPromise(
      // db-await-in-loop: each chunk attempt needs its own counter baseline before it can write.
      async () => await readWriteCounters(context.read),
    );
    if (before.isErr()) {
      const stop = cancelled(before.error.cause, "before");
      if (stop !== null) {
        return { type: "stopped", stop };
      }
    }
    const chunk = {
      key: shard.key,
      members: shard.members,
      records: shard.records.slice(fromRecord, toRecord),
      fromRecord,
      toRecord,
    };
    const tried = await attemptChunk(context, chunk);
    // A refused try writes too (its upload reservations, at least): its
    // writes count toward the run's, apart from the committed chunks'.
    if (tried.type === "readmit") {
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, context.signal);
      continue;
    }
    if (tried.type === "resize") {
      // The next admission may be more permissive. Retain the smaller grant
      // for this position so each resize strictly reduces the next preparation.
      recheckedSize = tried.size;
      attempt = 0;
      continue;
    }
    const sampled = before.isErr()
      ? Result.err(before.error)
      : await Result.tryPromise(
          // db-await-in-loop: sample this attempt's writes before starting the next attempt.
          async () => await readWriteDelta(context.read, before.value),
        );
    const stop = sampled.isErr()
      ? cancelled(sampled.error.cause, "after")
      : null;
    if (sampled.isErr() && stop === null) {
      context.log("case_law.bulk_load.counter_sample_failed", {
        shardId: shard.key.shardId,
        fromRecord,
        phase: before.isErr() ? "before" : "after",
        errorType: errorTag(sampled.error.cause),
      });
    }
    const delta = sampled.unwrapOr(null);
    const counters = delta ?? {
      walBytes: null,
      tuplesInserted: null,
      tuplesUpdated: null,
    };
    if (tried.type === "committed") {
      // A coarse clock may read no time at all; the governor takes only time.
      context.chunks.committed(Math.max(1, tried.loaded.timings.gateHoldMs));
      const decisions = size;
      const { inserted, replaced, unchanged } = tried.loaded;
      const excepted = tried.loaded.exceptions.length;
      const counts = { inserted, replaced, unchanged, excepted };
      context.measures.push({
        delta,
        decisions,
        ...counts,
        chunkMs: tried.chunkMs,
        gateHoldMs: tried.loaded.timings.gateHoldMs,
      });
      context.log("case_law.bulk_load.chunk_committed", {
        shardId: shard.key.shardId,
        fromRecord,
        toRecord,
        ...counts,
        admissionMs,
        interChunkMs: tried.interChunkMs,
        prepareMs: tried.prepareMs,
        laneMs: tried.laneMs,
        sessionOpenMs: tried.sessionOpenMs,
        recheckMs: tried.recheckMs,
        chunkMs: Math.round(tried.chunkMs),
        ...timingLogFields(tried),
        ...foldLogFields(tried),
        ...counters,
        ...writesPerDecision(delta, decisions),
      });
      if (tried.fold.outcome === "cancelled") {
        return operatorCancelled(shard.key.shardId, fromRecord, "chunk");
      }
      if (stop !== null) {
        return { type: "stopped", stop };
      }
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, context.signal);
      return { type: "advanced", nextRecord: tried.loaded.progress.nextRecord };
    }
    context.chunks.refused();
    // db-await-in-loop: resolve a contested position or lost reply before counting a refusal.
    const moved = await movedChunk(context, chunk, tried);
    if (moved?.type === "stopped") {
      return moved;
    }
    context.refusedWrites.push(delta);
    if (stop !== null) {
      return { type: "stopped", stop };
    }
    if (tried.type === "stopped") {
      return tried;
    }
    if (tried.type === "overran") {
      if (size <= chunking.floor) {
        return {
          type: "stopped",
          stop: {
            type: "floor-overran",
            shardId: shard.key.shardId,
            fromRecord,
            size,
          },
        };
      }
      context.leaseCap.size = Math.max(chunking.floor, Math.floor(size / 2));
      context.log("case_law.bulk_load.chunk_halved", {
        shardId: shard.key.shardId,
        fromRecord,
        size,
        nextSize: context.leaseCap.size,
        ...counters,
      });
      continue;
    }
    attempt += 1;
    context.log("case_law.bulk_load.chunk_retried", {
      shardId: shard.key.shardId,
      fromRecord,
      size,
      attempt,
      reason: tried.reason,
      ...counters,
    });
    if (moved !== null) {
      return moved;
    }
    if (attempt >= chunking.attempts) {
      return {
        type: "stopped",
        stop: {
          type: "attempts-exhausted",
          shardId: shard.key.shardId,
          fromRecord,
          last: tried.reason,
        },
      };
    }
    await sleepUnlessStopped(
      governor.sleep,
      Math.max(
        Math.min(RETRY_DELAY_CAP_MS, RETRY_DELAY_MS * 2 ** (attempt - 1)),
        tried.reason === "upload-held" ? leaseWaitMs(tried.forMs) : 0,
      ),
      context.signal,
    );
  }
};

type DoorRun<T> =
  { type: "ran"; value: T } | { type: "stopped"; stop: BulkLoadRunStop };

/** Run bookkeeping through the write door, waiting out a busy lane a bounded number of times. */
const throughDoor = async <T>(
  context: RunContext,
  { shardId, phase }: { shardId: string; phase: "shard-open" | "finalization" },
  work: (scopedDb: ScopedDb) => Promise<T>,
): Promise<DoorRun<T>> => {
  for (let attempt = 1; ; attempt += 1) {
    const ran = await context.write(work);
    switch (ran.type) {
      case "ran":
        return ran;
      case "overran":
        return {
          type: "stopped",
          stop: { type: "bookkeeping-overran", shardId, phase },
        };
      case "busy":
        break;
    }
    if (attempt >= context.chunking.attempts) {
      return {
        type: "stopped",
        stop: {
          type: "bookkeeping-lane-busy",
          shardId,
          phase,
        },
      };
    }
    await sleepUnlessStopped(
      context.governor.sleep,
      Math.min(RETRY_DELAY_CAP_MS, RETRY_DELAY_MS * 2 ** (attempt - 1)),
      context.signal,
    );
  }
};

/** Load one shard from where its ledger stands to its last decision. */
const loadShard = async (
  context: RunContext,
  shard: AdmittedBulkShard,
): Promise<BulkLoadRunStop | null> => {
  const { admitted } = context;
  const loaded = await readAdmittedBulkShard({
    objects: context.objects,
    outputPrefix: context.outputPrefix,
    runId: admitted.claim.runId,
    shard,
  });
  if (loaded.isErr()) {
    return refusedStop(loaded.error);
  }
  const key: BulkLoadShardKey = {
    sourceId: context.sourceId,
    runId: admitted.claim.runId,
    shardId: shard.shardId,
  };
  const opened = await throughDoor(
    context,
    { shardId: shard.shardId, phase: "shard-open" },
    async (scopedDb) =>
      await scopedDb(
        async (tx) =>
          await openBulkLoadShardTx(tx, {
            key,
            writes: context.writes,
            extract: admitted.extract,
            part: admitted.part,
            shard,
            location: context.location,
            versions: loaded.value.versions,
            quarantined: loaded.value.quarantined,
          }),
      ),
  );
  if (opened.type === "stopped") {
    return opened.stop;
  }
  if (opened.value.isErr()) {
    return refusedStop(opened.value.error);
  }
  const records = loaded.value.decisions.map((record, line) => ({
    line,
    record,
  }));
  let nextRecord = opened.value.value.nextRecord;
  const start = context.starts.get(shard.shardId) ?? 0;
  if (context.maxDecisions !== undefined && start !== nextRecord) {
    return unreportedCommit(shard.shardId, start, nextRecord);
  }
  while (nextRecord < records.length) {
    // db-await-in-loop: one chunk at a time under the exclusive graph gate, as the governor admits them.
    const outcome = await loadNextChunk(
      context,
      { key, members: loaded.value.members, records },
      nextRecord,
    );
    if (outcome.type === "stopped") {
      return outcome.stop;
    }
    const stop = context.pilot.stop();
    if (stop !== null) {
      return stop;
    }
    nextRecord = outcome.nextRecord;
  }
  return null;
};

type PartProgress = Awaited<ReturnType<typeof readBulkLoadPartProgress>>;

const readPartProgress = async (options: BulkLoadRunOptions, runId: string) =>
  await options.read(
    async (tx) =>
      await readBulkLoadPartProgress(tx, {
        sourceId: options.sourceId,
        runId,
        extract: options.extract,
        part: options.part,
      }),
  );

const ledgerMismatch = (message: string): BulkLoadRunStop => ({
  type: "refused",
  refusal: { type: "ledger-mismatch" },
  message,
});

const checkPartProgress = ({
  admitted,
  progress,
  location,
  writes,
}: {
  admitted: AdmittedBulkPart;
  progress: PartProgress;
  location: string;
  writes: CaseLawBulkLoadWrites;
}): BulkLoadRunStop | null => {
  const shards = new Map(
    admitted.shards.map((shard) => [shard.shardId, shard]),
  );
  for (const row of progress) {
    const shard = shards.get(row.shardId);
    if (shard?.manifestSha256 !== row.manifestSha256) {
      return ledgerMismatch(
        `Shard ${row.shardId} has a different manifest in the ledger`,
      );
    }
    // Checked here too, not only as a shard opens: a part every shard of which
    // an insert loaded would otherwise count as replaced.
    if (row.writes !== writes) {
      return ledgerMismatch(
        `Shard ${row.shardId} was opened by a load that ${row.writes}s; transform the part again to ${writes} its decisions`,
      );
    }
    if (row.finalization?.outcome === "restored") {
      return ledgerMismatch(
        `The load of shard ${row.shardId} was restored; transform the part again to ${writes} its decisions`,
      );
    }
    if (
      !row.objectsMarked &&
      row.finalization?.versions &&
      row.finalization.location !== location
    ) {
      return ledgerMismatch(
        `Shard ${row.shardId} is being finalized at a different output location`,
      );
    }
  }
  return null;
};

const tagLoadedShard = async (
  context: RunContext,
  row: PartProgress[number],
  onMarked: () => void,
): Promise<BulkLoadRunStop | null> => {
  const key = {
    sourceId: context.sourceId,
    runId: context.admitted.claim.runId,
    shardId: row.shardId,
  };
  const versions = row.finalization?.versions;
  const eligible = versions
    ? ([
        [BULK_SHARD_FILES.DECISIONS, versions.decisions],
        [BULK_SHARD_FILES.MEMBERS, versions.members],
      ] as const)
    : [];
  let expired = 0;
  let tagged = 0;
  for (const [name, versionId] of eligible) {
    // A loader exception may still need both the decision line and its raw frame.
    if (
      row.excepted > 0 ||
      (name === BULK_SHARD_FILES.MEMBERS &&
        row.finalization?.pack !== "disposable")
    ) {
      continue;
    }
    const objectKey = bulkShardFileKey(
      context.outputPrefix,
      key.runId,
      key.shardId,
      name,
    );
    const status = await context.tagLoaded(objectKey, versionId);
    if (status === "expired") {
      expired += 1;
      continue;
    }
    if (status !== "tagged") {
      return ledgerMismatch(`Shard ${row.shardId} retained ${name}: ${status}`);
    }
    tagged += 1;
  }
  const retained = versions
    ? undefined
    : {
        location: context.location,
        outcome: "retained-unversioned" as const,
        manifest: context.admitted.shards.find(
          (shard) => shard.shardId === row.shardId,
        )?.manifest,
      };
  const recorded = await throughDoor(
    context,
    { shardId: row.shardId, phase: "finalization" },
    async (scopedDb) => {
      const marked = await scopedDb(
        async (tx) => await markBulkLoadShardObjectsTx(tx, key, retained),
      );
      if (marked) {
        onMarked();
      }
      return marked;
    },
  );
  if (recorded.type === "stopped") {
    return recorded.stop;
  }
  if (!recorded.value) {
    return ledgerMismatch(
      `Shard ${row.shardId} is not loaded any more: a restore wrote over it`,
    );
  }
  context.log("case_law.bulk_load.shard_marked", {
    shardId: row.shardId,
    objects: tagged,
    expired,
    outcome: retained?.outcome ?? "marked",
  });
  return null;
};

/** Tag only after all decisions commit, then checkpoint each shard's tags. */
const tagLoadedPart = async (context: RunContext) => {
  const { admitted, location } = context;
  const progress = await readPartProgress(context, admitted.claim.runId);
  const mismatch = checkPartProgress({
    admitted,
    progress,
    location,
    writes: context.writes,
  });
  if (mismatch !== null) {
    return { marked: 0, stop: mismatch };
  }
  const byShard = new Map(progress.map((row) => [row.shardId, row]));
  const unloaded = admitted.shards.find(
    ({ shardId }) => byShard.get(shardId)?.loaded !== true,
  );
  if (unloaded !== undefined) {
    return panic(
      `Shard ${unloaded.shardId} is not loaded, so its part is not tagged`,
    );
  }
  let marked = 0;
  const onMarked = () => {
    marked += 1;
  };
  for (const shard of admitted.shards) {
    const row = byShard.get(shard.shardId);
    if (!row) {
      return panic("Loaded shard has no ledger row");
    }
    if (
      row.objectsMarked ||
      row.finalization?.outcome === "retained-unversioned"
    ) {
      continue;
    }
    // db-await-in-loop: checkpoint the expiry tags of each shard before proceeding to the next.
    const stop = await tagLoadedShard(context, row, onMarked);
    if (stop !== null) {
      return { marked, stop };
    }
  }
  return { marked, stop: null };
};

/** What a load would write, read under the same governor and stop signal. */
const surveyAdmittedPart = async (
  options: BulkLoadRunOptions,
  part: AdmittedBulkPart,
  chunks: ChunkGovernor,
) =>
  await surveyBulkLoadPart({
    objects: options.objects,
    outputPrefix: options.outputPrefix,
    part,
    read: options.read,
    sourceId: options.sourceId,
    jurisdiction: options.jurisdiction,
    chunkSize: options.chunking.initial,
    writes: options.writes,
    chunks,
    pause: async (milliseconds) =>
      await sleepUnlessStopped(
        options.governor.sleep,
        milliseconds,
        options.signal,
      ),
    clock: options.governor.clock,
    signal: options.signal,
    log: options.log,
  });

/**
 * Load one extract part of the bulk transform's output, or, as a dry run,
 * check it and survey what a load would write without writing anything.
 *
 * The part must be complete and admitted (`readBulkLoadPart`, then
 * `admitBulkLoad` over the decisions its ledger has still to load). Then
 * every shard loads from where its ledger stands, a chunk at a time, each
 * chunk admitted by the shared load governor and sized by it and by the
 * upload lease; a stop names its reason, and a rerun resumes from the
 * ledger. Once every shard is loaded, its objects are tagged for expiry.
 * Each committed chunk logs its numbers; the summary adds them up.
 */
export const runBulkLoadPart = async (
  options: BulkLoadRunOptions,
): Promise<BulkLoadRunOutcome> => {
  const { chunking } = options;
  const pilot = insertPilot(options);
  if (
    !Number.isSafeInteger(chunking.floor) ||
    !Number.isSafeInteger(chunking.initial) ||
    !Number.isSafeInteger(chunking.attempts) ||
    chunking.floor < 1 ||
    chunking.initial < chunking.floor ||
    chunking.initial > SETTLED_DECISION_CHUNK_MAX ||
    chunking.attempts < 1
  ) {
    return panic(
      `Chunks of ${chunking.floor} to ${chunking.initial} decisions with ${chunking.attempts} attempts are no chunking`,
    );
  }
  // One statement replaces a chunk's rows. Under any other mode it would carry
  // every document of the chunk, held in the citation graph's exclusive lock.
  if (options.writes === "replace" && options.mode !== "canonical") {
    return panic(
      `A bulk load replaces decisions under canonical corpus storage, not ${options.mode}`,
    );
  }
  if (options.writes === "replace" && options.priorRows === null) {
    return panic(
      "A bulk load replaces decisions only where it can save what they were",
    );
  }
  const stopped = (stop: BulkLoadRunStop): BulkLoadRunOutcome => ({
    type: "stopped",
    stop,
    summary: emptySummary(),
  });
  const location = JSON.stringify([options.outputBucket, options.outputPrefix]);
  let progress: PartProgress = [];
  const admitted = await readBulkLoadPart({
    objects: options.objects,
    outputPrefix: options.outputPrefix,
    extract: options.extract,
    part: options.part,
    leftOutSha256: options.leftOutSha256,
    readExtractManifest: options.readExtractManifest,
    readFinalization: async (runId) => {
      progress = await readPartProgress(options, runId);
      return new Map(
        progress.flatMap(({ shardId, loaded, finalization, manifestSha256 }) =>
          finalization &&
          (finalization.versions ||
            (loaded && !options.dryRun && finalization.location === location))
            ? [
                [
                  shardId,
                  {
                    manifest: finalization.manifest,
                    manifestSha256,
                    ...(finalization.versions && {
                      versions: finalization.versions,
                    }),
                  },
                ] as const,
              ]
            : [],
        ),
      );
    },
  });
  if (admitted.isErr()) {
    return stopped(refusedStop(admitted.error));
  }
  if (admitted.value.sourceKey !== options.adapterKey) {
    return stopped({
      type: "refused",
      refusal: { type: "source-mismatch" },
      message: `Part ${options.extract}/${options.part} holds ${admitted.value.sourceKey} decisions, not ${options.adapterKey} ones`,
    });
  }
  const mismatch = checkPartProgress({
    admitted: admitted.value,
    progress,
    location,
    writes: options.writes,
  });
  if (mismatch !== null) {
    return stopped(mismatch);
  }
  const loadedManifests = new Map(
    progress.flatMap(({ shardId, loaded, manifestSha256 }) =>
      loaded ? [[shardId, manifestSha256] as const] : [],
    ),
  );
  const chunks = createChunkGovernor({
    governor: options.governor,
    initialSize: chunking.initial,
    minSize: chunking.floor,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    onHold: (hold) => {
      options.log("case_law.bulk_load.governor_held", hold);
    },
  });
  const source = {
    transact: options.read,
    sourceId: options.sourceId,
    adapterKey: options.adapterKey,
  };
  if (
    !options.dryRun &&
    loadedManifests.size === admitted.value.shards.length
  ) {
    // Finalization writes ledger marks only. Every shard is already loaded.
    const mapped = await validateBulkLoadSource(source);
    if (mapped.isErr()) {
      return stopped(refusedStop(mapped.error));
    }
  } else {
    const admission = await admitBulkLoad({
      ...source,
      jurisdiction: options.jurisdiction,
      decisions:
        admitted.value.decisions -
        progress.reduce((sum, { nextRecord }) => sum + nextRecord, 0),
      readFreeStorage: options.readFreeStorage,
    });
    if (admission.isErr()) {
      return stopped(refusedStop(admission.error));
    }
    if (options.dryRun) {
      const survey = await surveyAdmittedPart(options, admitted.value, chunks);
      if (survey.isErr()) {
        return stopped(refusedStop(survey.error));
      }
      if (survey.value.type === "governor-stopped") {
        return stopped(survey.value);
      }
      return {
        type: "surveyed",
        admission: admission.value,
        survey: survey.value.survey,
      };
    }
  }
  const context: RunContext = {
    ...options,
    location,
    admitted: admitted.value,
    chunks,
    pilot,
    starts: new Map(progress.map((row) => [row.shardId, row.nextRecord])),
    leaseCap: { size: chunking.initial },
    measures: [],
    refusedWrites: [],
  };
  const pending: AdmittedBulkShard[] = [];
  for (const shard of admitted.value.shards) {
    if (loadedManifests.has(shard.shardId)) {
      continue;
    }
    if (shard.versions) {
      pending.push(shard);
      continue;
    }
    const pins = await pinBulkShard({
      objects: options.objects,
      outputPrefix: options.outputPrefix,
      runId: admitted.value.claim.runId,
      shard,
    });
    if (pins.isErr()) {
      return stopped(refusedStop(pins.error));
    }
    pending.push({ ...shard, versions: pins.value });
  }
  for (const shard of pending) {
    // db-await-in-loop: shards load one after another, in ordinal order.
    const stop = await loadShard(context, shard);
    if (stop !== null) {
      const summary = summaryOf(context, 0);
      options.log("case_law.bulk_load.part_stopped", { ...stop, ...summary });
      return { type: "stopped", stop, summary };
    }
  }
  const finalization = await tagLoadedPart(context);
  const summary = summaryOf(context, finalization.marked);
  if (finalization.stop !== null) {
    options.log("case_law.bulk_load.part_stopped", {
      ...finalization.stop,
      ...summary,
    });
    return { type: "stopped", stop: finalization.stop, summary };
  }
  options.log("case_law.bulk_load.part_loaded", {
    extract: options.extract,
    part: options.part,
    ...summary,
  });
  return { type: "loaded", summary };
};
