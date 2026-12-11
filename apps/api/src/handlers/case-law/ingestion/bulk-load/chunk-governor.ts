import { panic } from "better-result";

import {
  type BatchState,
  type HealthConfig,
  initialBatchState,
  isHeldTooLong,
  nextBatch,
  type Verdict,
  type VerdictKind,
} from "@stll/db-load-gate/health";

/** What the shared load governor needs from the process running a load. */
export type BulkLoadGovernor = {
  /** The database's load verdict, read fresh before every chunk. */
  readVerdict: () => Promise<Verdict>;
  config: HealthConfig;
  clock: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};

/**
 * The governor's sleep, ended by a stopped run whatever sleep the process
 * gave: a hold or a backoff never outlasts the stop. Rejects with the
 * signal's reason.
 */
export const sleepUnlessStopped = async (
  sleep: BulkLoadGovernor["sleep"],
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> => {
  if (signal === undefined) {
    await sleep(milliseconds);
    return;
  }
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<undefined>();
  const onAbort = () => {
    stopped.resolve(undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([sleep(milliseconds), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  signal.throwIfAborted();
};

/** The governor's answer before a chunk. */
type ChunkAdmission =
  | {
      type: "run";
      /** Decisions the chunk may take, at most. */
      size: number;
      /** How long to wait after the chunk before asking again. */
      sleepMs: number;
    }
  | {
      type: "stopped";
      /** The verdict that held the load past the governor's longest hold. */
      verdict: VerdictKind;
      heldSince: number;
    };

/** One hold the governor placed on the load, and the verdict that placed it. */
export type ChunkGovernorHold = {
  /** Holds in a row: 1 is the first, each later one a longer backoff. */
  holdCount: number;
  /** How long the load has been held, counted from its first hold. */
  heldMs: number;
  /** How long this hold lasts before the governor asks again. */
  holdMs: number;
  holdCause: BatchState["holdCause"];
  verdict: VerdictKind;
  signals: Verdict["signals"];
};

/**
 * The shared load governor, admitting one chunk at a time. Every chunk is
 * admitted by a fresh verdict: a stopped or unreadable database holds the
 * load with a growing backoff, and a hold past the governor's longest stops
 * it; a degraded one halves the chunk and doubles the gap after it. The
 * chunk size follows the time the previous chunk held the exclusive graph
 * gate against the governor's target duration, so the load grows only while
 * online writers wait that little for the graph. Its state lives with the
 * process: a new process starts from the initial size and the next verdict.
 */
export const createChunkGovernor = ({
  governor,
  initialSize,
  minSize,
  signal,
  onHold,
}: {
  governor: BulkLoadGovernor;
  /**
   * Told of every hold: the first, and each backoff step after it. A hold
   * writes nothing, so without this a held load reads as a hung one.
   */
  onHold: (hold: ChunkGovernorHold) => void;
  /** A stopped run ends a hold rather than waiting it out. */
  signal?: AbortSignal;
  /** The first chunk's size, and the largest any chunk takes. */
  initialSize: number;
  /** The smallest chunk the governor shrinks to. */
  minSize: number;
}) => {
  if (
    !Number.isSafeInteger(minSize) ||
    !Number.isSafeInteger(initialSize) ||
    minSize < 1 ||
    initialSize < minSize
  ) {
    return panic(
      `A chunk governor sizes from ${minSize} to ${initialSize} decisions, which is no range`,
    );
  }
  const { clock, sleep } = governor;
  const config: HealthConfig = {
    ...governor.config,
    minSize,
    maxSize: initialSize,
  };
  let state: BatchState = { ...initialBatchState(config), size: initialSize };
  let lastDurationMs: number | null = null;
  /** The state a run admission earned; it lasts once its chunk commits. */
  let admitted: BatchState | null = null;
  const recheck = async () => {
    const verdict = await governor.readVerdict();
    const decision = nextBatch({
      state,
      verdict,
      lastDurationMs,
      config,
      clock,
    });
    if (decision.action === "run") {
      admitted = decision.state;
      return {
        type: "run" as const,
        size: decision.size,
        sleepMs: decision.sleepMs,
      };
    }
    admitted = null;
    state = decision.state;
    const now = clock();
    const heldSince = state.heldSince ?? now;
    if (isHeldTooLong(state, now, config)) {
      return { type: "stopped" as const, verdict: verdict.kind, heldSince };
    }
    onHold({
      holdCount: state.holdCount,
      heldMs: Math.max(0, now - heldSince),
      holdMs: Math.max(0, decision.holdUntil - now),
      holdCause: state.holdCause,
      verdict: verdict.kind,
      signals: verdict.signals,
    });
    return { type: "hold" as const, until: decision.holdUntil };
  };
  return {
    recheck,
    admit: async (): Promise<ChunkAdmission> => {
      for (;;) {
        const admission = await recheck();
        if (admission.type !== "hold") {
          return admission;
        }
        await sleepUnlessStopped(
          sleep,
          Math.max(0, admission.until - clock()),
          signal,
        );
      }
    },
    /** A chunk committed after holding the graph this long. */
    committed: (gateHoldMs: number) => {
      state = admitted ?? panic("A chunk committed without an admission");
      admitted = null;
      lastDurationMs = gateHoldMs;
    },
    /** A chunk was refused: the state it was admitted from stays. */
    refused: () => {
      admitted = null;
    },
  };
};

export type ChunkGovernor = ReturnType<typeof createChunkGovernor>;
