import { panic } from "better-result";

import { minOf } from "@stll/collections";
import { longestBusyWindowMs } from "@stll/db-load-gate/health";
import type { HealthConfig } from "@stll/db-load-gate/health";
import { isStoppedByBusyWindow } from "@stll/db-load-gate/indicators";

import type { PendingOnlineUnitOwnerStopped } from "./admission-signal-owners";
import { ONLINE_DEFERRED_ATTEMPT } from "./online-migration-connection";
import type { OnlineMigrationOutcome } from "./online-migration-connection";
import {
  ONLINE_MIGRATIONS_LOCK_RETRY_MS,
  pendingOnlineUnitKey,
} from "./online-migrations";
import type {
  PendingOnlineMigrationStep,
  PendingOnlineUnit,
  PendingOnlineUnitBlocked,
  PendingOnlineUnitHeld,
  PendingOnlineUnitOutcome,
  PendingOnlineUnitUnread,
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

/**
 * How long a run that will fail anyway, because a unit spent its starts, still
 * waits for units that do not start: an hour more than the longest window in
 * which the gate starts nothing.
 */
export const pendingOnlineWaitLimitMs = (
  busyWindows: HealthConfig["busyWindows"],
): number => longestBusyWindowMs(busyWindows) + 60 * 60_000;

/** A unit whose every allowed start was stopped. */
type PendingOnlineUnitStartsSpent = {
  type: "starts_spent";
  /** Starts stopped since the unit last completed, earlier runs included. */
  starts: number;
  /** The step the last start was stopped at. */
  stoppedAt: string;
  reason: string;
};

/** A unit that needs another one the drain set aside. */
type PendingOnlineUnitWaitsForUnit = {
  type: "waits_for_unit";
  /** The needed unit, as `kind:name`. */
  needs: string;
  reason: string;
};

/** A unit still held, paused or waiting when the run ended. */
type PendingOnlineUnitStillWaiting = { type: "still_waiting"; reason: string };

/**
 * A unit the drain set aside for the rest of the run: blocked until an
 * operator corrects its rows, pending with a completion it could not read,
 * held by a signal whose owning worker is not running, stopped at every
 * start it is allowed, needing another unit set aside, or still waiting when
 * the run ended.
 */
export type PendingOnlineBlockedUnit = {
  step: PendingOnlineUnit;
  outcome:
    | PendingOnlineUnitBlocked
    | PendingOnlineUnitUnread
    | PendingOnlineUnitOwnerStopped
    | PendingOnlineUnitStartsSpent
    | PendingOnlineUnitWaitsForUnit
    | PendingOnlineUnitStillWaiting;
};

/** A unit, and the index that waits for it when it is a required repair. */
type UnitWithHeldBack = {
  step: PendingOnlineUnit;
  heldBack?: PendingOnlineMigrationStep | undefined;
};

/** A unit to try again in this run, and why it did not run to its end. */
type WaitingUnit = {
  step: PendingOnlineUnit;
  reason: string;
  /** Whether it waits out a configured busy window. */
  inBusyWindow: boolean;
};

type PausedUnit = WaitingUnit & {
  until: number;
  /** Whether a stopped start set the pause, so their number is bounded. */
  isRestart: boolean;
};

type PendingOnlineDrainOptions = {
  /**
   * One runner call, passing over unfinished units in `skip` (held, paused or
   * set aside) and already-complete repairs in `proven`.
   */
  runUnit: (
    skip: ReadonlySet<string>,
    proven: ReadonlySet<string>,
  ) => Promise<PendingOnlineUnitOutcome>;
  sleep: (milliseconds: number) => Promise<void>;
  /** Milliseconds on a clock that `sleep` advances. */
  now: () => number;
  /** The gate's configured windows, in which it starts nothing. */
  busyWindows: HealthConfig["busyWindows"];
  /**
   * When the run has to end, on that clock. A run with nothing to start
   * before then ends at once, naming what is left, rather than being killed
   * while it waits.
   */
  endBy?: number | undefined;
  /** The stop counts, which outlast the run. */
  stops: PendingOnlineStops;
  emit: (outcome: PendingOnlineUnitOutcome) => void;
  /** Called once for each unit, at the moment it is set aside. */
  onSetAside: (unit: PendingOnlineBlockedUnit) => void;
  /**
   * Whether a held unit waits on a signal whose owner is not running, read
   * once per hold; such a unit is set aside like a blocked one.
   */
  ownerStopped: (
    held: PendingOnlineUnitHeld,
  ) => Promise<PendingOnlineUnitOwnerStopped | undefined>;
};

const waitsForUnit = (needs: PendingOnlineUnit) => {
  const key = pendingOnlineUnitKey(needs);
  return {
    type: "waits_for_unit",
    needs: key,
    reason: `not started: it needs ${key} first, which is set aside; resolve what that unit reports, then run the drain again`,
  } as const;
};

const stillWaiting = (reason: string) =>
  ({
    type: "still_waiting",
    reason: `${reason}; the run ended before it could be tried again, and the next drain tries it`,
  }) as const;

/** The unit and the index that waits for it, each with its reason. */
const waitingUnitsOf = (
  { step, heldBack }: UnitWithHeldBack,
  { reason, inBusyWindow }: Omit<WaitingUnit, "step">,
): WaitingUnit[] => [
  { step, reason, inBusyWindow },
  ...(heldBack === undefined
    ? []
    : [
        {
          step: heldBack,
          reason: `it needs ${pendingOnlineUnitKey(step)}`,
          inBusyWindow,
        },
      ]),
];

/**
 * The time since the last progress of a run. It stands still while a unit
 * waits out a busy window: until the window ends, nothing can start.
 */
const createIdleTime = (now: () => number) => {
  let idleMs = 0;
  let since = now();
  let inBusyWindow = false;
  const settle = () => {
    const at = now();
    if (!inBusyWindow) {
      idleMs += at - since;
    }
    since = at;
  };
  return {
    restart: () => {
      settle();
      idleMs = 0;
    },
    setInBusyWindow: (next: boolean) => {
      settle();
      inBusyWindow = next;
    },
    /** How long it takes, at least, until this much idle time has passed. */
    msUntil: (limitMs: number) => {
      settle();
      return inBusyWindow ? Number.POSITIVE_INFINITY : limitMs - idleMs;
    },
  };
};

/** The units of one run that are passed over, and when each is tried again. */
const createPassedUnits = async ({
  sleep,
  now,
  busyWindows,
  endBy = Number.POSITIVE_INFINITY,
  stops,
  onSetAside,
}: Omit<PendingOnlineDrainOptions, "runUnit" | "emit" | "ownerStopped">) => {
  const counted = new Set(await stops.counted());
  const waitLimitMs = pendingOnlineWaitLimitMs(busyWindows);
  const idle = createIdleTime(now);
  const held = new Map<string, WaitingUnit>();
  /** When the held units are tried again, set once nothing else can build. */
  let heldUntil: number | undefined;
  const paused = new Map<string, PausedUnit>();
  const blocked = new Map<string, PendingOnlineBlockedUnit>();
  // A repair read complete stays passed over, so its rows are read once.
  const proven = new Set<string>();
  const readBusyWindow = () => {
    idle.setInBusyWindow(
      [...held.values(), ...paused.values()].some(
        ({ inBusyWindow }) => inBusyWindow,
      ),
    );
  };
  const setAside = (unit: PendingOnlineBlockedUnit) => {
    idle.restart();
    blocked.set(pendingOnlineUnitKey(unit.step), unit);
    onSetAside(unit);
  };
  const block = (
    { step, heldBack }: UnitWithHeldBack,
    outcome: PendingOnlineBlockedUnit["outcome"],
  ) => {
    setAside({ step, outcome });
    if (heldBack !== undefined) {
      setAside({ step: heldBack, outcome: waitsForUnit(step) });
    }
  };
  const hold = (unit: UnitWithHeldBack, why: Omit<WaitingUnit, "step">) => {
    for (const waiting of waitingUnitsOf(unit, why)) {
      held.set(pendingOnlineUnitKey(waiting.step), waiting);
    }
    readBusyWindow();
  };
  const pause = (
    unit: UnitWithHeldBack,
    { until, isRestart, ...why }: Omit<PausedUnit, "step">,
  ) => {
    for (const waiting of waitingUnitsOf(unit, why)) {
      paused.set(pendingOnlineUnitKey(waiting.step), {
        ...waiting,
        until,
        isRestart,
      });
    }
    readBusyWindow();
  };
  /** Counts one stopped start of `unit`, which then pauses or is spent. */
  const countStop = async (unit: UnitWithHeldBack, stoppedAt: string) => {
    const starts = await stops.record(unit.step);
    counted.add(pendingOnlineUnitKey(unit.step));
    idle.restart();
    const reason = `started and stopped ${starts} times, last at ${stoppedAt}`;
    const pauseMs = PENDING_ONLINE_STOPPED_RETRY_MS.at(starts - 1);
    if (pauseMs === undefined) {
      block(unit, {
        type: "starts_spent",
        starts,
        stoppedAt,
        reason: `${reason}; the next drain starts it once more`,
      });
      return;
    }
    pause(unit, {
      reason,
      until: now() + pauseMs,
      isRestart: true,
      inBusyWindow: false,
    });
  };
  const defer = async (
    unit: UnitWithHeldBack,
    deferral: Extract<OnlineMigrationOutcome, { type: "deferred" }>,
  ) => {
    switch (deferral.attempt) {
      case ONLINE_DEFERRED_ATTEMPT.notStarted:
        pause(unit, {
          reason: deferral.reason ?? `${deferral.step} may not start yet`,
          until: now() + deferral.retryAfterMs,
          isRestart: false,
          inBusyWindow: deferral.inBusyWindow === true,
        });
        return;
      case ONLINE_DEFERRED_ATTEMPT.stopped:
        await countStop(unit, deferral.step);
        return;
      // The next call runs the unit without that ANALYZE, if it is unfinished.
      case ONLINE_DEFERRED_ATTEMPT.statisticsStopped:
        await countStop(
          { step: { kind: "statistics", name: deferral.tableName } },
          deferral.step,
        );
        return;
      default:
        deferral satisfies never;
        panic("Unknown deferred attempt");
    }
  };
  /** Gives a unit the fate of the passed-over one it needs. */
  const waitFor = (unit: UnitWithHeldBack, needs: PendingOnlineUnit) => {
    const needsKey = pendingOnlineUnitKey(needs);
    const needsHeld = held.get(needsKey);
    const needsPaused = paused.get(needsKey);
    const reason = `it needs ${needsKey}`;
    if (blocked.has(needsKey)) {
      block(unit, waitsForUnit(needs));
    } else if (needsHeld !== undefined) {
      hold(unit, { ...needsHeld, reason });
    } else if (needsPaused !== undefined) {
      pause(unit, { ...needsPaused, reason });
    } else {
      panic(
        `Unit ${pendingOnlineUnitKey(unit.step)} waits for ${needsKey}, which is not skipped`,
      );
    }
  };
  /**
   * When the run stops waiting for units that do not start. Only a unit that
   * spent its starts sets a limit: a run without one waits as long as they
   * take, and stopped units still to be started again are few by count.
   */
  const waitsUntil = () => {
    const isSpent = blocked
      .values()
      .some(({ outcome }) => outcome.type === "starts_spent");
    const isRestarting = paused.values().some(({ isRestart }) => isRestart);
    return isSpent && !isRestarting
      ? Math.min(endBy, now() + idle.msUntil(waitLimitMs))
      : endBy;
  };
  /**
   * Waits for the first unit that may be tried again and releases every one
   * whose time has come; false when none is left, or when the run has to end
   * before that, which names each.
   */
  const waitForNextTry = async (): Promise<boolean> => {
    // An ANALYZE nothing waits for is left to the next migrate run, which
    // runs every one that is missing.
    if (
      held.size === 0 &&
      paused.values().every(({ step }) => step.kind === "statistics")
    ) {
      return false;
    }
    if (held.size > 0) {
      heldUntil ??= now() + PENDING_ONLINE_HELD_RETRY_MS;
    }
    const next = minOf([
      ...paused.values().map(({ until }) => until),
      ...(heldUntil === undefined ? [] : [heldUntil]),
    ]);
    if (next > waitsUntil()) {
      for (const { step, reason } of [...held.values(), ...paused.values()]) {
        setAside({ step, outcome: stillWaiting(reason) });
      }
      return false;
    }
    await sleep(Math.max(next - now(), 0));
    for (const [key, { until }] of paused) {
      if (now() >= until) {
        paused.delete(key);
      }
    }
    if (heldUntil !== undefined && now() >= heldUntil) {
      held.clear();
      heldUntil = undefined;
    }
    readBusyWindow();
    return true;
  };
  return {
    block,
    defer,
    hold,
    waitFor,
    waitForNextTry,
    /** An unfinished walk got further than the one before it. */
    advance: idle.restart,
    skip: () => new Set([...held.keys(), ...paused.keys(), ...blocked.keys()]),
    proven: () => new Set(proven),
    prove: (keys: readonly string[]) => {
      for (const key of keys) {
        proven.add(key);
      }
    },
    complete: async (step: PendingOnlineUnit) => {
      const key = pendingOnlineUnitKey(step);
      idle.restart();
      if (counted.delete(key)) {
        await stops.clear(key);
      }
    },
    /** Ends the run, resolving with every unit it set aside. */
    finish: async () => {
      // A stopped start can still leave its unit built, when what was
      // stopped came after the build. Every unit not set aside is done.
      for (const key of counted) {
        if (!blocked.has(key)) {
          await stops.clear(key);
        }
      }
      return [...blocked.values()];
    },
  };
};

/**
 * Walks pending online units until none is left, and resolves with the
 * number of unit walks and the units left blocked. It pauses after every
 * unit so a deploy's migrate run is never kept off the online lock, and waits
 * out a migrate run that holds it.
 *
 * A unit that does not run to its end is passed over while every other unit
 * has its turn; once nothing else is left to start, the drain waits for the
 * first one whose time has come. A held repair waits `HELD_RETRY`. One that
 * never started waits the gate's delay, without limit. One that started and
 * was stopped waits longer after each stop, and after its last allowed start
 * is set aside for the run. Its count outlasts the run and is cleared when
 * the unit completes, so the next drain starts it once and sets it aside
 * again if that start is stopped too. A stop in the ANALYZE of a table counts
 * for that ANALYZE, never for the unit whose walk ran it.
 *
 * A blocked repair is set aside for the run at once: nothing it waits on
 * changes without an operator, so trying it again would only repeat its scan.
 * So is a held repair whose holding signal only a stopped worker lowers, and
 * a repair whose completion could not be read, so one failing read never
 * hides the units after it. The next drain tries each of them once more.
 *
 * A unit that needs another one shares its fate: it waits while that one
 * waits, and is set aside, naming it, once that one is. Nothing is passed over
 * without a name: `onSetAside` hears of each unit when it is set aside, and a
 * caller fails the run when any was.
 *
 * A run in which a unit spent its starts fails whatever the rest does, so it
 * waits for units that never start for at most the wait limit, then names them
 * and ends. The limit is checked between walks, never in one, and counts from
 * the last progress: a unit completed, stopped or set aside, or a walk that
 * moved its durable checkpoint. Waiting out a busy window does not count. A
 * unit set aside for its rows or its signals sets no limit.
 *
 * A repair a call read complete is passed over for the rest of the run, so a
 * slow completion read is not repeated per unit.
 */
export const drainPendingOnlineUnits = async ({
  runUnit,
  emit,
  ownerStopped,
  ...options
}: PendingOnlineDrainOptions): Promise<{
  units: number;
  blocked: readonly PendingOnlineBlockedUnit[];
}> => {
  const { sleep } = options;
  const passed = await createPassedUnits(options);
  let units = 0;
  for (;;) {
    const outcome = await runUnit(passed.skip(), passed.proven());
    emit(outcome);
    if (outcome.type !== "busy") {
      passed.prove(outcome.proven);
    }
    switch (outcome.type) {
      case "busy":
        await sleep(PENDING_ONLINE_RETRY_MS);
        break;
      case "idle":
        if (await passed.waitForNextTry()) {
          break;
        }
        return { units, blocked: await passed.finish() };
      // Nothing was walked, so no unit is counted; the repair waits with the
      // held ones while the units after it build.
      case "unread":
        passed.hold(outcome, { reason: outcome.reason, inBusyWindow: false });
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      case "waiting":
        passed.waitFor(outcome, outcome.needs);
        await sleep(PENDING_ONLINE_YIELD_MS);
        break;
      case "ran": {
        units += 1;
        const ran = outcome.outcome;
        if (outcome.checkpointMoved === true) {
          passed.advance();
        }
        switch (ran.type) {
          case "complete":
            await passed.complete(outcome.step);
            break;
          case "deferred":
            await passed.defer(outcome, ran);
            break;
          case "held": {
            const stopped = await ownerStopped(ran);
            if (stopped === undefined) {
              passed.hold(outcome, {
                reason: ran.reason,
                inBusyWindow:
                  ran.heldBy !== undefined && isStoppedByBusyWindow(ran.heldBy),
              });
            } else {
              passed.block(outcome, stopped);
            }
            break;
          }
          case "blocked":
          case "unread":
            passed.block(outcome, ran);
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
