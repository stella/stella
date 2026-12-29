import { panic } from "better-result";

import type { PendingOnlineUnitOwnerStopped } from "./admission-signal-owners";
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
 * A unit the drain set aside for the rest of the run: blocked until an
 * operator corrects its rows, pending with a completion it could not read,
 * held by a signal whose owning worker is not running, or an index waiting
 * for a repair set aside for one of these.
 */
export type PendingOnlineBlockedUnit = {
  step: Extract<PendingOnlineUnitOutcome, { type: "ran" }>["step"];
  outcome:
    | PendingOnlineUnitBlocked
    | PendingOnlineUnitUnread
    | PendingOnlineUnitOwnerStopped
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
 * a migrate run that holds it, waits a deferred build's retry delay, and sets
 * a held repair aside so the units after it still build. Once only held
 * repairs are left it waits and tries them again.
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
  emit,
  ownerStopped,
}: PendingOnlineDrainOptions): Promise<{
  units: number;
  blocked: readonly PendingOnlineBlockedUnit[];
}> => {
  let units = 0;
  let held = new Set<string>();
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
  for (;;) {
    const outcome = await runUnit(
      new Set([...held, ...blocked.keys(), ...proven]),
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
        if (held.size === 0) {
          return { units, blocked: [...blocked.values()] };
        }
        await sleep(PENDING_ONLINE_HELD_RETRY_MS);
        held = new Set();
        break;
      // Nothing was walked, so no unit is counted; the repair waits with the
      // held ones while the units after it build.
      case "unread":
        hold(outcome);
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      case "waiting": {
        const repairKey = pendingOnlineUnitKey(outcome.repair);
        if (blocked.has(repairKey)) {
          blockIndex(outcome.step, outcome.repair.name);
        } else if (held.has(repairKey)) {
          held.add(pendingOnlineUnitKey(outcome.step));
        } else {
          // Read complete before; the next call reads it again for this index.
          proven.delete(repairKey);
        }
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      }
      case "ran": {
        units += 1;
        const ran = outcome.outcome;
        if (ran.type === "held") {
          const stopped = await ownerStopped(ran);
          if (stopped === undefined) {
            hold(outcome);
          } else {
            block(outcome, stopped);
          }
        }
        if (ran.type === "blocked" || ran.type === "unread") {
          block(outcome, ran);
        }
        await sleep(
          ran.type === "deferred"
            ? Math.max(ran.retryAfterMs, PENDING_ONLINE_YIELD_MS)
            : PENDING_ONLINE_YIELD_MS,
        );
        break;
      }
      default:
        outcome satisfies never;
        return panic("Unknown pending online unit outcome");
    }
  }
};
