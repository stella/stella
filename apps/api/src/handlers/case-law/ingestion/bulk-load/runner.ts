import { panic, Result } from "better-result";

import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import type { VerdictKind } from "@stll/db-load-gate/health";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  admitBulkLoad,
  validateBulkLoadSource,
} from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import type {
  BulkChunkInput,
  LoadedBulkChunk,
  PreparedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  bulkChunkSourceBytes,
  loadBulkChunk,
  narrowPreparedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import {
  type BulkLoadGovernor,
  type ChunkGovernor,
  createChunkGovernor,
  sleepUnlessStopped,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import {
  type BulkLoadShardKey,
  markBulkLoadShardObjectsTx,
  openBulkLoadShardTx,
  readBulkLoadPartProgress,
  reserveBulkLoadShardFinalizationTx,
} from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import {
  type AdmittedBulkPart,
  type AdmittedBulkShard,
  type BulkPartObjects,
  bulkShardFileKey,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import type {
  BulkLoadRefusal,
  BulkLoadRefusedError,
} from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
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
import type { BulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";
import type { RdsFreeStorageReading } from "@/api/lib/db/ebs-balance-reader";
import { errorTag } from "@/api/lib/errors/error-tag";
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { isPgError, PG_ERROR, pgCancellation } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The write door: each call runs its work with write handles, holding the
 * maintenance lane for that call only, so a load of many hours never keeps
 * the periodic passes out between its chunks. Busy when the lane stayed
 * held past the door's wait.
 */
export type BulkLoadWriteDoor = <T>(
  work: (scopedDb: ScopedDb, laneSignal: AbortSignal) => Promise<T>,
) => Promise<{ type: "ran"; value: T } | { type: "busy" }>;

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
      type: "bookkeeping-lane-busy";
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
  | "identity-raced"
  | "ledger-moved"
  | "gate-busy"
  | "lane-busy";

/** One committed chunk's numbers, as the load logs them. */
type ChunkMeasure = {
  delta: WriteDelta | null;
  decisions: number;
  inserted: number;
  chunkMs: number;
  gateHoldMs: number;
};

type BulkLoadRunSummary = {
  chunks: number;
  decisions: number;
  inserted: number;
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
  tagLoaded: (keys: readonly string[]) => Promise<void>;
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
  outputBucket: string;
  outputPrefix: string;
  extract: string;
  part: string;
  sourceId: SafeId<"caseLawSource">;
  adapterKey: string;
  jurisdiction: string;
  mode: CorpusStorageMode;
  /** Read-only transactions: admission, the survey, progress and counters. */
  read: ScopedDb;
  write: BulkLoadWriteDoor;
  putPacks: typeof putCorpusPacks;
  /** `prepareBulkChunk` in a deployment. */
  prepare: (
    input: BulkChunkInput,
  ) => Promise<Result<PreparedBulkChunk, BulkLoadRefusedError>>;
  readFreeStorage: () => Promise<RdsFreeStorageReading>;
  governor: BulkLoadGovernor;
  chunking: BulkLoadChunking;
  readAheadMaxSourceBytes?: number;
  /** Admission, part completeness and the pre-check survey; writes nothing. */
  dryRun: boolean;
  log: (event: string, fields: Record<string, unknown>) => void;
  signal?: AbortSignal;
};

/**
 * The 4096 MB task has a 75% ceiling of 3072 MB. Subtract the measured
 * baseline peak of 2253 MB, leaving 819 MB, and give the readied chunk
 * about half of it. The largest measured heap/source ratio was 7.30,
 * rounded up to 8: floor(409 / 8) = 51 MiB of source bytes, so at most
 * 8 x 51 MiB = 408 MiB (428 MB) of readied heap.
 */
export const READ_AHEAD_MAX_SOURCE_BYTES = 51 * 1024 ** 2;

const RETRY_DELAY_MS = 1000;
const RETRY_DELAY_CAP_MS = 30_000;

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
const chunkFailureOf = (error: unknown): "gate-busy" | "overran" | null => {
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
  const inserted = sum(({ inserted: count }) => count);
  return {
    chunks: measures.length,
    decisions,
    inserted,
    excepted: decisions - inserted,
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

/** What every chunk of one load shares. */
type RunContext = BulkLoadRunOptions & {
  admitted: AdmittedBulkPart;
  governor: BulkLoadGovernor;
  chunks: ChunkGovernor;
  readAheadMaxSourceBytes: number;
  /** The largest chunk the lease allows, halved by each overrun. */
  leaseCap: { size: number };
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
      chunkMs: number;
      sleepMs: number;
    }
  | { type: "readmit"; sleepMs: number }
  | { type: "resize"; size: number }
  | { type: "retry"; reason: ChunkRetry }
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

type PreparedChunk = Result<PreparedBulkChunk, BulkLoadRefusedError>;

type ChunkRange = { fromRecord: number; toRecord: number };

type ReadyAhead = ChunkRange & {
  controller: AbortController;
  /** Preparation writes nothing and its rejection is captured even if never read. */
  prepared: Promise<Result<PreparedChunk, unknown>>;
};

type LoadingShard = {
  key: BulkLoadShardKey;
  members: Uint8Array;
  records: BulkChunkInput["records"];
  ahead: ReadyAhead | null;
  /** Wait for a discarded decoder without retaining its prepared result. */
  discarded: Promise<undefined> | null;
  loggedReadAheadSkip: boolean;
};

const readiedFor = (
  ahead: ReadyAhead,
  { fromRecord, toRecord }: ChunkRange,
): boolean => ahead.fromRecord === fromRecord && ahead.toRecord >= toRecord;

const prepareLines = async (
  context: RunContext,
  shard: LoadingShard,
  range: ChunkRange & Pick<BulkChunkInput, "signal">,
): Promise<PreparedChunk> =>
  await context.prepare({
    members: shard.members,
    records: shard.records.slice(range.fromRecord, range.toRecord),
    ...range,
    jurisdiction: context.jurisdiction,
  });

const discardReadAhead = (shard: LoadingShard, previous: ReadyAhead): void => {
  previous.controller.abort();
  shard.ahead = null;
  shard.discarded = previous.prepared.then(() => undefined);
};

const preparedAdmitted = async (
  context: RunContext,
  shard: LoadingShard,
  range: ChunkRange,
  ahead: ReadyAhead | null,
): Promise<PreparedChunk> => {
  const successor =
    shard.ahead?.fromRecord === range.toRecord ? shard.ahead : null;
  const detached = ahead === successor ? null : ahead;
  if (ahead !== null && readiedFor(ahead, range)) {
    // Use the run's abort signal without adding a preparation deadline.
    const readied = await withTimeout(async () => await ahead.prepared, {
      label: "bulk load read-ahead",
      timeoutMs: 0,
      signal: context.signal,
    });
    shard.ahead = null;
    if (readied.isOk() && readied.value.isOk()) {
      return Result.ok(
        narrowPreparedBulkChunk(readied.value.value, range.toRecord),
      );
    }
    // The failure may be in a line outside the admitted prefix.
  } else {
    detached?.controller.abort();
  }
  const pending = shard.ahead;
  if (pending !== null && pending !== successor) {
    discardReadAhead(shard, pending);
  }
  if (detached !== null || shard.discarded !== null) {
    await withTimeout(
      async () => await Promise.all([detached?.prepared, shard.discarded]),
      { label: "bulk load read-ahead", timeoutMs: 0, signal: context.signal },
    );
    shard.discarded = null;
  }
  return await prepareLines(context, shard, {
    ...range,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
};

const readyAhead = (
  context: RunContext,
  shard: LoadingShard,
  fromRecord: number,
): void => {
  const toRecord = Math.min(
    shard.records.length,
    fromRecord + context.leaseCap.size,
  );
  const range = { fromRecord, toRecord };
  const previous = shard.ahead;
  if (
    previous !== null &&
    !previous.controller.signal.aborted &&
    readiedFor(previous, range)
  ) {
    return;
  }
  if (toRecord <= fromRecord) {
    previous?.controller.abort();
    return;
  }
  const rangeBytes = bulkChunkSourceBytes(shard.records, range);
  const capBytes = context.readAheadMaxSourceBytes;
  if (rangeBytes > capBytes) {
    if (previous !== null) {
      discardReadAhead(shard, previous);
    }
    if (!shard.loggedReadAheadSkip) {
      shard.loggedReadAheadSkip = true;
      context.log("case_law.bulk_load.read_ahead_skipped", {
        shardId: shard.key.shardId,
        ...range,
        rangeBytes,
        capBytes,
      });
    }
    return;
  }
  previous?.controller.abort();
  const finishing = previous?.prepared ?? shard.discarded;
  shard.discarded = null;
  const controller = new AbortController();
  const signal =
    context.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, context.signal]);
  shard.ahead = {
    ...range,
    controller,
    prepared: Result.tryPromise({
      try: async () => {
        // A replacement may start only after the previous decoder has unwound.
        if (finishing !== null) {
          await finishing;
        }
        signal.throwIfAborted();
        return await prepareLines(context, shard, { ...range, signal });
      },
      catch: (cause: unknown) => cause,
    }),
  };
};

/** Recheck admission in the write lane before loading the prepared chunk. */
const attemptChunk = async (
  context: RunContext,
  {
    key,
    prepared,
    fromRecord,
    toRecord,
  }: ChunkRange & {
    key: BulkLoadShardKey;
    prepared: PreparedChunk;
  },
): Promise<ChunkAttempt> => {
  if (prepared.isErr()) {
    return { type: "stopped", stop: refusedStop(prepared.error) };
  }
  const settled: {
    chunk?: Extract<ChunkAttempt, { type: "committed" }>;
    signal?: AbortSignal;
  } = {};
  const ran = await Result.tryPromise({
    try: async () =>
      await context.write(async (scopedDb, signal) => {
        signal.throwIfAborted();
        const admission = await context.chunks.recheck();
        signal.throwIfAborted();
        if (admission.type === "stopped") {
          return {
            type: "not-loaded" as const,
            attempt: {
              type: "stopped" as const,
              stop: {
                type: "governor-stopped" as const,
                verdict: admission.verdict,
              },
            },
          };
        }
        if (admission.type === "hold") {
          return {
            type: "not-loaded" as const,
            attempt: {
              type: "readmit" as const,
              sleepMs: Math.max(0, admission.until - context.governor.clock()),
            },
          };
        }
        if (toRecord - fromRecord > admission.size) {
          return {
            type: "not-loaded" as const,
            attempt: { type: "resize" as const, size: admission.size },
          };
        }
        const started = performance.now();
        const load = await Result.tryPromise({
          try: async () =>
            await loadBulkChunk({
              scopedDb,
              putPacks: context.putPacks,
              key,
              adapterKey: context.adapterKey,
              jurisdiction: context.jurisdiction,
              chunk: prepared.value,
              mode: context.mode,
              signal,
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
          const committed = {
            type: "committed" as const,
            loaded: loaded.value,
            chunkMs,
            sleepMs: admission.sleepMs,
          };
          settled.chunk = committed;
          settled.signal = signal;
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
  if (ran.value.type === "busy") {
    return { type: "retry", reason: "lane-busy" };
  }
  const granted = ran.value.value;
  if (granted.type === "failed") {
    return failureOf(granted.cause);
  }
  if (granted.type === "not-loaded") {
    return granted.attempt;
  }
  if (granted.type === "committed") {
    return granted;
  }
  const { error, chunkMs } = granted;
  const { refusal } = error;
  switch (refusal.type) {
    case "payloads-unstaged": {
      const { packFailures } = error;
      if (
        packFailures?.some(
          (cause) => pgCancellation(cause) === "user_request",
        ) === true
      ) {
        return operatorCancelled(key.shardId, fromRecord, "staging");
      }
      const cancelled = packFailures?.find(
        (cause) => pgCancellation(cause) === "unknown",
      );
      if (cancelled !== undefined) {
        return panic("A bulk load chunk was cancelled", cancelled);
      }
      return chunkMs >= context.chunking.leaseBudgetMs ||
        packFailures?.some((cause) => chunkFailureOf(cause) === "overran") ===
          true
        ? { type: "overran" }
        : { type: "retry", reason: refusal.type };
    }
    case "identity-raced":
    case "ledger-moved":
      return { type: "retry", reason: refusal.type };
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
      return { type: "stopped", stop: refusedStop(error) };
    default: {
      refusal satisfies never;
      return panic("Unhandled bulk load refusal", refusal);
    }
  }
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
  shard: LoadingShard,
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
  let ahead = shard.ahead;
  for (;;) {
    context.signal?.throwIfAborted();
    const admission = await context.chunks.admit();
    if (admission.type === "stopped") {
      return {
        type: "stopped",
        stop: { type: "governor-stopped", verdict: admission.verdict },
      };
    }
    const size = Math.min(admission.size, context.leaseCap.size, recheckedSize);
    if (size < recheckedSize) {
      recheckedSize = size;
      attempt = 0;
    }
    const toRecord = Math.min(shard.records.length, fromRecord + size);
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
    const range = { fromRecord, toRecord };
    const prepared = await preparedAdmitted(context, shard, range, ahead);
    // A refused load may leave its decision ids reserved until the lease ends.
    ahead = null;
    if (prepared.isOk()) {
      context.signal?.throwIfAborted();
      readyAhead(context, shard, toRecord);
    }
    const tried = await attemptChunk(context, {
      key: shard.key,
      prepared,
      ...range,
    });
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
      context.chunks.committed(tried.loaded.timings.gateHoldMs);
      const decisions = toRecord - fromRecord;
      context.measures.push({
        delta,
        decisions,
        inserted: tried.loaded.inserted,
        chunkMs: tried.chunkMs,
        gateHoldMs: tried.loaded.timings.gateHoldMs,
      });
      context.log("case_law.bulk_load.chunk_committed", {
        shardId: shard.key.shardId,
        fromRecord,
        toRecord,
        inserted: tried.loaded.inserted,
        excepted: tried.loaded.exceptions.length,
        chunkMs: Math.round(tried.chunkMs),
        ...tried.loaded.timings,
        ...counters,
        walBytesPerDecision: delta === null ? null : delta.walBytes / decisions,
        tuplesInsertedPerDecision:
          delta === null ? null : delta.tuplesInserted / decisions,
        tuplesUpdatedPerDecision:
          delta === null ? null : delta.tuplesUpdated / decisions,
      });
      if (stop !== null) {
        return { type: "stopped", stop };
      }
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, context.signal);
      return { type: "advanced", nextRecord: tried.loaded.progress.nextRecord };
    }
    context.chunks.refused();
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
    if (tried.reason === "ledger-moved") {
      // Another load moved the shard: resume from where its ledger stands.
      // db-await-in-loop: read again only after another load moved the ledger, within the bounded tries.
      const progress = await context.read(
        async (tx) =>
          await readBulkLoadPartProgress(tx, {
            sourceId: context.sourceId,
            runId: shard.key.runId,
            extract: context.extract,
            part: context.part,
          }),
      );
      const moved = progress.find(
        ({ shardId }) => shardId === shard.key.shardId,
      );
      if (moved !== undefined && moved.nextRecord !== fromRecord) {
        return { type: "advanced", nextRecord: moved.nextRecord };
      }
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
      Math.min(RETRY_DELAY_CAP_MS, RETRY_DELAY_MS * 2 ** (attempt - 1)),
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
    if (ran.type === "ran") {
      return ran;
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
            extract: admitted.extract,
            part: admitted.part,
            shard,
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
  const loading: LoadingShard = {
    key,
    members: loaded.value.members,
    records,
    ahead: null,
    discarded: null,
    loggedReadAheadSkip: false,
  };
  try {
    let nextRecord = opened.value.value.nextRecord;
    while (nextRecord < records.length) {
      // db-await-in-loop: one chunk at a time under the exclusive graph gate, as the governor admits them.
      const outcome = await loadNextChunk(context, loading, nextRecord);
      if (outcome.type === "stopped") {
        return outcome.stop;
      }
      nextRecord = outcome.nextRecord;
    }
    return null;
  } finally {
    loading.ahead?.controller.abort();
  }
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

const checkPartProgress = (
  admitted: AdmittedBulkPart,
  progress: PartProgress,
  location: string,
): BulkLoadRunStop | null => {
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
    if (row.finalization !== null && row.finalization.location !== location) {
      return ledgerMismatch(
        `Shard ${row.shardId} is being finalized at a different output location`,
      );
    }
  }
  return null;
};

const tagLoadedShard = async (
  context: RunContext,
  shard: AdmittedBulkShard,
  location: string,
): Promise<BulkLoadRunStop | null> => {
  const key = {
    sourceId: context.sourceId,
    runId: context.admitted.claim.runId,
    shardId: shard.shardId,
  };
  const reserved = await throughDoor(
    context,
    { shardId: shard.shardId, phase: "finalization" },
    async (scopedDb) =>
      await scopedDb(
        async (tx) =>
          await reserveBulkLoadShardFinalizationTx(tx, key, {
            location,
            shard,
          }),
      ),
  );
  if (reserved.type === "stopped") {
    return reserved.stop;
  }
  if (!reserved.value) {
    return ledgerMismatch(
      `Shard ${shard.shardId} could not reserve finalization at this output location`,
    );
  }
  const listing = await context.objects.list(
    bulkShardFileKey(context.outputPrefix, key.runId, key.shardId, ""),
  );
  if (listing.isErr()) {
    return refusedStop(listing.error);
  }
  const keys = listing.value;
  await context.tagLoaded(keys);
  const recorded = await throughDoor(
    context,
    { shardId: shard.shardId, phase: "finalization" },
    async (scopedDb) =>
      await scopedDb(async (tx) => await markBulkLoadShardObjectsTx(tx, key)),
  );
  if (recorded.type === "stopped") {
    return recorded.stop;
  }
  if (!recorded.value) {
    return panic(`Shard ${shard.shardId} was loaded but its mark failed`);
  }
  context.log("case_law.bulk_load.shard_marked", {
    shardId: shard.shardId,
    objects: keys.length,
  });
  return null;
};

/** Tag only after all decisions commit, then checkpoint each shard's tags. */
const tagLoadedPart = async (context: RunContext, location: string) => {
  const { admitted } = context;
  const progress = await readPartProgress(context, admitted.claim.runId);
  const mismatch = checkPartProgress(admitted, progress, location);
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
  for (const shard of admitted.shards) {
    const row = byShard.get(shard.shardId);
    if (row?.objectsMarked === true && row.finalization !== null) {
      continue;
    }
    // db-await-in-loop: checkpoint the expiry tags of each shard before proceeding to the next.
    const stop = await tagLoadedShard(context, shard, location);
    if (stop !== null) {
      return { marked, stop };
    }
    marked += 1;
  }
  return { marked, stop: null };
};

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
    readExtractManifest: options.readExtractManifest,
    readFinalization: async (runId) => {
      progress = await readPartProgress(options, runId);
      return new Map(
        progress.flatMap(({ shardId, loaded, finalization, manifestSha256 }) =>
          !options.dryRun && loaded && finalization?.location === location
            ? [
                [
                  shardId,
                  { manifest: finalization.manifest, manifestSha256 },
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
  const mismatch = checkPartProgress(admitted.value, progress, location);
  if (mismatch !== null) {
    return stopped(mismatch);
  }
  const loadedManifests = new Map(
    progress.flatMap(({ shardId, loaded, manifestSha256 }) =>
      loaded ? [[shardId, manifestSha256] as const] : [],
    ),
  );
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
      const survey = await surveyBulkLoadPart({
        objects: options.objects,
        outputPrefix: options.outputPrefix,
        part: admitted.value,
        read: options.read,
        sourceId: options.sourceId,
        jurisdiction: options.jurisdiction,
        chunkSize: chunking.initial,
      });
      if (survey.isErr()) {
        return stopped(refusedStop(survey.error));
      }
      return {
        type: "surveyed",
        admission: admission.value,
        survey: survey.value,
      };
    }
  }
  const context: RunContext = {
    ...options,
    readAheadMaxSourceBytes:
      options.readAheadMaxSourceBytes ?? READ_AHEAD_MAX_SOURCE_BYTES,
    admitted: admitted.value,
    chunks: createChunkGovernor({
      governor: options.governor,
      initialSize: chunking.initial,
      minSize: chunking.floor,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onHold: (hold) => {
        options.log("case_law.bulk_load.governor_held", hold);
      },
    }),
    leaseCap: { size: chunking.initial },
    measures: [],
    refusedWrites: [],
  };
  for (const shard of admitted.value.shards) {
    // A shard the ledger holds loaded from this very manifest is not read
    // again: a resumed run starts at the first shard still loading.
    if (loadedManifests.get(shard.shardId) === shard.manifestSha256) {
      continue;
    }
    // db-await-in-loop: shards load one after another, in ordinal order.
    const stop = await loadShard(context, shard);
    if (stop !== null) {
      const summary = summaryOf(context, 0);
      options.log("case_law.bulk_load.part_stopped", { ...stop, ...summary });
      return { type: "stopped", stop, summary };
    }
  }
  const finalization = await tagLoadedPart(context, location);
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
