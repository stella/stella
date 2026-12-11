import {
  assert,
  type Choice,
  choice,
  expect,
  host,
  test,
} from "@anomaly/tear/mbt";
import { Result } from "better-result";

import type { HealthConfig, VerdictKind } from "@stll/db-load-gate/health";

import {
  type ChunkGovernor,
  type ChunkGovernorHold,
  createChunkGovernor,
} from "./chunk-governor";

const MIN_SIZE = 10;
const INITIAL_SIZE = 100;
const HOLD_BACKOFF_MS = 100;
const HOLD_BACKOFF_CAP_MS = 400;
const MAX_HELD_MS = 1000;

const TEST_HEALTH_CONFIG = {
  startFloor: 70,
  hardFloor: 40,
  maxStalenessMs: 15 * 60_000,
  readTimeoutMs: 5000,
  longTxMaxAgeMs: 5 * 60_000,
  busyWindows: [],
  targetDurationMs: 100,
  batchStatementTimeoutMs: 60_000,
  batchLockTimeoutMs: 1000,
  minSize: MIN_SIZE,
  maxSize: INITIAL_SIZE,
  minSleepMs: 10,
  maxSleepMs: 500,
  stableBatchesBeforeGrow: 3,
  holdBackoffMs: HOLD_BACKOFF_MS,
  holdBackoffCapMs: HOLD_BACKOFF_CAP_MS,
  maxHeldMs: MAX_HELD_MS,
} as const satisfies HealthConfig;

type GovernorHarness = {
  now: number;
  nextVerdict: VerdictKind;
  controller: AbortController;
  governor: ChunkGovernor;
  admitted: boolean;
  stopped: boolean;
  aborted: boolean;
  lastSize: number | null;
  lastSleepMs: number | null;
  holds: { holdCount: number; heldMs: number; holdMs: number }[];
};

type Act =
  | { op: "setVerdict"; verdict: VerdictKind }
  | { op: "recheck" }
  | { op: "admit" }
  | { op: "commit"; gateHoldMs: number }
  | { op: "refuse" }
  | { op: "tick"; delta: number }
  | { op: "abort" };

type Reply = { op: Act["op"]; result: string };

type Snap = {
  now: number;
  admitted: boolean;
  stopped: boolean;
  aborted: boolean;
  lastSize: number | null;
  lastSleepMs: number | null;
  holds: { holdCount: number; heldMs: number; holdMs: number }[];
};

const governorHost = host<GovernorHarness, Act, Reply, Snap>({
  open: () => {
    const controller = new AbortController();
    const holds: { holdCount: number; heldMs: number; holdMs: number }[] = [];
    let now = 0;
    let nextVerdict: VerdictKind = "normal";
    const governor = createChunkGovernor({
      governor: {
        readVerdict: async () =>
          await Promise.resolve({ kind: nextVerdict, signals: [] }),
        config: TEST_HEALTH_CONFIG,
        clock: () => now,
        sleep: async (ms) => {
          now += ms;
          await Promise.resolve();
        },
      },
      initialSize: INITIAL_SIZE,
      minSize: MIN_SIZE,
      signal: controller.signal,
      onHold: (hold: ChunkGovernorHold) => {
        holds.push({
          holdCount: hold.holdCount,
          heldMs: hold.heldMs,
          holdMs: hold.holdMs,
        });
      },
    });
    return {
      get now() {
        return now;
      },
      set now(value: number) {
        now = value;
      },
      get nextVerdict() {
        return nextVerdict;
      },
      set nextVerdict(value: VerdictKind) {
        nextVerdict = value;
      },
      controller,
      governor,
      admitted: false,
      stopped: false,
      aborted: false,
      lastSize: null,
      lastSleepMs: null,
      holds,
    };
  },
  act: async (h, a) => {
    if (a.op === "setVerdict") {
      h.nextVerdict = a.verdict;
      return { op: "setVerdict", result: a.verdict };
    }
    if (a.op === "tick") {
      h.now += a.delta;
      return { op: "tick", result: String(h.now) };
    }
    if (a.op === "abort") {
      h.controller.abort("cancelled");
      return { op: "abort", result: "aborted" };
    }
    if (a.op === "recheck") {
      const res = await h.governor.recheck();
      if (res.type === "run") {
        h.admitted = true;
        h.lastSize = res.size;
        h.lastSleepMs = res.sleepMs;
      } else if (res.type === "stopped") {
        h.admitted = false;
        h.stopped = true;
      } else {
        h.admitted = false;
      }
      return { op: "recheck", result: res.type };
    }
    if (a.op === "admit") {
      const outcome = await Result.tryPromise({
        try: async () => await h.governor.admit(),
        catch: (cause) => cause,
      });
      if (Result.isError(outcome)) {
        assert(
          h.controller.signal.aborted,
          "admit-error-only-when-aborted",
          `admit() failed without abort: ${String(outcome.error)}`,
        );
        h.admitted = false;
        h.aborted = true;
        return { op: "admit", result: "aborted" };
      }
      const res = outcome.value;
      if (res.type === "run") {
        h.admitted = true;
        h.lastSize = res.size;
        h.lastSleepMs = res.sleepMs;
      } else {
        h.admitted = false;
        h.stopped = true;
      }
      return { op: "admit", result: res.type };
    }
    if (a.op === "commit") {
      h.governor.committed(a.gateHoldMs);
      h.admitted = false;
      return { op: "commit", result: "ok" };
    }
    h.governor.refused();
    h.admitted = false;
    return { op: "refuse", result: "ok" };
  },
  observe: (h) => ({
    now: h.now,
    admitted: h.admitted,
    stopped: h.stopped,
    aborted: h.aborted,
    lastSize: h.lastSize,
    lastSleepMs: h.lastSleepMs,
    holds: [...h.holds],
  }),
});

export default test<
  Act,
  Record<string, never>,
  { governor: typeof governorHost }
>({
  id: "chunk-governor",
  maxSteps: 16,
  hosts: { governor: governorHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.governor;
    const out: Choice<Act>[] = [
      choice<Act>({ op: "setVerdict", verdict: "normal" }, 3),
      choice<Act>({ op: "setVerdict", verdict: "degraded" }, 2),
      choice<Act>({ op: "setVerdict", verdict: "stop" }, 2),
      choice<Act>({ op: "setVerdict", verdict: "unknown" }, 1),
      choice<Act>({ op: "tick", delta: 150 }, 2),
      choice<Act>({ op: "recheck" }, 3),
      choice<Act>({ op: "admit" }, 2),
    ];
    if (snap.admitted) {
      out.push(choice<Act>({ op: "commit", gateHoldMs: 50 }, 3));
      out.push(choice<Act>({ op: "commit", gateHoldMs: 300 }, 2));
      out.push(choice<Act>({ op: "refuse" }, 2));
    }
    if (!snap.aborted) {
      out.push(choice<Act>({ op: "abort" }, 1));
    }
    return out;
  },
  act(w, a) {
    w.hosts.governor.send(a);
  },
  check(w) {
    const snap = w.snapshots.governor;
    if (snap.lastSize !== null) {
      assert(
        snap.lastSize >= MIN_SIZE && snap.lastSize <= INITIAL_SIZE,
        "size-within-bounds",
        `admitted size ${snap.lastSize} outside [${MIN_SIZE}, ${INITIAL_SIZE}]`,
      );
    }
    if (snap.lastSleepMs !== null) {
      assert(
        snap.lastSleepMs >= 0 && snap.lastSleepMs <= 500,
        "sleep-within-bounds",
        `admitted sleepMs ${snap.lastSleepMs} outside [0, 500]`,
      );
    }
    for (const hold of snap.holds) {
      expect(hold.holdCount >= 1, "positive-hold-count").toEqual(true);
      assert(
        hold.heldMs >= 0 && hold.heldMs < MAX_HELD_MS,
        "held-below-max",
        `emitted hold at heldMs=${hold.heldMs} >= ${MAX_HELD_MS}`,
      );
      assert(
        hold.holdMs >= 0 && hold.holdMs <= HOLD_BACKOFF_CAP_MS,
        "hold-backoff-bounded",
        `holdMs ${hold.holdMs} exceeded cap ${HOLD_BACKOFF_CAP_MS}`,
      );
    }
  },
});
