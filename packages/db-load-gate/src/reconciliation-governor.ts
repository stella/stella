/**
 * The shared load governor for reconciliation's database work: one verdict
 * before a walk reads anything, one before every owed-item batch, a gap
 * between batches that follows the database's health, and a hold that lasts
 * a growing, bounded time and is answered from memory until it ends.
 */
import { panic } from "better-result";

import { initialBatchState, nextBatch } from "./health";
import type { HealthConfig, Verdict } from "./health";

/** The governor's word on the next owed batch, retry or recheck. */
export type AdmitOwedBatch = (input: {
  /** How long the previous batch of this turn took; null before the first. */
  lastBatchMs: number | null;
}) => Promise<{ type: "run"; gapMs: number } | { type: "hold" }>;

/**
 * The governor's word on a turn: every unit asks before it reads a page,
 * locks a row or asks the publisher, whether it reads a listing or not. A
 * hold lasts a growing, bounded time, during which a turn ends before it
 * plans, without asking the database again.
 */
export type ListingAdmission = {
  /** Whether a hold is in force at `nowMs`; answered from memory. */
  holding: (nowMs: number) => boolean;
  /**
   * When the one continuous hold in force at `nowMs` began, or null when
   * none is: a hold that lapsed is none, and the next starts afresh. A walk
   * alive then and not resumed since is the hold's to keep, and its row
   * records that time.
   */
  holdStartedAt: (nowMs: number) => number | null;
  /** One verdict before a unit; a verdict that holds starts a hold. */
  admit: () => Promise<"run" | "hold">;
  /**
   * The governor's verdict, read now unless a hold is answered from memory:
   * asked before every expiry sweep, so a restarted process learns of a hold
   * in force before anything expires.
   */
  expiryHolds: () => Promise<{ holdStartedAt: Date | null }>;
};

export type ReconciliationLoadGovernor = {
  admitOwedBatch: AdmitOwedBatch;
  listingAdmission: ListingAdmission;
};

/**
 * The governor's listing hold: none, or one continuous hold from `since`
 * until `until`. A hold past its end is none (`holdAt`), so its start can
 * never belong to a later hold.
 */
type ListingHold =
  { type: "idle" } | { type: "holding"; since: number; until: number };

/**
 * Admit reconciliation's database work by the governor's verdict. The batch
 * size is the engine's own byte and row bound; the governor decides only
 * whether work runs and how long to wait. While a hold lasts (its end grows
 * with each hold in a row, up to the configured cap) every question is
 * answered from memory, so a held source costs the database nothing. Its
 * state lives with the process, like every other governed loop.
 *
 * It also says when the hold in force began (`holdStartedAt`): a walk alive
 * then does not expire while the hold keeps it. The caller supplies the
 * verdict reader, the configuration and the clock.
 */
export const createReconciliationLoadGovernor = ({
  readVerdict,
  config,
  clock,
}: {
  readVerdict: () => Promise<Verdict>;
  config: HealthConfig;
  clock: () => number;
}): ReconciliationLoadGovernor => {
  let state = initialBatchState(config);
  let hold: ListingHold = { type: "idle" };
  const holdAt = (nowMs: number): ListingHold =>
    hold.type === "holding" && nowMs < hold.until ? hold : { type: "idle" };
  const holding = (nowMs: number) => holdAt(nowMs).type === "holding";
  const holdStartedAt = (nowMs: number) => {
    const current = holdAt(nowMs);
    return current.type === "holding" ? current.since : null;
  };
  // Asked only while no hold is in force (`holding`), so a hold it starts
  // is a new one: one that lapsed without a run verdict never lends its
  // start to the next. A turn cut short can still await its verdict while
  // the next turn asks, so nothing is read from memory before the verdict
  // is here: a hold the other question started meanwhile stands, and a
  // question answered later never ends or extends it.
  const decide = async (lastDurationMs: number | null) => {
    const verdict = await readVerdict();
    const now = clock();
    if (holding(now)) {
      return undefined;
    }
    const decision = nextBatch({
      state,
      verdict,
      lastDurationMs,
      config,
      clock,
    });
    state = decision.state;
    if (decision.action === "run") {
      hold = { type: "idle" };
      return decision;
    }
    hold = {
      type: "holding",
      since: now,
      until:
        decision.state.holdUntil ?? panic("A held batch always has a hold end"),
    };
    return undefined;
  };
  const admitted = async (lastDurationMs: number | null) =>
    holding(clock()) ? undefined : await decide(lastDurationMs);
  return {
    admitOwedBatch: async ({ lastBatchMs }) => {
      const decision = await admitted(lastBatchMs);
      return decision === undefined
        ? { type: "hold" }
        : { type: "run", gapMs: decision.sleepMs };
    },
    listingAdmission: {
      holding,
      holdStartedAt,
      admit: async () =>
        (await admitted(null)) === undefined ? "hold" : "run",
      expiryHolds: async () => {
        if (!holding(clock())) {
          await decide(null);
        }
        const startedAt = holdStartedAt(clock());
        return {
          holdStartedAt: startedAt === null ? null : new Date(startedAt),
        };
      },
    },
  };
};
