import { panic, Result } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";
import type { VerdictKind } from "@stll/db-load-gate/health";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { admitBulkLoad } from "@/api/handlers/case-law/ingestion/bulk-load/admission";
import {
  type BulkLoadGovernor,
  createChunkGovernor,
  measuredMs,
  sleepUnlessStopped,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { readBulkLoadPartProgress } from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import type { BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  decodePriorSave,
  parsePriorSaveKey,
  type PriorDecision,
  priorPartPrefix,
} from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import type {
  BulkLoadRefusal,
  BulkLoadRefusedError,
} from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  restoreBulkChunk,
  type RestoredChunk,
  type RestoreLeft,
  type RestoreLeftKind,
  surveyRestoreChunk,
} from "@/api/handlers/case-law/ingestion/bulk-load/restore-chunk";
import {
  type BulkLoadRunOptions,
  type BulkLoadWriteDoor,
  chunkFailureOf,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import type { SafeId } from "@/api/lib/branded-types";
import { errorTag } from "@/api/lib/errors/error-tag";
import { errorSystemFields } from "@/api/lib/errors/utils";
import { pgCancellation } from "@/api/lib/pg-error";

/** A shard's saves read at once. */
const SAVE_READ_CONCURRENCY = 4;

/** Refused saved states, with none restored between them, that stop a part. */
const REFUSED_IN_A_ROW_LIMIT = 10;

const RETRY_DELAY_MS = 1000;
const RETRY_DELAY_CAP_MS = 30_000;

/** Why a restore stopped before the part was restored. */
type BulkRestoreStop =
  | { type: "refused"; refusal: BulkLoadRefusal; message: string }
  /**
   * The shard's saves name fewer decisions than its ledger says the load
   * replaced, so some were lost. Nothing of the shard is restored.
   */
  | {
      type: "saves-missing";
      shardId: string;
      replaced: number;
      saved: number;
    }
  | { type: "governor-stopped"; verdict: VerdictKind }
  | { type: "operator-cancelled"; shardId: string }
  | { type: "floor-overran"; shardId: string; size: number }
  | { type: "attempts-exhausted"; shardId: string; last: string };

type BulkRestoreSummary = {
  /** Decisions the part's saves name. */
  decisions: number;
  /** Decisions written back; in a dry run, those that would be. */
  restored: number;
  /** Decisions that held their saved state already. */
  alreadyPrior: number;
  left: Partial<Record<RestoreLeftKind, number>>;
};

type BulkRestoreOutcome =
  | { type: "surveyed" | "restored"; summary: BulkRestoreSummary }
  | { type: "stopped"; stop: BulkRestoreStop; summary: BulkRestoreSummary };

export type BulkRestoreOptions = Pick<
  BulkLoadRunOptions,
  | "extract"
  | "part"
  | "sourceId"
  | "adapterKey"
  | "jurisdiction"
  | "readFreeStorage"
  | "log"
> & {
  objects: Pick<BulkPartObjects, "list" | "read">;
  /** The prefix the replacing load saved under (`priorRows`). */
  priorRowsPrefix: string;
  /** The replacing load's transform run, which its saves are kept under. */
  runId: string;
  read: ScopedDb;
  write: BulkLoadWriteDoor;
  governor: BulkLoadGovernor;
  chunking: Pick<
    BulkLoadRunOptions["chunking"],
    "initial" | "floor" | "attempts"
  >;
  /** Compares every saved decision with what is stored; writes nothing. */
  dryRun: boolean;
  signal: AbortSignal;
};

type ShardSaves = { shardId: string; keys: { key: string; order: bigint }[] };

/**
 * Each decision's newest save of the shard, in decision order, and how many
 * decisions of it were erased since. An erasure reaches a decision's saves one
 * after the other, so one erased line speaks for all of them.
 */
const readShardSaves = async (
  { objects }: BulkRestoreOptions,
  { keys }: ShardSaves,
): Promise<{ saves: PriorDecision[]; erased: number }> => {
  const read = await mapWithConcurrency({
    items: keys.toSorted((left, right) => (left.order < right.order ? -1 : 1)),
    limit: SAVE_READ_CONCURRENCY,
    operation: async ({ key }) => {
      const object =
        (await objects.read(key)) ??
        panic(`Saved state ${key} went away after it was listed`);
      return await decodePriorSave(object.bytes);
    },
  });
  const newest = new Map<SafeId<"caseLawDecision">, PriorDecision>();
  for (const { decisions } of read) {
    for (const decision of decisions) {
      newest.set(decision.decisionId, decision);
    }
  }
  const erased = new Set(read.flatMap((save) => save.erased));
  for (const decisionId of erased) {
    newest.delete(decisionId);
  }
  return {
    saves: [...newest.values()].toSorted((left, right) =>
      left.decisionId < right.decisionId ? -1 : 1,
    ),
    erased: erased.size,
  };
};

type RunContext = BulkRestoreOptions & {
  chunks: ReturnType<typeof createChunkGovernor>;
  /** The largest chunk that did not overrun. */
  cap: { size: number };
  /** Saved states refused since a decision of the part was last restored. */
  refusedInARow: { count: number };
  summary: BulkRestoreSummary;
};

const countChunk = (
  { summary, log }: RunContext,
  shardId: string,
  chunk: {
    restored: number;
    alreadyPrior: number;
    left: readonly RestoreLeft[];
  },
): void => {
  summary.restored += chunk.restored;
  summary.alreadyPrior += chunk.alreadyPrior;
  for (const { decisionId, sourceDocumentId, kind } of chunk.left) {
    summary.left[kind] = (summary.left[kind] ?? 0) + 1;
    // No ledger keeps these: the log is where the operator finds them.
    log("case_law.bulk_restore.decision_left", {
      shardId,
      decisionId,
      sourceDocumentId,
      kind,
    });
  }
};

type RestoreAttempt =
  | {
      type: "committed";
      chunk: RestoredChunk;
      /** How long the chunk took, its reads included. */
      readMs: number;
      sleepMs: number;
    }
  | { type: "readmit"; sleepMs: number }
  | { type: "resize"; size: number }
  | { type: "overran" }
  /** The tables refuse the saved state of at least one of its decisions. */
  | { type: "state-refused"; error: BulkLoadRefusedError; sleepMs: number }
  | { type: "retry"; reason: string }
  | { type: "stopped"; stop: BulkRestoreStop };

/** Whether a refused chunk can come out otherwise when it is tried again. */
const refusedAttempt = (
  error: BulkLoadRefusedError,
  sleepMs: number,
): RestoreAttempt => {
  const { refusal, message, failures } = error;
  if (refusal.type === "prior-refused") {
    return { type: "state-refused", error, sleepMs };
  }
  if (refusal.type !== "stored-moved" && refusal.type !== "stored-unread") {
    return { type: "stopped", stop: { type: "refused", refusal, message } };
  }
  return failures?.some((cause) => chunkFailureOf(cause) === "overran") === true
    ? { type: "overran" }
    : { type: "retry", reason: refusal.type };
};

const failedAttempt = (
  { signal }: RunContext,
  shardId: string,
  cause: unknown,
): RestoreAttempt => {
  signal.throwIfAborted();
  if (pgCancellation(cause) === "user_request") {
    return { type: "stopped", stop: { type: "operator-cancelled", shardId } };
  }
  const failure = chunkFailureOf(cause);
  if (failure === null) {
    // A rerun finds what committed already holding its saved state.
    return panic("A bulk restore chunk failed", cause);
  }
  return failure === "overran"
    ? { type: "overran" }
    : { type: "retry", reason: failure };
};

const attemptChunk = async (
  context: RunContext,
  shardId: string,
  saves: readonly PriorDecision[],
): Promise<RestoreAttempt> => {
  const { clock } = context.governor;
  const settled: { committed?: RestoreAttempt } = {};
  const ran = await Result.tryPromise({
    try: async () =>
      await context.write(
        async (scopedDb, signal, lane): Promise<RestoreAttempt> => {
          const admission = await context.chunks.recheck();
          context.signal.throwIfAborted();
          if (admission.type === "stopped") {
            return {
              type: "stopped",
              stop: { type: "governor-stopped", verdict: admission.verdict },
            };
          }
          if (admission.type === "hold") {
            return {
              type: "readmit",
              sleepMs: Math.max(0, admission.until - clock()),
            };
          }
          if (saves.length > admission.size) {
            return { type: "resize", size: admission.size };
          }
          const readingAt = clock();
          const restored = await restoreBulkChunk({
            scopedDb,
            sourceId: context.sourceId,
            jurisdiction: context.jurisdiction,
            load: {
              runId: context.runId,
              extract: context.extract,
              part: context.part,
            },
            saves,
            grant: admission.grant,
            clock,
            signal: AbortSignal.any([signal, context.signal]),
          });
          if (restored.isErr()) {
            return refusedAttempt(restored.error, admission.sleepMs);
          }
          const committed = {
            type: "committed" as const,
            chunk: restored.value,
            readMs: measuredMs(clock, readingAt),
            sleepMs: admission.sleepMs,
          };
          settled.committed = committed;
          if (restored.value.restored.length > 0) {
            const fold = await Result.tryPromise({
              try: async () => await lane.foldPopulation(),
              catch: (cause: unknown) => cause,
            });
            if (fold.isErr()) {
              // The chunk stands; the scheduler drains what the fold left.
              context.log("case_law.bulk_restore.population_fold_failed", {
                shardId,
                errorClass: errorTag(fold.error),
              });
            }
          }
          return committed;
        },
      ),
    catch: (cause: unknown) => cause,
  });
  if (ran.isErr()) {
    // The lane's deadline after a commit cannot undo it.
    return settled.committed ?? failedAttempt(context, shardId, ran.error);
  }
  switch (ran.value.type) {
    case "busy":
      return { type: "retry", reason: "lane-busy" };
    case "overran":
      return settled.committed ?? ran.value;
    case "ran":
      return ran.value.value;
    default:
      ran.value satisfies never;
      return panic("Unhandled restore write outcome");
  }
};

/**
 * Leave the one decision whose saved state was refused, with its reason in
 * the log. Stops the part when so many came in a row that the fault is the
 * restore's, not theirs.
 */
const leaveRefused = (
  context: RunContext,
  shardId: string,
  saves: readonly PriorDecision[],
  { message, refusal, failures = [] }: BulkLoadRefusedError,
): BulkRestoreStop | null => {
  countChunk(context, shardId, {
    restored: 0,
    alreadyPrior: 0,
    left: saves.map(({ decisionId, sourceDocumentId }) => ({
      decisionId,
      sourceDocumentId,
      kind: "state-refused",
    })),
  });
  context.log("case_law.bulk_restore.state_refused", {
    shardId,
    message,
    causes: failures.map((cause) => errorSystemFields(cause)),
  });
  context.refusedInARow.count += 1;
  return context.refusedInARow.count < REFUSED_IN_A_ROW_LIMIT
    ? null
    : {
        type: "refused",
        refusal,
        message: `${REFUSED_IN_A_ROW_LIMIT} saved states in a row were refused: ${message}`,
      };
};

/**
 * Restore a shard's decisions a chunk at a time: tried again when a retry can
 * change the outcome, halved when it overran, stopped with its reason
 * otherwise. A chunk whose saved states the tables refuse is bisected, so
 * the one decision at fault is left and every other one returns.
 */
const restoreShard = async (
  context: RunContext,
  shardId: string,
  saves: readonly PriorDecision[],
): Promise<BulkRestoreStop | null> => {
  const { chunking, governor, chunks, cap, signal } = context;
  let from = 0;
  let attempt = 0;
  let granted = chunking.initial;
  /** Before this decision lies one whose state was refused, or null. */
  let refusedBefore: number | null = null;
  while (from < saves.length) {
    signal.throwIfAborted();
    const admission = await chunks.admit();
    if (admission.type === "stopped") {
      return { type: "governor-stopped", verdict: admission.verdict };
    }
    const size = Math.min(
      admission.size,
      cap.size,
      granted,
      saves.length - from,
      refusedBefore === null
        ? saves.length
        : Math.ceil((refusedBefore - from) / 2),
    );
    const chunkSaves = saves.slice(from, from + size);
    const tried = await attemptChunk(context, shardId, chunkSaves);
    if (tried.type === "committed") {
      const { chunk } = tried;
      if (chunk.gateHoldMs === null) {
        chunks.surveyed(tried.readMs);
      } else {
        chunks.committed(chunk.gateHoldMs);
      }
      if (chunk.restored.length > 0) {
        context.refusedInARow.count = 0;
      }
      countChunk(context, shardId, {
        restored: chunk.restored.length,
        alreadyPrior: chunk.alreadyPrior.length,
        left: chunk.left,
      });
      context.log("case_law.bulk_restore.chunk_committed", {
        shardId,
        from,
        decisions: size,
        restored: chunk.restored.length,
        alreadyPrior: chunk.alreadyPrior.length,
        left: chunk.left.length,
        gateHoldMs: chunk.gateHoldMs,
      });
      from += size;
      attempt = 0;
      granted = chunking.initial;
      if (refusedBefore !== null && from >= refusedBefore) {
        refusedBefore = null;
      }
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, signal);
      continue;
    }
    chunks.refused();
    if (tried.type === "stopped") {
      return tried.stop;
    }
    if (tried.type === "readmit") {
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, signal);
      continue;
    }
    if (tried.type === "resize") {
      granted = tried.size;
      continue;
    }
    if (tried.type === "state-refused") {
      attempt = 0;
      refusedBefore = from + size;
      if (size === 1) {
        const stop = leaveRefused(context, shardId, chunkSaves, tried.error);
        if (stop !== null) {
          return stop;
        }
        from += 1;
        refusedBefore = null;
      }
      await sleepUnlessStopped(governor.sleep, tried.sleepMs, signal);
      continue;
    }
    // A bisected chunk is small for its refusal, not to fit its time: at the
    // floor it is tried again as it is.
    if (
      tried.type === "overran" &&
      (refusedBefore === null || size > chunking.floor)
    ) {
      if (size <= chunking.floor) {
        return { type: "floor-overran", shardId, size };
      }
      cap.size = Math.max(chunking.floor, Math.floor(size / 2));
      context.log("case_law.bulk_restore.chunk_halved", {
        shardId,
        from,
        size,
        nextSize: cap.size,
      });
      continue;
    }
    attempt += 1;
    const reason = tried.type === "overran" ? tried.type : tried.reason;
    context.log("case_law.bulk_restore.chunk_retried", {
      shardId,
      from,
      size,
      attempt,
      reason,
    });
    if (attempt >= chunking.attempts) {
      return { type: "attempts-exhausted", shardId, last: reason };
    }
    await sleepUnlessStopped(
      governor.sleep,
      Math.min(RETRY_DELAY_CAP_MS, RETRY_DELAY_MS * 2 ** (attempt - 1)),
      signal,
    );
  }
  return null;
};

/** Compare a shard's saves with what is stored, each chunk admitted first. */
const surveyShard = async (
  context: RunContext,
  shardId: string,
  saves: readonly PriorDecision[],
): Promise<BulkRestoreStop | null> => {
  const { read, sourceId, chunks, governor, signal } = context;
  let from = 0;
  while (from < saves.length) {
    const admission = await chunks.admit();
    if (admission.type === "stopped") {
      return { type: "governor-stopped", verdict: admission.verdict };
    }
    const chunk = saves.slice(from, from + admission.size);
    const readingAt = governor.clock();
    // db-await-in-loop: one chunk per grant, as the governor admits them
    const { restorable, alreadyPrior, left } = await surveyRestoreChunk({
      scopedDb: read,
      sourceId,
      saves: chunk,
      grant: admission.grant,
      signal,
    });
    countChunk(context, shardId, { restored: restorable, alreadyPrior, left });
    chunks.surveyed(measuredMs(governor.clock, readingAt));
    from += chunk.length;
    await sleepUnlessStopped(governor.sleep, admission.sleepMs, signal);
  }
  return null;
};

/** The part's saves, by the shard whose decisions they hold. */
const listShardSaves = async ({
  objects,
  priorRowsPrefix,
  runId,
  part,
}: BulkRestoreOptions): Promise<Result<ShardSaves[], BulkLoadRefusedError>> => {
  const prefix = priorPartPrefix({ priorRowsPrefix, runId, part });
  const listed = await objects.list(prefix);
  if (listed.isErr()) {
    return Result.err(listed.error);
  }
  const saves = listed.value.map(
    (key) =>
      parsePriorSaveKey(prefix, key) ?? panic(`${key} is no saved state's key`),
  );
  return Result.ok(
    [...Map.groupBy(saves, ({ shardId }) => shardId)]
      .map(([shardId, keys]) => ({ shardId, keys }))
      .toSorted((left, right) => (left.shardId < right.shardId ? -1 : 1)),
  );
};

/**
 * Undo one part's replacement: write back, from the states its load saved,
 * every decision that still holds what the load made of it.
 *
 * A decision someone wrote since, or that was taken down, is left alone and
 * named in the log. Two runs over the same decisions are undone newest
 * first. Nothing records the progress: a restored decision holds its saved
 * state, so running it again goes on where it stopped. The replacing run is
 * spent with the first decision written back: its ledger says it was restored
 * (`markBulkPartRestoredTx`), so it loads nothing more and its twins are not
 * linked.
 */
export const restoreBulkLoadPart = async (
  options: BulkRestoreOptions,
): Promise<BulkRestoreOutcome> => {
  const { chunking, governor, signal, log } = options;
  const context: RunContext = {
    ...options,
    chunks: createChunkGovernor({
      governor,
      initialSize: chunking.initial,
      minSize: chunking.floor,
      signal,
      onHold: (hold) => {
        log("case_law.bulk_restore.held", { ...hold });
      },
    }),
    cap: { size: chunking.initial },
    refusedInARow: { count: 0 },
    summary: { decisions: 0, restored: 0, alreadyPrior: 0, left: {} },
  };
  const { summary } = context;
  const stopped = (stop: BulkRestoreStop): BulkRestoreOutcome => ({
    type: "stopped",
    stop,
    summary,
  });
  const refused = ({
    refusal,
    message,
  }: BulkLoadRefusedError): BulkRestoreOutcome =>
    stopped({ type: "refused", refusal, message });
  const listed = await listShardSaves(options);
  if (listed.isErr()) {
    return refused(listed.error);
  }
  const progress = await options.read(
    async (tx) =>
      await readBulkLoadPartProgress(tx, {
        sourceId: options.sourceId,
        runId: options.runId,
        extract: options.extract,
        part: options.part,
      }),
  );
  const savesOf = new Map(listed.value.map((shard) => [shard.shardId, shard]));
  const replacedOf = new Map(
    progress.map(({ shardId, replaced }) => [shardId, replaced]),
  );
  const replacedDecisions = progress.reduce(
    (sum, { replaced }) => sum + replaced,
    0,
  );
  // A mistyped run or part, or one that only inserted, must not read as done.
  if (replacedDecisions === 0 && listed.value.length === 0) {
    return stopped({
      type: "refused",
      refusal: { type: "ledger-mismatch" },
      message: `Run ${options.runId} replaced nothing of ${options.extract}/${options.part}`,
    });
  }
  const admitted = await admitBulkLoad({
    transact: options.read,
    sourceId: options.sourceId,
    adapterKey: options.adapterKey,
    jurisdiction: options.jurisdiction,
    decisions: replacedDecisions,
    readFreeStorage: options.readFreeStorage,
  });
  if (admitted.isErr()) {
    return refused(admitted.error);
  }
  // A shard the ledger does not know was saved by a run of another extract or
  // source: its saves are not this part's to restore.
  const unknown = listed.value.find(({ shardId }) => !replacedOf.has(shardId));
  if (unknown !== undefined) {
    return stopped({
      type: "refused",
      refusal: { type: "ledger-mismatch" },
      message: `Shard ${unknown.shardId} has saved states but no load of ${options.extract}/${options.part} in run ${options.runId}`,
    });
  }
  const startedAt = governor.clock();
  for (const [shardId, replaced] of replacedOf) {
    signal.throwIfAborted();
    const shard = savesOf.get(shardId);
    const { saves, erased } =
      shard === undefined
        ? { saves: [], erased: 0 }
        : await readShardSaves(options, shard);
    const saved = saves.length + erased;
    if (saved < replaced) {
      return stopped({ type: "saves-missing", shardId, replaced, saved });
    }
    summary.decisions += saved;
    if (erased > 0) {
      summary.left.redacted = (summary.left.redacted ?? 0) + erased;
      log("case_law.bulk_restore.states_erased", { shardId, erased });
    }
    const stop = await (options.dryRun ? surveyShard : restoreShard)(
      context,
      shardId,
      saves,
    );
    if (stop !== null) {
      return stopped(stop);
    }
    if (options.dryRun) {
      log("case_law.bulk_restore.survey_progress", {
        shardId,
        decisions: summary.decisions,
        partDecisions: replacedDecisions,
        elapsedMs: Math.max(0, governor.clock() - startedAt),
      });
    }
  }
  return { type: options.dryRun ? "surveyed" : "restored", summary };
};
