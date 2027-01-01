import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { PendingOnlineUnitOwnerStopped } from "./admission-signal-owners";
import { pendingOnlineUnitKey } from "./online-migrations";
import type {
  PendingOnlineUnitHeld,
  PendingOnlineUnitOutcome,
} from "./online-migrations";
import {
  drainPendingOnlineUnits,
  PENDING_ONLINE_HELD_RETRY_MS,
  PENDING_ONLINE_RETRY_MS,
  PENDING_ONLINE_STOPPED_RETRY_MS,
  PENDING_ONLINE_WAIT_LIMIT_MS,
  PENDING_ONLINE_YIELD_MS,
} from "./pending-online-drain";
import type { PendingOnlineBlockedUnit } from "./pending-online-drain";
import { createPendingOnlineStops } from "./pending-online-stops";
import type { PendingOnlineStops } from "./pending-online-stops";

/** The stop counts of a database, which every run over it shares. */
const stopCounts = () => {
  const counts = new Map<string, number>();
  const cleared: string[] = [];
  const stops: PendingOnlineStops = {
    counted: async () => await Promise.resolve([...counts.keys()]),
    record: async (unit) => {
      const count = (counts.get(pendingOnlineUnitKey(unit)) ?? 0) + 1;
      counts.set(pendingOnlineUnitKey(unit), count);
      return await Promise.resolve(count);
    },
    clear: async (key) => {
      cleared.push(key);
      counts.delete(key);
      await Promise.resolve();
    },
  };
  return { counts, cleared, stops };
};

const step = (name: string) =>
  ({
    kind: "repair",
    name,
    introducedBy: "20261115000000_fixture",
  }) as const;

const COMPLETE = { type: "complete" } as const;
const IDLE = { type: "idle", proven: [] } as const;

type RanOutcome = Extract<PendingOnlineUnitOutcome, { type: "ran" }>;

const ran = (
  name: string,
  outcome: RanOutcome["outcome"],
  proven: readonly string[] = [],
): RanOutcome => ({
  type: "ran",
  step: step(name),
  outcome,
  proven,
});

const drain = async (
  outcomes: readonly PendingOnlineUnitOutcome[],
  stoppedOwners: readonly (PendingOnlineUnitOwnerStopped | undefined)[] = [],
) => {
  const queue = [...outcomes];
  const owners = [...stoppedOwners];
  const sleeps: number[] = [];
  const skips: string[][] = [];
  const ownerReads: PendingOnlineUnitHeld[] = [];
  const named: PendingOnlineBlockedUnit[] = [];
  const { counts, stops } = stopCounts();
  let clock = 0;
  const { units, blocked } = await drainPendingOnlineUnits({
    now: () => clock,
    stops,
    onSetAside: (unit) => {
      named.push(unit);
    },
    runUnit: async (skip) => {
      skips.push([...skip]);
      const next = queue.shift();
      if (next === undefined) {
        throw new TypeError("Drain ran past idle");
      }
      return await Promise.resolve(next);
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock += milliseconds;
      await Promise.resolve();
    },
    emit: () => undefined,
    ownerStopped: async (held) => {
      ownerReads.push(held);
      return await Promise.resolve(owners.shift());
    },
  });
  // Whatever a run reports at its end it said when it happened, once.
  expect(named).toEqual([...blocked]);
  return { units, blocked, sleeps, skips, ownerReads, counts };
};

/** The gate never let the unit start. */
const WAITED = {
  type: "deferred",
  step: "gate",
  attempt: "not_started",
  retryAfterMs: 60_000,
} as const;

/** The unit started and was stopped. */
const STOPPED = {
  type: "deferred",
  step: "build",
  attempt: "stopped",
  retryAfterMs: 60_000,
} as const;

/** As `WAITED`, due again before the drain's own pause ends. */
const WAITED_BRIEFLY = {
  ...WAITED,
  retryAfterMs: PENDING_ONLINE_YIELD_MS / 2,
} as const;

/** The unit's walk was stopped in the ANALYZE of a table. */
const ANALYZE_STOPPED = {
  type: "deferred",
  step: "analyzed_index",
  attempt: "statistics_stopped",
  tableName: "analyzed",
  retryAfterMs: 60_000,
} as const;

const HELD = { type: "held", reason: "under pressure", heldBy: [] } as const;

type Attempt = typeof WAITED | typeof STOPPED | typeof HELD;
type Script = {
  attempts: readonly Attempt[];
  /** What every start after the scripted ones does. */
  last: typeof COMPLETE | typeof STOPPED | typeof WAITED_BRIEFLY;
  /** The units that have to be built before this one starts. */
  needs?: readonly string[];
};

const MAX_CALLS = 20_000;

/**
 * A database of pending units, each answering its starts in order. A call
 * takes the first unit that is neither built nor skipped, as the runner does:
 * one that needs a skipped unit is answered as waiting, and one that needs an
 * unbuilt unit has that one walked first.
 */
const database = (scripts: Readonly<Record<string, Script>>) => {
  const { counts, cleared, stops } = stopCounts();
  const built = new Set<string>();
  const attempts = new Map(
    Object.entries(scripts).map(([name, script]) => [
      name,
      [...script.attempts],
    ]),
  );
  /** One drain run; `dieAtCall` kills its process at that runner call. */
  const run = async ({
    dieAtCall,
    endBy,
  }: { dieAtCall?: number; endBy?: number } = {}) => {
    const starts: { name: string; at: number; outcome: string }[] = [];
    /** Each start and each unit set aside, in the order they happened. */
    const events: string[] = [];
    const named: PendingOnlineBlockedUnit[] = [];
    let clock = 0;
    let calls = 0;
    /** What the runner does with an unbuilt unit that is not skipped. */
    const walk = (
      name: string,
      skip: ReadonlySet<string>,
      heldBack?: string,
    ): PendingOnlineUnitOutcome => {
      const script = scripts[name];
      if (script === undefined) {
        throw new TypeError(`No unit ${name}`);
      }
      const back = heldBack === undefined ? {} : { heldBack: step(heldBack) };
      const missing = (script.needs ?? []).filter((need) => !built.has(need));
      const skipped = missing.find((need) => skip.has(`repair:${need}`));
      if (skipped !== undefined) {
        return {
          type: "waiting",
          step: step(name),
          needs: step(skipped),
          ...back,
          proven: [],
        };
      }
      const first = missing.at(0);
      if (first !== undefined) {
        return walk(first, skip, name);
      }
      const outcome = attempts.get(name)?.shift() ?? script.last;
      if (outcome.type === "complete") {
        built.add(name);
      }
      starts.push({
        name,
        at: clock,
        outcome: outcome.type === "deferred" ? outcome.attempt : outcome.type,
      });
      events.push(`start ${name}`);
      return { ...ran(name, outcome), ...back };
    };
    const result = await drainPendingOnlineUnits({
      now: () => clock,
      endBy,
      stops,
      onSetAside: (unit) => {
        events.push(`set aside ${unit.step.name}`);
        named.push(unit);
      },
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      emit: () => undefined,
      ownerStopped: async () => await Promise.resolve(undefined),
      runUnit: async (skip) => {
        calls += 1;
        if (calls === dieAtCall) {
          throw new TypeError("The task was stopped");
        }
        if (calls > MAX_CALLS) {
          throw new TypeError("The drain does not end");
        }
        const next = Object.keys(scripts).find(
          (name) => !built.has(name) && !skip.has(`repair:${name}`),
        );
        return await Promise.resolve(
          next === undefined ? IDLE : walk(next, skip),
        );
      },
    }).catch((error: unknown) => {
      if (calls === dieAtCall) {
        return undefined;
      }
      throw error;
    });
    if (result !== undefined) {
      // Whatever a run reports at its end it said when it happened, once.
      expect(named).toEqual([...result.blocked]);
    }
    return { starts, events, blocked: result?.blocked, endedAt: clock };
  };
  return { built, counts, cleared, run };
};

const waitsFor = (name: string, needs: string): PendingOnlineBlockedUnit => ({
  step: step(name),
  outcome: {
    type: "waits_for_unit",
    needs,
    reason: `not started: it needs ${needs} first, which is set aside; resolve what that unit reports, then run the drain again`,
  },
});

const stillWaiting = (
  name: string,
  reason: string,
): PendingOnlineBlockedUnit => ({
  step: step(name),
  outcome: {
    type: "still_waiting",
    reason: `${reason}; the run ended before it could be tried again, and the next drain tries it`,
  },
});

const spent = (name: string, starts: number): PendingOnlineBlockedUnit => ({
  step: step(name),
  outcome: {
    type: "starts_spent",
    starts,
    stoppedAt: STOPPED.step,
    reason: `started and stopped ${starts} times, last at ${STOPPED.step}; the next drain starts it once more`,
  },
});

const ALWAYS_STOPPED: Script = { attempts: [], last: STOPPED };
const BUILDS: Script = { attempts: [], last: COMPLETE };
const ALLOWED_STARTS = PENDING_ONLINE_STOPPED_RETRY_MS.length + 1;

describe("pending online drain, units stopped after they started", () => {
  test("sets a unit aside by name at its fifth stop, pausing longer after each", async () => {
    const { run, built } = database({ a: ALWAYS_STOPPED });
    const { starts, blocked } = await run();
    const minutes = (count: number) => count * 60_000;
    expect(starts.map(({ at }) => at)).toEqual([
      0,
      30_000,
      30_000 + minutes(5),
      30_000 + minutes(20),
      30_000 + minutes(80),
    ]);
    expect(blocked).toEqual([spent("a", 5)]);
    expect(built.size).toBe(0);
  });

  test("builds the unit behind it in the first pause", async () => {
    const { run } = database({ a: ALWAYS_STOPPED, b: BUILDS });
    const { starts, blocked } = await run();
    expect(starts.slice(0, 2)).toEqual([
      { name: "a", at: 0, outcome: "stopped" },
      { name: "b", at: PENDING_ONLINE_YIELD_MS, outcome: "complete" },
    ]);
    expect(blocked).toEqual([spent("a", 5)]);
  });

  test("never counts a unit the gate did not let start, and lets others go first", async () => {
    const { run, counts, built } = database({
      a: { attempts: Array.from({ length: 100 }, () => WAITED), last: STOPPED },
      b: BUILDS,
    });
    const { starts, blocked } = await run();
    expect(starts.at(1)).toMatchObject({ name: "b", outcome: "complete" });
    expect(
      starts.filter(({ outcome }) => outcome === "not_started"),
    ).toHaveLength(100);
    expect(starts.filter(({ outcome }) => outcome === "stopped")).toHaveLength(
      ALLOWED_STARTS,
    );
    expect(blocked).toEqual([spent("a", 5)]);
    expect([...counts]).toEqual([["repair:a", 5]]);
    expect([...built]).toEqual(["b"]);
  });

  test("counts on after the task restarts", async () => {
    const { run, counts } = database({ a: ALWAYS_STOPPED });
    // A start and an idle call for each of the first two stops.
    await run({ dieAtCall: 5 });
    expect([...counts]).toEqual([["repair:a", 2]]);
    const { starts, blocked } = await run();
    expect(starts).toHaveLength(ALLOWED_STARTS - 2);
    expect(blocked).toEqual([spent("a", 5)]);
  });

  test("starts a spent unit once in the next run", async () => {
    const { run } = database({ a: ALWAYS_STOPPED, b: BUILDS });
    await run();
    const { starts, blocked } = await run();
    expect(starts).toEqual([{ name: "a", at: 0, outcome: "stopped" }]);
    expect(blocked).toEqual([spent("a", 6)]);
  });

  test("clears the count of a unit that completes while another stays aside", async () => {
    const { run, counts } = database({
      a: ALWAYS_STOPPED,
      b: { attempts: [STOPPED, STOPPED], last: COMPLETE },
    });
    const { blocked } = await run();
    expect(blocked).toEqual([spent("a", 5)]);
    expect([...counts]).toEqual([["repair:a", 5]]);
  });

  test("a unit that completes in a later run clears its own count and no other", async () => {
    const { run, counts, cleared } = database({
      a: {
        attempts: Array.from({ length: ALLOWED_STARTS }, () => STOPPED),
        last: COMPLETE,
      },
      b: ALWAYS_STOPPED,
      c: BUILDS,
    });
    const first = await run();
    expect(first.blocked).toEqual([spent("a", 5), spent("b", 5)]);
    expect([...counts]).toEqual([
      ["repair:a", 5],
      ["repair:b", 5],
    ]);
    const second = await run();
    expect(second.blocked).toEqual([spent("b", 6)]);
    expect([...counts]).toEqual([["repair:b", 6]]);
    // A unit that was never counted has no count to clear.
    expect(cleared).toEqual(["repair:a"]);
  });

  test("names a unit at the moment it is set aside, before the units after it", async () => {
    const { run, counts } = database({ a: ALWAYS_STOPPED, b: BUILDS });
    counts.set("repair:a", ALLOWED_STARTS);
    const { events } = await run();
    expect(events).toEqual(["start a", "set aside a", "start b"]);
  });

  test("names a unit that needs one set aside, and ends", async () => {
    const { run, built, counts } = database({
      a: ALWAYS_STOPPED,
      needs_a: { ...BUILDS, needs: ["a"] },
      needs_both: { ...BUILDS, needs: ["needs_a"] },
      b: BUILDS,
    });
    const { starts, blocked } = await run();
    expect(blocked).toEqual([
      spent("a", 5),
      waitsFor("needs_a", "repair:a"),
      waitsFor("needs_both", "repair:needs_a"),
    ]);
    expect(new Set(starts.map(({ name }) => name))).toEqual(
      new Set(["a", "b"]),
    );
    expect([...built]).toEqual(["b"]);
    expect([...counts]).toEqual([["repair:a", 5]]);
  });

  test("a unit set aside beside one that never starts still ends, naming both", async () => {
    const { run } = database({
      never: { attempts: [], last: WAITED_BRIEFLY },
      a: ALWAYS_STOPPED,
    });
    const { starts, blocked, endedAt } = await run();
    expect(starts.filter(({ name }) => name === "a")).toHaveLength(
      ALLOWED_STARTS,
    );
    expect(blocked).toEqual([
      spent("a", 5),
      stillWaiting("never", "gate may not start yet"),
    ]);
    const spentAt = starts.findLast(({ name }) => name === "a")?.at ?? 0;
    expect(endedAt - spentAt).toBeGreaterThan(
      PENDING_ONLINE_WAIT_LIMIT_MS - 2 * PENDING_ONLINE_YIELD_MS,
    );
    // The last try within the limit is followed by the drain's own pause.
    expect(endedAt - spentAt).toBeLessThanOrEqual(
      PENDING_ONLINE_WAIT_LIMIT_MS + PENDING_ONLINE_YIELD_MS,
    );
  });

  test("waits past that limit while nothing is set aside", async () => {
    const waits = (2 * PENDING_ONLINE_WAIT_LIMIT_MS) / WAITED.retryAfterMs;
    const { run, built } = database({
      a: {
        attempts: Array.from({ length: waits }, () => WAITED),
        last: COMPLETE,
      },
    });
    const { blocked, endedAt } = await run();
    expect(blocked).toEqual([]);
    expect([...built]).toEqual(["a"]);
    expect(endedAt).toBeGreaterThan(PENDING_ONLINE_WAIT_LIMIT_MS);
  });

  // The upgrade rehearsal gives the drain what its migrate left of 900 s.
  test("a run with an end names a unit stopped twice at once, not at its end", async () => {
    const { run, counts } = database({ a: ALWAYS_STOPPED, b: BUILDS });
    const { starts, blocked, endedAt } = await run({ endBy: 300_000 });
    expect(
      starts.filter(({ name }) => name === "a").map(({ at }) => at),
    ).toEqual([0, 30_000]);
    expect(blocked).toEqual([
      stillWaiting("a", `started and stopped 2 times, last at ${STOPPED.step}`),
    ]);
    expect(endedAt).toBe(30_000 + PENDING_ONLINE_YIELD_MS);
    expect([...counts]).toEqual([["repair:a", 2]]);
  });

  test("a stop in an ANALYZE counts for its table, not for the repair it preceded", async () => {
    const result = await drain([
      ran("a", ANALYZE_STOPPED),
      ran("a", COMPLETE),
      IDLE,
    ]);
    // The repair runs next, without that ANALYZE; nothing waits for its table.
    expect(result.skips).toEqual([
      [],
      ["statistics:analyzed"],
      ["statistics:analyzed"],
    ]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
    expect(result.blocked).toEqual([]);
  });

  test("names the ANALYZE stopped five times and the repair that needs it, which has no count", async () => {
    const waiting = {
      type: "waiting",
      step: step("a"),
      needs: { kind: "statistics", name: "analyzed" },
      proven: [],
    } as const;
    const stop = ran("a", ANALYZE_STOPPED);
    const result = await drain([
      ...PENDING_ONLINE_STOPPED_RETRY_MS.flatMap(() => [stop, waiting, IDLE]),
      stop,
      waiting,
      IDLE,
    ]);
    expect(result.blocked).toEqual([
      {
        step: { kind: "statistics", name: "analyzed" },
        outcome: {
          type: "starts_spent",
          starts: 5,
          stoppedAt: "analyzed_index",
          reason:
            "started and stopped 5 times, last at analyzed_index; the next drain starts it once more",
        },
      },
      waitsFor("a", "statistics:analyzed"),
    ]);
    expect([...result.counts]).toEqual([["statistics:analyzed", 5]]);
  });

  test("a stop that cannot be counted ends the run with its own message", async () => {
    const connection = {
      query: async (statement: string) =>
        statement.includes("INSERT")
          ? await Promise.reject(new TypeError("connection lost"))
          : await Promise.resolve([]),
      execute: async () => {
        await Promise.resolve();
      },
      release: () => undefined,
    };
    const outcomes: PendingOnlineUnitOutcome[] = [ran("a", STOPPED)];
    const failure = await rejectionOf(
      drainPendingOnlineUnits({
        now: () => 0,
        stops: createPendingOnlineStops({
          pool: { reserve: async () => await Promise.resolve(connection) },
        }),
        sleep: async () => {
          await Promise.resolve();
        },
        emit: () => undefined,
        onSetAside: () => undefined,
        ownerStopped: async () => await Promise.resolve(undefined),
        runUnit: async () => await Promise.resolve(outcomes.shift() ?? IDLE),
      }),
    );
    expect(String(failure)).toContain(
      "The stop of repair:a could not be counted, so the run ends; run the drain again",
    );
  });

  test("clears the count of a unit a stopped start left built", async () => {
    const { counts, stops } = stopCounts();
    const outcomes: PendingOnlineUnitOutcome[] = [
      ran("a", STOPPED),
      IDLE,
      IDLE,
    ];
    let clock = 0;
    const { blocked } = await drainPendingOnlineUnits({
      now: () => clock,
      stops,
      sleep: async (milliseconds) => {
        clock += milliseconds;
        await Promise.resolve();
      },
      emit: () => undefined,
      onSetAside: () => undefined,
      ownerStopped: async () => await Promise.resolve(undefined),
      runUnit: async () => await Promise.resolve(outcomes.shift() ?? IDLE),
    });
    expect(blocked).toEqual([]);
    expect([...counts]).toEqual([]);
  });

  test("ends with two units stopped side by side, naming each once", async () => {
    const { run } = database({ a: ALWAYS_STOPPED, b: ALWAYS_STOPPED });
    const { starts, blocked } = await run();
    expect(blocked).toEqual([spent("a", 5), spent("b", 5)]);
    // Each pause runs from the unit's own stop, whatever the other one does.
    const pauses = [0, 30_000, 330_000, 1_230_000, 4_830_000];
    expect(starts.map(({ name, at }) => ({ name, at }))).toEqual(
      pauses.flatMap((at) => [
        { name: "a", at },
        { name: "b", at: at + PENDING_ONLINE_YIELD_MS },
      ]),
    );
  });

  test("the end of a short pause does not cut a longer one short", async () => {
    const { run, counts } = database({ a: ALWAYS_STOPPED, b: ALWAYS_STOPPED });
    counts.set("repair:a", 1);
    const { starts } = await run();
    expect(starts.map(({ name, at }) => ({ name, at }))).toEqual([
      { name: "a", at: 0 },
      { name: "b", at: 2000 },
      { name: "b", at: 32_000 },
      { name: "a", at: 300_000 },
      { name: "b", at: 332_000 },
      { name: "a", at: 1_200_000 },
      { name: "b", at: 1_232_000 },
      { name: "a", at: 4_800_000 },
      { name: "b", at: 4_832_000 },
    ]);
  });

  test("an index waiting for a stopped repair is paused and named with it", async () => {
    const index = {
      kind: "index",
      name: "needs_a",
      introducedBy: "20261116000000_fixture",
    } as const;
    const stopped = { ...ran("a", STOPPED), heldBack: index };
    const result = await drain([
      ...PENDING_ONLINE_STOPPED_RETRY_MS.flatMap(() => [stopped, IDLE]),
      stopped,
      IDLE,
    ]);
    expect(result.skips.at(1)).toEqual(["repair:a", "index:needs_a"]);
    expect(result.skips.at(2)).toEqual([]);
    expect(result.blocked).toEqual([
      spent("a", 5),
      {
        step: index,
        outcome: {
          type: "waits_for_unit",
          needs: "repair:a",
          reason:
            "not started: it needs repair:a first, which is set aside; resolve what that unit reports, then run the drain again",
        },
      },
    ]);
  });

  test("ends whatever order its units stop, wait, hold and build in, and whatever they need", async () => {
    const script = fc.record({
      attempts: fc.array(fc.constantFrom(WAITED, STOPPED, HELD), {
        maxLength: 12,
      }),
      last: fc.constantFrom(COMPLETE, STOPPED),
      // A unit may need those of a lower rank, before or after it in order.
      rank: fc.nat(),
      needs: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
    });
    await assertProperty(
      "a pending drain ends with every unit built or named once, whatever order its units stop, wait, hold and build in and whatever they need",
      fc.property(
        fc.array(script, { minLength: 1, maxLength: 5 }),
        async (scripts) => {
          const units = scripts.map(
            ({ attempts, last, rank, needs }, index) =>
              [
                `unit_${index}`,
                {
                  attempts,
                  last,
                  needs: scripts.flatMap((other, otherIndex) =>
                    needs[otherIndex] === true && other.rank < rank
                      ? [`unit_${otherIndex}`]
                      : [],
                  ),
                },
              ] as const,
          );
          const scriptOf = new Map<string, Script>(units);
          const isSpent = (name: string) => {
            const own = scriptOf.get(name);
            return (
              own?.last.type === "deferred" ||
              (own?.attempts.filter((attempt) => attempt === STOPPED).length ??
                0) >= ALLOWED_STARTS
            );
          };
          const isHeldBack = (name: string): boolean =>
            (scriptOf.get(name)?.needs ?? []).some(
              (need) => isSpent(need) || isHeldBack(need),
            );
          const { run, built, counts } = database(Object.fromEntries(units));
          const { starts, blocked } = await run();
          expect(blocked?.map((unit) => unit.step.name).toSorted()).toEqual(
            units
              .map(([name]) => name)
              .filter((name) => isSpent(name) || isHeldBack(name)),
          );
          expect(built.size + (blocked?.length ?? 0)).toBe(units.length);
          for (const [name] of units) {
            const own = starts.filter((start) => start.name === name);
            expect(
              own.filter(({ outcome }) => outcome === "stopped").length,
            ).toBeLessThanOrEqual(ALLOWED_STARTS);
            expect(own.length > 0).toBe(!isHeldBack(name));
            expect(counts.has(`repair:${name}`)).toBe(
              isSpent(name) && !isHeldBack(name),
            );
          }
        },
      ),
    );
  });
});

const BACKLOG = {
  indicator: "population_backlog",
  kind: "stop",
  value: 8193,
  threshold: 8192,
  observedAt: "2026-12-10T00:00:00.000Z",
  reason: "Population backlog exceeds maintenance high water",
} as const;

const HELD_BY_BACKLOG = {
  type: "held",
  reason: "decisions await their columns",
  heldBy: [BACKLOG],
} as const;

const OWNER_STOPPED = {
  type: "owner_stopped",
  reason:
    "held by admission signal population_backlog (8193 over 8192), which only scheduler job caseLaw.foldPopulationCounts.minutely lowers, and that job has not started a run for 400 s and holds no lease",
  indicator: "population_backlog",
  value: 8193,
  threshold: 8192,
  schedulerJob: "caseLaw.foldPopulationCounts.minutely",
} as const;

const BLOCKED = {
  type: "blocked",
  reason:
    "library_usage_items_skill_fk on library_usage_items has existing rows that break it",
  tableName: "library_usage_items",
  constraintName: "library_usage_items_skill_fk",
  blockingKey:
    'Key (skill_id, organization_id)=(00000000-0000-4000-8000-000000000001, other) is not present in table "agent_skills".',
} as const;

describe("pending online drain", () => {
  test("stops at idle", async () => {
    expect(await drain([IDLE])).toEqual({
      units: 0,
      blocked: [],
      sleeps: [],
      skips: [[]],
      ownerReads: [],
      counts: new Map(),
    });
  });

  // A migrate run polls the lock every second; the pause outlasts a poll.
  test("pauses after every unit so a waiting migrate run takes the lock", async () => {
    const result = await drain([ran("a", COMPLETE), ran("b", COMPLETE), IDLE]);
    expect(result.units).toBe(2);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  test("waits out a migrate run that holds the online lock", async () => {
    const result = await drain([{ type: "busy" }, ran("a", COMPLETE), IDLE]);
    expect(result.units).toBe(1);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  test("waits out a deferred build's delay once nothing else can build", async () => {
    const result = await drain([
      ran("a", WAITED),
      IDLE,
      ran("a", COMPLETE),
      IDLE,
    ]);
    expect(result.skips).toEqual([[], ["repair:a"], [], []]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      WAITED.retryAfterMs - PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  test("sets a held repair aside, builds the rest, then retries it", async () => {
    const result = await drain([
      ran("a", { type: "held", reason: "database under pressure", heldBy: [] }),
      ran("b", COMPLETE),
      IDLE,
      ran("a", COMPLETE),
      IDLE,
    ]);
    expect(result.units).toBe(3);
    expect(result.skips).toEqual([[], ["repair:a"], ["repair:a"], [], []]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  // A repair read complete is not read again in the run, held retries
  // included, so a slow completion read costs the drain once.
  test("passes over the repairs a call read complete for the rest of the run", async () => {
    const result = await drain([
      ran(
        "b",
        { type: "held", reason: "database under pressure", heldBy: [] },
        ["repair:a"],
      ),
      IDLE,
      ran("b", COMPLETE),
      { type: "idle", proven: ["repair:b"] },
    ]);
    expect(result.units).toBe(2);
    expect(result.skips).toEqual([
      [],
      ["repair:b", "repair:a"],
      ["repair:a"],
      ["repair:a"],
    ]);
  });

  // A repair whose read the disk balance held was not walked: it waits with
  // the held repairs, the units after it build, and it counts no unit.
  test("sets a repair it could not read aside like a held one, counting no unit", async () => {
    const result = await drain([
      {
        type: "unread",
        step: step("a"),
        reason: "the disk balance holds a completion read past its budget",
        proven: [],
      },
      ran("b", COMPLETE),
      IDLE,
      ran("a", COMPLETE),
      IDLE,
    ]);
    expect(result.units).toBe(2);
    expect(result.skips).toEqual([[], ["repair:a"], ["repair:a"], [], []]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  // A blocked repair waits on an operator, so it is not scanned again in the
  // run, and the units after it, held ones included, still finish.
  test("sets a blocked repair aside for the run and builds the rest", async () => {
    const result = await drain([
      ran("a", BLOCKED),
      ran("b", { type: "held", reason: "database under pressure", heldBy: [] }),
      ran("c", COMPLETE),
      IDLE,
      ran("b", COMPLETE),
      IDLE,
    ]);
    expect(result.units).toBe(4);
    expect(result.skips).toEqual([
      [],
      ["repair:a"],
      ["repair:b", "repair:a"],
      ["repair:b", "repair:a"],
      ["repair:a"],
      ["repair:a"],
    ]);
    expect(result.blocked).toEqual([{ step: step("a"), outcome: BLOCKED }]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  // A repair whose completion could not be read is named with the blocked
  // ones, and the units after it still build.
  test("sets a repair with an unreadable completion aside and names it", async () => {
    const unread = {
      type: "unread",
      reason: "Online repair a: its completion could not be read (57014)",
      code: "57014",
    } as const;
    const result = await drain([ran("a", unread), ran("c", COMPLETE), IDLE]);
    expect(result.units).toBe(2);
    expect(result.skips).toEqual([[], ["repair:a"], ["repair:a"]]);
    expect(result.blocked).toEqual([{ step: step("a"), outcome: unread }]);
  });

  const index = {
    kind: "index",
    name: "needs_a",
    introducedBy: "20261116000000_fixture",
  } as const;

  test("a blocked repair takes only the index that waits for it aside, and names both", async () => {
    const result = await drain([
      { ...ran("a", BLOCKED), heldBack: index },
      ran("c", COMPLETE),
      IDLE,
    ]);
    expect(result.units).toBe(2);
    expect(result.skips.at(-1)).toEqual(["repair:a", "index:needs_a"]);
    expect(result.blocked).toEqual([
      { step: step("a"), outcome: BLOCKED },
      {
        step: index,
        outcome: {
          type: "waits_for_unit",
          needs: "repair:a",
          reason:
            "not started: it needs repair:a first, which is set aside; resolve what that unit reports, then run the drain again",
        },
      },
    ]);
  });

  const waiting = {
    type: "waiting",
    step: { ...index, name: "also_needs_a" },
    needs: step("a"),
    proven: [],
  } as const;

  test("another index of a blocked repair is named without walking it again", async () => {
    const result = await drain([
      { ...ran("a", BLOCKED), heldBack: index },
      waiting,
      IDLE,
    ]);
    expect(result.units).toBe(1);
    expect(result.skips.at(-1)).toEqual([
      "repair:a",
      "index:needs_a",
      "index:also_needs_a",
    ]);
    expect(result.blocked.at(-1)).toMatchObject({
      step: waiting.step,
      outcome: { type: "waits_for_unit", needs: "repair:a" },
    });
  });

  test("another index of a held repair waits with it", async () => {
    const result = await drain([
      {
        ...ran("a", { type: "held", reason: "under pressure", heldBy: [] }),
        heldBack: index,
      },
      waiting,
      IDLE,
      IDLE,
    ]);
    expect(result.skips.at(2)).toEqual([
      "repair:a",
      "index:needs_a",
      "index:also_needs_a",
    ]);
    expect(result.skips.at(-1)).toEqual([]);
    expect(result.blocked).toEqual([]);
  });

  test("a repair read complete before is read again for its index", async () => {
    const result = await drain([
      { ...ran("c", COMPLETE), proven: ["repair:a"] },
      waiting,
      IDLE,
    ]);
    expect(result.skips).toEqual([[], ["repair:a"], []]);
    expect(result.blocked).toEqual([]);
  });

  test("a held repair's index is tried again with it", async () => {
    const result = await drain([
      {
        ...ran("a", { type: "held", reason: "under pressure", heldBy: [] }),
        heldBack: index,
      },
      IDLE,
      ran("a", COMPLETE),
      IDLE,
    ]);
    expect(result.skips).toEqual([[], ["repair:a", "index:needs_a"], [], []]);
    expect(result.blocked).toEqual([]);
  });
});

describe("pending online drain, held by a signal whose owner stopped", () => {
  // Nothing lowers the signal until its owner runs again, so retrying the
  // unit would only repeat the hold until an outer deadline: it is set aside
  // for the run, named, and the units after it still build.
  test("sets the unit aside for the run, naming the signal and its owner", async () => {
    const result = await drain(
      [ran("a", HELD_BY_BACKLOG), ran("b", COMPLETE), IDLE],
      [OWNER_STOPPED],
    );
    expect(result.units).toBe(2);
    expect(result.ownerReads).toEqual([HELD_BY_BACKLOG]);
    expect(result.blocked).toEqual([
      { step: step("a"), outcome: OWNER_STOPPED },
    ]);
    expect(result.skips).toEqual([[], ["repair:a"], ["repair:a"]]);
    // No held retry: the drain ends once the rest are built.
    expect(result.sleeps).not.toContain(PENDING_ONLINE_HELD_RETRY_MS);
  });

  test("keeps a unit whose owner runs held, and retries it", async () => {
    const result = await drain(
      [
        ran("a", HELD_BY_BACKLOG),
        IDLE,
        ran("a", HELD_BY_BACKLOG),
        IDLE,
        ran("a", COMPLETE),
        IDLE,
      ],
      [undefined, undefined],
    );
    expect(result.blocked).toEqual([]);
    expect(result.ownerReads).toHaveLength(2);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });

  // An owner that stops while a unit waits is found on the unit's next hold.
  test("sets a retried unit aside once its owner stops", async () => {
    const result = await drain(
      [ran("a", HELD_BY_BACKLOG), IDLE, ran("a", HELD_BY_BACKLOG), IDLE],
      [undefined, OWNER_STOPPED],
    );
    expect(result.blocked).toEqual([
      { step: step("a"), outcome: OWNER_STOPPED },
    ]);
    expect(result.sleeps).toEqual([
      PENDING_ONLINE_YIELD_MS,
      PENDING_ONLINE_HELD_RETRY_MS,
      PENDING_ONLINE_YIELD_MS,
    ]);
  });
});
