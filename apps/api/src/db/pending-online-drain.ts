import { panic } from "better-result";

import { minOf } from "@stll/collections";

import type { PendingOnlineUnitOwnerStopped } from "./admission-signal-owners";
import { ONLINE_DEFERRED_ATTEMPT } from "./online-migration-connection";
import type { OnlineMigrationOutcome } from "./online-migration-connection";
import {
  ONLINE_MIGRATIONS_LOCK_RETRY_MS,
  pendingOnlineUnitKey,
} from "./online-migrations";
import type {
  PendingOnlineUnitBlocked,
  PendingOnlineUnitHeld,
  PendingOnlineUnitOutcome,
  PendingOnlineUnitUnread,
  PendingOnlineUnitWaiting,
} from "./online-migrations";
import type { PendingOnlineStops } from "./pending-online-stops";

/** How long to wait while a migrate run holds the online lock. */
export const PENDING_ONLINE_RETRY_MS = 1000;

/**
 * The pause after every unit: twice the interval a waiting migrate run polls
 * the online lock at, so its next try lands while the drain holds nothing.
 */
export const PENDING_ONLINE_YIELD_MS = 2 * ONLINE_MIGRATIONS_LOCK_RETRY_MS;

/**
 * How long a repair held at a durable checkpoint is set aside before it is
 * tried again; the units after it keep building meanwhile.
 */
export const PENDING_ONLINE_HELD_RETRY_MS = 60_000;

/**
 * The pause after each stop of a unit that had started: every start repeats
 * the work the stop threw away. The start after the last pause is the last.
 */
export const PENDING_ONLINE_STOPPED_RETRY_MS: readonly number[] = [
  30_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
];

/** A unit whose every allowed start was stopped. */
type PendingOnlineUnitStartsSpent = {
  type: "starts_spent";
  /** Starts stopped since the unit last completed, earlier runs included. */
  starts: number;
  /** The step the last start was stopped at. */
  stoppedAt: string;
  reason: string;
};

/**
 * A unit the drain set aside for the rest of the run: blocked until an
 * operator corrects its rows, pending with a completion it could not read,
 * held by a signal whose owning worker is not running, stopped at every
 * start it is allowed, or an index waiting for a repair set aside for one of
 * these.
 */
export type PendingOnlineBlockedUnit = {
  step: Extract<PendingOnlineUnitOutcome, { type: "ran" }>["step"];
  outcome:
    | PendingOnlineUnitBlocked
    | PendingOnlineUnitUnread
    | PendingOnlineUnitOwnerStopped
    | PendingOnlineUnitStartsSpent
    | PendingOnlineUnitWaiting;
};

type SetAsideUnit = Pick<
  Extract<PendingOnlineUnitOutcome, { type: "ran" }>,
  "step" | "heldBack"
>;

type PendingOnlineDrainOptions = {
  /** One runner call, passing over the units in `skip`. */
  runUnit: (skip: ReadonlySet<string>) => Promise<PendingOnlineUnitOutcome>;
  sleep: (milliseconds: number) => Promise<void>;
  /** Milliseconds on a clock that `sleep` advances. */
  now: () => number;
  /** The stop counts, which outlast the run. */
  stops: PendingOnlineStops;
  emit: (outcome: PendingOnlineUnitOutcome) => void;
  /**
   * Whether a held unit waits on a signal whose owner is not running, read
   * once per hold; such a unit is set aside like a blocked one.
   */
  ownerStopped: (
    held: PendingOnlineUnitHeld,
  ) => Promise<PendingOnlineUnitOwnerStopped | undefined>;
};

/**
 * Walks pending online units until none is left, and resolves with the
 * number of unit walks and the units left blocked. It pauses after every
 * unit so a deploy's migrate run is never kept off the online lock, waits out
 * a migrate run that holds it, and sets a held repair aside so the units
 * after it still build. Once only held repairs are left it waits and tries
 * them again.
 *
 * A deferred unit is set aside for its pause, so the units after it build
 * meanwhile. One that never started waits the gate's delay, without limit. One
 * that started and was stopped waits longer after each stop, and after its
 * last allowed start is set aside for the run. Its count outlasts the run
 * and is cleared when the unit completes, so the next drain starts it once
 * and sets it aside again if that start is stopped too.
 *
 * A blocked repair is set aside the same way, so the units after it build,
 * but for the rest of the run: nothing it waits on changes without an
 * operator, so trying it again would only repeat its scan. So is a held
 * repair whose holding signal only a stopped worker lowers: waiting on it
 * would only repeat the hold until an outer deadline ends the run without
 * its cause. The next drain tries each of them once more. A repair whose completion could not be read is set
 * aside the same way and named with the blocked ones, so one failing read
 * never hides the units after it. An index that waits for a repair is set
 * aside with it, and only that index. A repair a call read complete is passed
 * over for the rest of the run too, so a slow completion read is not
 * repeated per unit.
 */
export const drainPendingOnlineUnits = async ({
  runUnit,
  sleep,
  now,
  stops,
  emit,
  ownerStopped,
}: PendingOnlineDrainOptions): Promise<{
  units: number;
  blocked: readonly PendingOnlineBlockedUnit[];
}> => {
  let units = 0;
  let held = new Set<string>();
  /** When the held units are tried again, set once nothing else can build. */
  let heldUntil: number | undefined;
  /** Deferred units, by when each may be tried again. */
  const paused = new Map<string, number>();
  const blocked = new Map<string, PendingOnlineBlockedUnit>();
  // A repair read complete stays passed over, so its rows are read once.
  const proven = new Set<string>();
  const hold = ({ step, heldBack }: SetAsideUnit) => {
    held.add(pendingOnlineUnitKey(step));
    if (heldBack !== undefined) {
      held.add(pendingOnlineUnitKey(heldBack));
    }
  };
  const block = (
    { step, heldBack }: SetAsideUnit,
    outcome: PendingOnlineBlockedUnit["outcome"],
  ) => {
    blocked.set(pendingOnlineUnitKey(step), { step, outcome });
    if (heldBack !== undefined) {
      blockIndex(heldBack, step.name);
    }
  };
  const blockIndex = (step: SetAsideUnit["step"], repair: string) => {
    blocked.set(pendingOnlineUnitKey(step), {
      step,
      outcome: {
        type: "waits_for_repair",
        repair,
        reason: `not built: it needs the repair ${repair} first; resolve what that repair reports, then run the drain again`,
      },
    });
  };
  const pause = ({ step, heldBack }: SetAsideUnit, milliseconds: number) => {
    const until = now() + milliseconds;
    paused.set(pendingOnlineUnitKey(step), until);
    if (heldBack !== undefined) {
      paused.set(pendingOnlineUnitKey(heldBack), until);
    }
  };
  const defer = async (
    unit: SetAsideUnit,
    deferral: Extract<OnlineMigrationOutcome, { type: "deferred" }>,
  ) => {
    switch (deferral.attempt) {
      case ONLINE_DEFERRED_ATTEMPT.notStarted:
        pause(unit, deferral.retryAfterMs);
        return;
      case ONLINE_DEFERRED_ATTEMPT.stopped: {
        const starts = await stops.record(unit.step);
        const pauseMs = PENDING_ONLINE_STOPPED_RETRY_MS.at(starts - 1);
        if (pauseMs === undefined) {
          block(unit, {
            type: "starts_spent",
            starts,
            stoppedAt: deferral.step,
            reason: `started and stopped ${starts} times, last at ${deferral.step}; the next drain starts it once more`,
          });
          return;
        }
        pause(unit, pauseMs);
        return;
      }
      default:
        deferral.attempt satisfies never;
        panic("Unknown deferred attempt");
    }
  };
  /** Waits for the first unit that may be tried again. */
  const waitForSetAside = async () => {
    if (held.size > 0) {
      heldUntil ??= now() + PENDING_ONLINE_HELD_RETRY_MS;
    }
    const next = minOf(
      heldUntil === undefined
        ? paused.values()
        : [...paused.values(), heldUntil],
    );
    await sleep(Math.max(next - now(), 0));
    if (heldUntil !== undefined && now() >= heldUntil) {
      held = new Set();
      heldUntil = undefined;
    }
  };
  for (;;) {
    for (const [key, until] of paused) {
      if (now() >= until) {
        paused.delete(key);
      }
    }
    const outcome = await runUnit(
      new Set([...held, ...paused.keys(), ...blocked.keys(), ...proven]),
    );
    emit(outcome);
    if (outcome.type !== "busy") {
      for (const key of outcome.proven) {
        proven.add(key);
      }
    }
    switch (outcome.type) {
      case "busy":
        await sleep(PENDING_ONLINE_RETRY_MS);
        break;
      case "idle":
        if (held.size === 0 && paused.size === 0) {
          // A stopped start can still leave its unit built, when what was
          // stopped came after the build; with nothing set aside, no unit
          // has work left for a count to bound.
          if (blocked.size === 0) {
            await stops.clearAll();
          }
          return { units, blocked: [...blocked.values()] };
        }
        await waitForSetAside();
        break;
      // Nothing was walked, so no unit is counted; the repair waits with the
      // held ones while the units after it build.
      case "unread":
        hold(outcome);
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      case "waiting": {
        const indexKey = pendingOnlineUnitKey(outcome.step);
        const repairKey = pendingOnlineUnitKey(outcome.repair);
        const repairPausedUntil = paused.get(repairKey);
        if (blocked.has(repairKey)) {
          blockIndex(outcome.step, outcome.repair.name);
        } else if (held.has(repairKey)) {
          held.add(indexKey);
        } else if (repairPausedUntil === undefined) {
          // Read complete before; the next call reads it again for this index.
          proven.delete(repairKey);
        } else {
          paused.set(indexKey, repairPausedUntil);
        }
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      }
      case "ran": {
        units += 1;
        const ran = outcome.outcome;
        switch (ran.type) {
          case "complete":
            await stops.clear(outcome.step);
            break;
          case "deferred":
            await defer(outcome, ran);
            break;
          case "held": {
            const stopped = await ownerStopped(ran);
            if (stopped === undefined) {
              hold(outcome);
            } else {
              block(outcome, stopped);
            }
            break;
          }
          case "blocked":
          case "unread":
            block(outcome, ran);
            break;
          default:
            ran satisfies never;
            return panic("Unknown pending online unit result");
        }
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      }
      default:
        outcome satisfies never;
        return panic("Unknown pending online unit outcome");
    }
  }
};
