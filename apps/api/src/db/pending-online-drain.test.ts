import { describe, expect, test } from "bun:test";

import type { PendingOnlineUnitOwnerStopped } from "./admission-signal-owners";
import type {
  PendingOnlineUnitHeld,
  PendingOnlineUnitOutcome,
} from "./online-migrations";
import {
  drainPendingOnlineUnits,
  PENDING_ONLINE_HELD_RETRY_MS,
  PENDING_ONLINE_RETRY_MS,
  PENDING_ONLINE_YIELD_MS,
} from "./pending-online-drain";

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
  const { units, blocked } = await drainPendingOnlineUnits({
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
      await Promise.resolve();
    },
    emit: () => undefined,
    ownerStopped: async (held) => {
      ownerReads.push(held);
      return await Promise.resolve(owners.shift());
    },
  });
  return { units, blocked, sleeps, skips, ownerReads };
};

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

  test("waits a deferred build's delay", async () => {
    const result = await drain([
      ran("a", { type: "deferred", step: "a", retryAfterMs: 60_000 }),
      ran("a", COMPLETE),
      IDLE,
    ]);
    expect(result.sleeps).toEqual([60_000, PENDING_ONLINE_YIELD_MS]);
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
          type: "waits_for_repair",
          repair: "a",
          reason:
            "not built: it needs the repair a first; resolve what that repair reports, then run the drain again",
        },
      },
    ]);
  });

  const waiting = {
    type: "waiting",
    step: { ...index, name: "also_needs_a" },
    repair: step("a"),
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
      outcome: { type: "waits_for_repair", repair: "a" },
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
