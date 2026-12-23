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

import {
  type BulkLoadRefusal,
  rerunMayPass,
} from "@/api/handlers/case-law/ingestion/bulk-load/refusal";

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

/**
 * The governor's leave to read or write one chunk. Every function that reads
 * a chunk's stored decisions takes one, and only the governor makes them (the
 * class itself stays in this module), so a dry run cannot read unasked. It
 * lasts for its chunk: once that ended, or the governor was asked again, it
 * covers nothing.
 */
class ChunkGrant {
  readonly #size: number;
  readonly #isCurrent: (grant: ChunkGrant) => boolean;
  constructor(size: number, isCurrent: (grant: ChunkGrant) => boolean) {
    this.#size = size;
    this.#isCurrent = isCurrent;
  }
  /** Panics on a chunk larger than the governor admitted, or on a later one. */
  assertCovers(decisions: number): void {
    if (!this.#isCurrent(this)) {
      panic("A chunk was read under an earlier one's leave");
    }
    if (decisions > this.#size) {
      panic(
        `A chunk of ${decisions} was read under leave for ${this.#size}: ask the governor again`,
      );
    }
  }
}
export type { ChunkGrant };

/**
 * How long reading one chunk should take, at most, for the next to grow. A
 * read holds no graph gate, so the gate's target does not apply to it. A
 * survey of 500 decisions takes 0.3 to 0.4 s next to its database and object
 * store; the target leaves 25 times that for their distance and for long
 * documents, and stays far below the chunk's statement timeout.
 */
const TARGET_CHUNK_READ_MS = 10_000;

/** Time since `since`, at least 1 ms: the governor takes 0 for "unmeasured". */
export const measuredMs = (clock: () => number, since: number): number =>
  Math.max(1, clock() - since);

/** The governor's answer before a chunk. */
type ChunkAdmission =
  | {
      type: "run";
      grant: ChunkGrant;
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
 * online writers wait that little for the graph; a chunk only read is sized
 * by its read time against a target of its own. Its state lives with the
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
  /** The leave of the chunk under way; the next answer or its end voids it. */
  let current: ChunkGrant | null = null;
  const isCurrent = (grant: ChunkGrant) => grant === current;
  const finished = (durationMs: number) => {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return panic(`A chunk took ${durationMs} ms, which measures nothing`);
    }
    state = admitted ?? panic("A chunk finished without an admission");
    admitted = null;
    current = null;
    lastDurationMs = durationMs;
    return undefined;
  };
  const recheck = async () => {
    current = null;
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
      const grant = new ChunkGrant(decision.size, isCurrent);
      current = grant;
      return {
        type: "run" as const,
        grant,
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
        signal?.throwIfAborted();
        const admission = await recheck();
        signal?.throwIfAborted();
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
      finished(gateHoldMs);
    },
    /**
     * A chunk was read and wrote nothing. Its time is weighed against the
     * read target, in the gate target's scale, so one run may do both.
     */
    surveyed: (readMs: number) => {
      finished((readMs * config.targetDurationMs) / TARGET_CHUNK_READ_MS);
    },
    /** A chunk was refused: the state it was admitted from stays. */
    refused: () => {
      admitted = null;
      current = null;
    },
  };
};

export type ChunkGovernor = ReturnType<typeof createChunkGovernor>;

/** The exit code of a run a rerun resumes: the governor, or a stop, ended it. */
const RETRYABLE_EXIT_CODE = 2;

/** The exit code of a run whose same call is refused again. */
const REFUSED_EXIT_CODE = 1;

type GovernedRunOutcome = {
  type: string;
  /** Why a stopped run ended, with the refusal when one ended it. */
  stop?: string | { type: string; refusal?: BulkLoadRefusal };
};

/** How a load, a restore or a twin run tells its launcher what became of it. */
export const governedRunExitCode = ({
  type,
  stop,
}: GovernedRunOutcome): number => {
  switch (type) {
    case "stopped":
      return typeof stop === "object" &&
        stop.refusal !== undefined &&
        !rerunMayPass(stop.refusal)
        ? REFUSED_EXIT_CODE
        : RETRYABLE_EXIT_CODE;
    case "refused":
      return REFUSED_EXIT_CODE;
    default:
      return 0;
  }
};
