import { expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";
import {
  defaultConfig,
  type Verdict,
  type VerdictKind,
} from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";

import { LoadIndicatorsDeniedError } from "@/api/db/indicator-query";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import {
  CASE_LAW_TURN_MAX_HELD_MS,
  type CaseLawReadHold,
  createCaseLawReadBrake,
} from "@/api/lib/case-law/read-brake";

const verdictOf = (kind: VerdictKind): Verdict => ({
  kind,
  signals: [
    {
      indicator: "ebs_balance",
      kind,
      value: null,
      threshold: null,
      observedAt: null,
      reason: `the balance is ${kind}`,
    },
  ],
});

type BrakeOptions = Parameters<typeof createCaseLawReadBrake>[0];

/** A brake on a clock that only its own waits and the reads move. */
const harness = (
  reads: BrakeOptions["reads"],
  kindAt: (now: number) => VerdictKind,
  overrides: Partial<BrakeOptions> = {},
) => {
  const state = { now: 0, asked: 0 };
  const waits: number[] = [];
  const holds: CaseLawReadHold[] = [];
  const ended: Error[] = [];
  const brake = createCaseLawReadBrake({
    reads,
    readVerdict: async () => {
      state.asked += 1;
      return await Promise.resolve(verdictOf(kindAt(state.now)));
    },
    config: defaultConfig,
    clock: () => state.now,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      state.now += milliseconds;
      await Promise.resolve();
    },
    onHold: (hold) => {
      holds.push(hold);
    },
    onEnded: (refusal) => {
      ended.push(refusal);
    },
    ...overrides,
  });
  const read = async (takesMs = 0) =>
    await brake(async () => {
      state.now += takesMs;
      return await Promise.resolve(state.now);
    });
  return { brake, read, state, waits, holds, ended };
};

test("a refused load reading ends the session at once; a missing one holds it", async () => {
  const denied = new LoadIndicatorsDeniedError({
    message: "permission denied for function load",
    failureCause: "execute_denied",
    cause: null,
  });
  const refused = harness("paged", () => "normal", {
    readVerdict: async () => await Promise.reject(denied),
  });
  expect(await rejectionOf(refused.read())).toBe(denied);
  expect(await rejectionOf(refused.read())).toBe(denied);
  expect(refused.waits).toEqual([]);
  expect(refused.holds).toEqual([]);
  expect(refused.ended).toEqual([denied]);

  const missing = harness("paged", (now) =>
    now < 20_000 ? "unknown" : "normal",
  );
  await missing.read();
  expect(missing.holds.length).toBeGreaterThan(0);
  expect(missing.ended).toEqual([]);
});

test("each way of reading runs on its own verdicts and waits out the others", async () => {
  const runs = {
    paged: ["normal"],
    "write-paced": ["normal"],
    "whole-table": ["normal"],
    interactive: ["normal", "degraded"],
  } as const;
  for (const reads of [
    "paged",
    "write-paced",
    "whole-table",
    "interactive",
  ] as const) {
    for (const kind of ["normal", "degraded", "stop", "unknown"] as const) {
      // Held for the first 20 s, then normal.
      const { read, waits } = harness(reads, (now) =>
        now < 20_000 ? kind : "normal",
      );
      const startedAt = await read();
      const isAdmitted = runs[reads].some((admitted) => admitted === kind);
      expect({ reads, kind, waited: waits.length > 0 }).toEqual({
        reads,
        kind,
        waited: !isAdmitted,
      });
      if (!isAdmitted) {
        expect(startedAt).toBeGreaterThanOrEqual(20_000);
      }
    }
  }
});

test("an interactive read held for a minute ends with the reason and opens no transaction", async () => {
  const { brake, read, state, holds, ended } = harness(
    "interactive",
    () => "stop",
  );
  let opened = false;
  const held = await rejectionOf(
    brake(async () => {
      opened = true;
      await Promise.resolve();
    }),
  );
  expect(held).toMatchObject({
    _tag: "CaseLawReadHeldError",
    heldMs: 60_000,
    message: expect.stringContaining("ebs_balance stop: the balance is stop"),
  });
  expect(opened).toBe(false);
  expect(state.now).toBe(60_000);
  // A caller that swallowed the failure gets it again, without another wait.
  const { asked } = state;
  expect(await rejectionOf(read())).toBe(held);
  expect(state).toEqual({ now: 60_000, asked });
  expect(ended).toHaveLength(1);
  expect(held).toBe(ended.at(0));
  expect(holds).not.toBeEmpty();
});

test("a walk waits as long as the governor allows, asking less and less often", async () => {
  const { read, state, waits } = harness("paged", () => "unknown");
  expect(await rejectionOf(read())).toMatchObject({
    _tag: "CaseLawReadHeldError",
  });
  expect(state.now).toBe(defaultConfig.maxHeldMs);
  expect(waits.slice(0, 3)).toEqual([30_000, 60_000, 120_000]);
  expect(Math.max(...waits)).toBeLessThanOrEqual(
    defaultConfig.holdBackoffCapMs,
  );
});

test("the reads of a turn share five minutes of waiting", async () => {
  let calmFrom = 3 * 60_000;
  const { read, state, ended } = harness("turn", (now) =>
    now >= calmFrom ? "normal" : "stop",
  );
  await read(60_000);
  const startedAt = state.now;
  expect(startedAt).toBeGreaterThanOrEqual(4 * 60_000);
  calmFrom = Number.POSITIVE_INFINITY;
  const held = await rejectionOf(read());
  expect(held).toMatchObject({
    _tag: "CaseLawReadHeldError",
    heldMs: CASE_LAW_TURN_MAX_HELD_MS,
  });
  // Not five more minutes: what the first read waited counts.
  expect(state.now - startedAt).toBeLessThanOrEqual(2 * 60_000);
  expect(ended).toHaveLength(1);
  expect(held).toBe(ended.at(0));
  // The turn is over, whatever the verdict says now.
  calmFrom = 0;
  expect(await rejectionOf(read())).toBe(held);
});

test("a held turn ends well inside the 45 minutes a worker gives it", () => {
  expect(CASE_LAW_TURN_MAX_HELD_MS).toBeLessThanOrEqual((45 * 60_000) / 3);
});

test("a walk rests as long as its page took; other reads do not", async () => {
  for (const [reads, tookMs, pauses] of [
    ["paged", 2000, [2000]],
    ["paged", 1, [100]],
    ["paged", 50_000, [30_000]],
    ["interactive", 2000, []],
    ["whole-table", 2000, []],
    ["write-paced", 2000, []],
  ] as const) {
    const { read, waits } = harness(reads, () => "normal");
    await read(tookMs);
    // The rest comes before the next page, so a walk's last one ends at once.
    expect(waits).toEqual([]);
    await read();
    expect(waits).toEqual([...pauses]);
  }
});

test("a hold inside a writing run names the lane that waits with it", async () => {
  for (const [reads, keepsLane] of [
    ["write-paced", "case_law/maintenance"],
    ["paged", null],
  ] as const) {
    const { read, holds } = harness(reads, (now) =>
      now < 90_000 ? "stop" : "normal",
    );
    await read();
    expect(holds.map((hold) => hold.keepsLane)).toEqual([keepsLane, keepsLane]);
  }
});

test("one verdict answers for the reads of the next five seconds", async () => {
  const { read, state } = harness("interactive", () => "normal");
  await read(2000);
  await read(2999);
  expect(state.asked).toBe(1);
  await read(1);
  await read();
  expect(state.asked).toBe(2);
});

test("reads started together run one at a time, and a failed one ends only itself", async () => {
  const { brake } = harness("interactive", () => "normal");
  let open = 0;
  let most = 0;
  const failure = new TypeError("the second read fails");
  const settled = await Promise.allSettled(
    [0, 1, 2, 3].map(
      async (index) =>
        await brake(async () => {
          open += 1;
          most = Math.max(most, open);
          await nextMacrotask();
          open -= 1;
          if (index === 1) {
            throw failure;
          }
          return index;
        }),
    ),
  );
  expect(most).toBe(1);
  expect(settled).toEqual([
    { status: "fulfilled", value: 0 },
    { status: "rejected", reason: failure },
    { status: "fulfilled", value: 2 },
    { status: "fulfilled", value: 3 },
  ]);
});

test("a transaction inside another is refused instead of waiting for its parent", async () => {
  const { brake, read } = harness("paged", () => "normal");
  const nested = brake(async () => await brake(async () => await read()));
  expect(await rejectionOf(nested)).toMatchObject({
    message: expect.stringContaining("one transaction at a time"),
  });
  // The session goes on after it.
  await read();
  // Another session's transaction does not hide this one's.
  const other = harness("paged", () => "normal");
  const through = brake(
    async () => await other.brake(async () => await read()),
  );
  expect(await rejectionOf(through)).toMatchObject({
    message: expect.stringContaining("one transaction at a time"),
  });
});

test("work of the process started inside a transaction waits its turn", async () => {
  const { brake } = harness("interactive", () => "normal");
  const order: string[] = [];
  const later = await brake(async () => {
    const started = runInProcessScope(async () => {
      await brake(async () => {
        order.push("started inside");
        await Promise.resolve();
      });
    });
    await nextMacrotask();
    order.push("transaction ends");
    return { started };
  });
  await later.started;
  expect(order).toEqual(["transaction ends", "started inside"]);
});

test("a stopped wait ends the read and asks for no further verdict", async () => {
  const stop = new DOMException("The task was stopped", "AbortError");
  const { read, state } = harness("paged", () => "stop", {
    sleep: async () => await Promise.reject(stop),
  });
  expect(await rejectionOf(read())).toBe(stop);
  expect(state.asked).toBe(1);
});
