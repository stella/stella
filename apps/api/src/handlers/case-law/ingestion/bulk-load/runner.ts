import { panic, Result } from "better-result";

import type { VerdictKind } from "@stll/db-load-gate/health";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { admitBulkLoad } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import type {
  BulkChunkInput,
  LoadedBulkChunk,
  PreparedBulkChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import { loadBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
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
import type { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The write door: each call runs its work with write handles, holding the
 * maintenance lane for that call only, so a load of many hours never keeps
 * the periodic passes out between its chunks. Busy when the lane stayed
 * held past the door's wait.
 */
export type BulkLoadWriteDoor = <T>(
  work: (scopedDb: ScopedDb) => Promise<T>,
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
  /** A chunk at the floor size still overran its lease or its time. */
  | { type: "floor-overran"; shardId: string; fromRecord: number; size: number }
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
type ChunkMeasure = WriteDelta & {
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
  walBytes: number;
  tuplesInserted: number;
  tuplesUpdated: number;
  walBytesPerDecision: number | null;
  tuplesInsertedPerDecision: number | null;
  tuplesUpdatedPerDecision: number | null;
  chunkMsP50: number | null;
  chunkMsP95: number | null;
  gateHoldMsP50: number | null;
  gateHoldMsP95: number | null;
  /** Tries refused before they committed, and what they wrote all the same. */
  refusedTries: number;
  refusedWalBytes: number;
  refusedTuplesInserted: number;
  refusedTuplesUpdated: number;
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
  /** Admission, part completeness and the pre-check survey; writes nothing. */
  dryRun: boolean;
  log: (event: string, fields: Record<string, unknown>) => void;
  signal?: AbortSignal;
};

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
  if (
    isPgError(error, PG_ERROR.QUERY_CANCELED) ||
    causes(error).some(
      (cause) => cause instanceof DOMException && cause.name === "TimeoutError",
    )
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
  const refused = (pick: (delta: WriteDelta) => number) =>
    refusedWrites.reduce((total, delta) => total + pick(delta), 0);
  const sum = (pick: (measure: ChunkMeasure) => number) =>
    measures.reduce((total, measure) => total + pick(measure), 0);
  const decisions = sum(({ decisions: count }) => count);
  const perDecision = (total: number) =>
    decisions === 0 ? null : total / decisions;
  const walBytes = sum(({ walBytes: bytes }) => bytes);
  const tuplesInserted = sum(({ tuplesInserted: count }) => count);
  const tuplesUpdated = sum(({ tuplesUpdated: count }) => count);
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
    refusedWalBytes: refused(({ walBytes: bytes }) => bytes),
    refusedTuplesInserted: refused(({ tuplesInserted: count }) => count),
    refusedTuplesUpdated: refused(({ tuplesUpdated: count }) => count),
    shardsMarked,
  };
};

/** What every chunk of one load shares. */
type RunContext = BulkLoadRunOptions & {
  admitted: AdmittedBulkPart;
  governor: BulkLoadGovernor;
  chunks: ChunkGovernor;
  /** The largest chunk the lease allows, halved by each overrun. */
  leaseCap: { size: number };
  measures: ChunkMeasure[];
  /** What each refused try wrote before it was refused. */
  refusedWrites: WriteDelta[];
};

/** Where the shard's ledger stands after a chunk, or why the load stopped. */
type ChunkOutcome =
  | { type: "advanced"; nextRecord: number }
  | { type: "stopped"; stop: BulkLoadRunStop };

type ChunkAttempt =
  | { type: "committed"; loaded: LoadedBulkChunk; chunkMs: number }
  | { type: "retry"; reason: ChunkRetry }
  | { type: "overran" }
  | { type: "stopped"; stop: BulkLoadRunStop };

const refusedStop = (error: BulkLoadRefusedError): BulkLoadRunStop => ({
  type: "refused",
  refusal: error.refusal,
  message: error.message,
});

/** One try of one chunk: prepare it from the shard, then load it. */
const attemptChunk = async (
  context: RunContext,
  {
    key,
    members,
    records,
    fromRecord,
    toRecord,
  }: {
    key: BulkLoadShardKey;
    members: Uint8Array;
    records: BulkChunkInput["records"];
    fromRecord: number;
    toRecord: number;
  },
): Promise<ChunkAttempt> => {
  // Prepared again on every try: a refused chunk's reservations hold its
  // decision ids until their lease ends.
  const prepared = await context.prepare({
    members,
    records,
    fromRecord,
    toRecord,
    jurisdiction: context.jurisdiction,
  });
  if (prepared.isErr()) {
    return { type: "stopped", stop: refusedStop(prepared.error) };
  }
  const started = performance.now();
  const ran = await Result.tryPromise({
    try: async () =>
      await context.write(
        async (scopedDb) =>
          await loadBulkChunk({
            scopedDb,
            putPacks: context.putPacks,
            key,
            adapterKey: context.adapterKey,
            jurisdiction: context.jurisdiction,
            chunk: prepared.value,
            mode: context.mode,
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          }),
      ),
    catch: (cause: unknown) => cause,
  });
  const chunkMs = performance.now() - started;
  if (ran.isErr()) {
    const failure = chunkFailureOf(ran.error);
    if (failure === null) {
      // Neither a busy graph nor an overrun: stop loudly; a rerun resumes
      // from the ledger.
      return panic("A bulk load chunk failed", ran.error);
    }
    return failure === "overran"
      ? { type: "overran" }
      : { type: "retry", reason: failure };
  }
  if (ran.value.type === "busy") {
    return { type: "retry", reason: "lane-busy" };
  }
  const loaded = ran.value.value;
  if (loaded.isOk()) {
    return { type: "committed", loaded: loaded.value, chunkMs };
  }
  const { refusal } = loaded.error;
  switch (refusal.type) {
    case "payloads-unstaged":
      return chunkMs >= context.chunking.leaseBudgetMs
        ? { type: "overran" }
        : { type: "retry", reason: refusal.type };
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
      return { type: "stopped", stop: refusedStop(loaded.error) };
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
  shard: {
    key: BulkLoadShardKey;
    members: Uint8Array;
    records: BulkChunkInput["records"];
  },
  initialFrom: number,
): Promise<ChunkOutcome> => {
  const { chunking, governor } = context;
  const fromRecord = initialFrom;
  let attempt = 0;
  for (;;) {
    context.signal?.throwIfAborted();
    const admission = await context.chunks.admit();
    if (admission.type === "stopped") {
      return {
        type: "stopped",
        stop: { type: "governor-stopped", verdict: admission.verdict },
      };
    }
    const size = Math.min(admission.size, context.leaseCap.size);
    const toRecord = Math.min(shard.records.length, fromRecord + size);
    // db-await-in-loop: the write counters are read around each chunk try, to measure it.
    const before = await readWriteCounters(context.read);
    const tried = await attemptChunk(context, {
      key: shard.key,
      members: shard.members,
      records: shard.records.slice(fromRecord, toRecord),
      fromRecord,
      toRecord,
    });
    // A refused try writes too (its upload reservations, at least): its
    // writes count toward the run's, apart from the committed chunks'.
    // db-await-in-loop: the write counters are read again after every try.
    const delta = await readWriteDelta(context.read, before);
    if (tried.type === "committed") {
      context.chunks.committed(tried.loaded.timings.gateHoldMs);
      const decisions = toRecord - fromRecord;
      context.measures.push({
        ...delta,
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
        ...delta,
        walBytesPerDecision: delta.walBytes / decisions,
        tuplesInsertedPerDecision: delta.tuplesInserted / decisions,
        tuplesUpdatedPerDecision: delta.tuplesUpdated / decisions,
      });
      await sleepUnlessStopped(
        governor.sleep,
        admission.sleepMs,
        context.signal,
      );
      return { type: "advanced", nextRecord: tried.loaded.progress.nextRecord };
    }
    context.chunks.refused();
    context.refusedWrites.push(delta);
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
        ...delta,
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
      ...delta,
    });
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
  shard: AdmittedBulkShard,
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
          type: "attempts-exhausted",
          shardId: shard.shardId,
          fromRecord: 0,
          last: "lane-busy",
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
    shard,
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
  let nextRecord = opened.value.value.nextRecord;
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
    nextRecord = outcome.nextRecord;
  }
  return null;
};

/**
 * Tag the objects of every shard of the part, run once every shard of it
 * loaded, and record each shard as marked: the expiry of the transform's
 * output takes only what the ledger holds loaded. Tagged before the mark, so
 * a shard marked in the ledger always carries its tags; a shard the ledger
 * does not hold loaded is never tagged.
 */
const tagLoadedPart = async (context: RunContext): Promise<number> => {
  const { admitted } = context;
  const progress = await context.read(
    async (tx) =>
      await readBulkLoadPartProgress(tx, {
        sourceId: context.sourceId,
        runId: admitted.claim.runId,
        extract: admitted.extract,
        part: admitted.part,
      }),
  );
  const byShard = new Map(progress.map((row) => [row.shardId, row]));
  const unloaded = admitted.shards.find(
    ({ shardId }) => byShard.get(shardId)?.loaded !== true,
  );
  if (unloaded !== undefined) {
    // Every shard loaded before the part is tagged; expiry must never take
    // objects of a shard still loading.
    return panic(
      `Shard ${unloaded.shardId} is not loaded, so its part is not tagged`,
    );
  }
  let marked = 0;
  for (const shard of admitted.shards) {
    if (byShard.get(shard.shardId)?.objectsMarked === true) {
      continue;
    }
    const keys = await context.objects.list(
      bulkShardFileKey(
        context.outputPrefix,
        admitted.claim.runId,
        shard.shardId,
        "",
      ),
    );
    await context.tagLoaded(keys);
    const recorded = await throughDoor(
      context,
      shard,
      async (scopedDb) =>
        await scopedDb(
          async (tx) =>
            await markBulkLoadShardObjectsTx(tx, {
              sourceId: context.sourceId,
              runId: admitted.claim.runId,
              shardId: shard.shardId,
            }),
        ),
    );
    if (recorded.type === "stopped" || !recorded.value) {
      return panic(`Shard ${shard.shardId} was loaded but its mark failed`);
    }
    marked += 1;
    context.log("case_law.bulk_load.shard_marked", {
      shardId: shard.shardId,
      objects: keys.length,
    });
  }
  return marked;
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
  const admitted = await readBulkLoadPart({
    objects: options.objects,
    outputPrefix: options.outputPrefix,
    extract: options.extract,
    part: options.part,
    readExtractManifest: options.readExtractManifest,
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
  const progress = await options.read(
    async (tx) =>
      await readBulkLoadPartProgress(tx, {
        sourceId: options.sourceId,
        runId: admitted.value.claim.runId,
        extract: options.extract,
        part: options.part,
      }),
  );
  const admission = await admitBulkLoad({
    transact: options.read,
    sourceId: options.sourceId,
    adapterKey: options.adapterKey,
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
  const context: RunContext = {
    ...options,
    admitted: admitted.value,
    chunks: createChunkGovernor({
      governor: options.governor,
      initialSize: chunking.initial,
      minSize: chunking.floor,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }),
    leaseCap: { size: chunking.initial },
    measures: [],
    refusedWrites: [],
  };
  const loadedManifests = new Map(
    progress.flatMap(({ shardId, loaded, manifestSha256 }) =>
      loaded ? [[shardId, manifestSha256] as const] : [],
    ),
  );
  for (const shard of admitted.value.shards) {
    // A shard the ledger holds loaded from this very manifest is not read
    // again: a resumed run starts at the first shard still loading. One whose
    // manifest changed goes on to its ledger check, which refuses it.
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
  const summary = summaryOf(context, await tagLoadedPart(context));
  options.log("case_law.bulk_load.part_loaded", {
    extract: options.extract,
    part: options.part,
    ...summary,
  });
  return { type: "loaded", summary };
};
