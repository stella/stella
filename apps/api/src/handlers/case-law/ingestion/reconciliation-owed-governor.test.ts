import { expect, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";
import type { Verdict } from "@stll/db-load-gate/health";

import { createReconciliationLoadGovernor } from "@/api/handlers/case-law/ingestion/reconciliation-owed-governor";

const verdictOf = (kind: Verdict["kind"]): Verdict => ({ kind, signals: [] });
/** The runner's longest idle sleep between two turns of a source. */
const PLANNING_STEP_MS = 15 * 60_000;

test("a healthy database runs the next owed batch after the governor's gap", async () => {
  const { admitOwedBatch } = createReconciliationLoadGovernor({
    readVerdict: async () => await Promise.resolve(verdictOf("normal")),
    config: defaultConfig,
    clock: () => 0,
    planningStepMs: PLANNING_STEP_MS,
  });
  const first = await admitOwedBatch({ lastBatchMs: null });
  expect(first.type).toBe("run");
  const second = await admitOwedBatch({ lastBatchMs: 10 });
  expect(second).toMatchObject({ type: "run" });
  expect(second.type === "run" && second.gapMs >= 0).toBe(true);
});

test("a stopped database holds the next owed batch", async () => {
  const { admitOwedBatch } = createReconciliationLoadGovernor({
    readVerdict: async () => await Promise.resolve(verdictOf("stop")),
    config: defaultConfig,
    clock: () => 0,
    planningStepMs: PLANNING_STEP_MS,
  });
  expect(await admitOwedBatch({ lastBatchMs: null })).toEqual({
    type: "hold",
  });
});

test("a hold is answered from memory until it ends, and each hold in a row lasts longer up to the cap", async () => {
  let nowMs = 1_000_000;
  let reads = 0;
  let verdict: Verdict["kind"] = "stop";
  const { listingAdmission, admitOwedBatch } = createReconciliationLoadGovernor(
    {
      readVerdict: async () => {
        reads += 1;
        return await Promise.resolve(verdictOf(verdict));
      },
      config: defaultConfig,
      clock: () => nowMs,
      planningStepMs: PLANNING_STEP_MS,
    },
  );
  expect(await listingAdmission.admit()).toBe("hold");
  expect(reads).toBe(1);
  const holds: number[] = [];
  let start = nowMs;
  for (let round = 0; round < 12; round += 1) {
    // Asked every rotation while held: no verdict is read.
    for (let step = 0; step < 5 && listingAdmission.holding(nowMs); step += 1) {
      // db-await-in-loop: rotations of one held source, in order
      expect(await listingAdmission.admit()).toBe("hold");
      // db-await-in-loop: rotations of one held source, in order
      expect(await admitOwedBatch({ lastBatchMs: null })).toEqual({
        type: "hold",
      });
      nowMs += 1000;
    }
    expect(reads).toBe(round + 1);
    while (listingAdmission.holding(nowMs)) {
      nowMs += 1000;
    }
    holds.push(nowMs - start);
    start = nowMs;
    // db-await-in-loop: the next question after the hold's end reads once
    expect(await listingAdmission.admit()).toBe("hold");
  }
  for (const [index, held] of holds.entries()) {
    expect(held).toBeLessThanOrEqual(defaultConfig.holdBackoffCapMs + 1000);
    if (index > 0) {
      expect(held).toBeGreaterThanOrEqual(
        Math.min(holds[index - 1] ?? 0, defaultConfig.holdBackoffCapMs),
      );
    }
  }
  verdict = "normal";
  while (listingAdmission.holding(nowMs)) {
    nowMs += 1000;
  }
  expect(await listingAdmission.admit()).toBe("run");
});

test("a held walk's grace is the configured hold cap plus one planning step", () => {
  for (const holdBackoffCapMs of [60_000, defaultConfig.holdBackoffCapMs]) {
    const { listingAdmission } = createReconciliationLoadGovernor({
      readVerdict: async () => await Promise.resolve(verdictOf("stop")),
      config: { ...defaultConfig, holdBackoffCapMs },
      clock: () => 0,
      planningStepMs: PLANNING_STEP_MS,
    });
    expect(listingAdmission.holdGraceMs).toBe(
      holdBackoffCapMs + PLANNING_STEP_MS,
    );
  }
});
