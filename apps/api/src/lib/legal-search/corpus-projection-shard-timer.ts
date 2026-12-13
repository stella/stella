/**
 * Where one offline shard's wall time went, from the moment the run began to
 * wait for its slot until its revisions were recorded and due proofs settled.
 */
export const CORPUS_PROJECTION_SHARD_PHASES = [
  /** Every slot was still delivering an earlier shard. */
  "slotWait",
  /** The load governor held a database unit back before it ran. */
  "admission",
  /**
   * Proofs due, the expired-lease sweep and the checks before a shard, with
   * their own waits for the load governor.
   */
  "settle",
  /** Reserving pages, their material reads, and what was not built. */
  "reserve",
  /** Waiting for stored payloads: object reads and their decoding. */
  "read",
  /** Building documents and serializing them, on this process's thread. */
  "build",
  /** Writing and closing the shard file. */
  "write",
  /** The start transactions and the checks before the hand-off. */
  "start",
  /** The caller's indexer. */
  "deliver",
  /** Judging the delivery and recording every started revision. */
  "record",
  /** What no other phase covers. */
  "other",
] as const;

export type CorpusProjectionShardPhase =
  (typeof CORPUS_PROJECTION_SHARD_PHASES)[number];

type CorpusProjectionShardPhaseTimes = Record<
  CorpusProjectionShardPhase,
  number
>;

export type CorpusProjectionShardTimes = {
  wallMs: number;
  /** A partition of `wallMs`: it sums to it within a millisecond a phase. */
  phaseMs: CorpusProjectionShardPhaseTimes;
};

const noTimes = (): CorpusProjectionShardPhaseTimes => ({
  slotWait: 0,
  admission: 0,
  settle: 0,
  reserve: 0,
  read: 0,
  build: 0,
  write: 0,
  start: 0,
  deliver: 0,
  record: 0,
  other: 0,
});

/**
 * One shard's clock. A shard is always in exactly one phase, so the phases
 * add up to its wall time whatever the code between them does. A phase inside
 * another (an admitted unit's work) suspends the outer one.
 */
export class CorpusProjectionShardTimer {
  readonly #nowMs: () => number;
  readonly #startedAtMs: number;
  readonly #times = noTimes();
  #phase: CorpusProjectionShardPhase = "other";
  #enteredAtMs: number;

  constructor(nowMs: () => number) {
    this.#nowMs = nowMs;
    this.#startedAtMs = nowMs();
    this.#enteredAtMs = this.#startedAtMs;
  }

  #enter(phase: CorpusProjectionShardPhase): CorpusProjectionShardPhase {
    const left = this.#phase;
    const nowMs = this.#nowMs();
    this.#times[left] += nowMs - this.#enteredAtMs;
    this.#phase = phase;
    this.#enteredAtMs = nowMs;
    return left;
  }

  async during<Value>(
    phase: CorpusProjectionShardPhase,
    work: () => Promise<Value>,
  ): Promise<Value> {
    const outer = this.#enter(phase);
    try {
      return await work();
    } finally {
      this.#enter(outer);
    }
  }

  /**
   * Count `elapsedMs` of the phase under way to `phase` instead: synchronous
   * work measured where it ran, between the awaits of concurrent reads. It
   * has to be measured on this timer's clock, or the phase it is taken from
   * can fall below zero.
   */
  move(phase: CorpusProjectionShardPhase, elapsedMs: number): void {
    this.#times[this.#phase] -= elapsedMs;
    this.#times[phase] += elapsedMs;
  }

  times(): CorpusProjectionShardTimes {
    this.#enter(this.#phase);
    const phaseMs = noTimes();
    for (const phase of CORPUS_PROJECTION_SHARD_PHASES) {
      phaseMs[phase] = Math.round(this.#times[phase]);
    }
    return {
      wallMs: Math.round(this.#enteredAtMs - this.#startedAtMs),
      phaseMs,
    };
  }
}
