import { expect, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";
import type { Verdict } from "@stll/db-load-gate/health";

import { createReconciliationLoadGovernor } from "@/api/handlers/case-law/ingestion/reconciliation-owed-governor";

const verdictOf = (kind: Verdict["kind"]): Verdict => ({ kind, signals: [] });

test("a healthy database runs the next owed batch after the governor's gap", async () => {
  const { admitOwedBatch } = createReconciliationLoadGovernor({
    readVerdict: async () => await Promise.resolve(verdictOf("normal")),
    config: defaultConfig,
    clock: () => 0,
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

test("a hold's start belongs to that one hold: a hold that lapses without a run lends it to no later hold", async () => {
  const start = 1_000_000;
  let nowMs = start;
  let verdict: Verdict["kind"] = "stop";
  const { listingAdmission, admitOwedBatch } = createReconciliationLoadGovernor(
    {
      readVerdict: async () => await Promise.resolve(verdictOf(verdict)),
      config: defaultConfig,
      clock: () => nowMs,
    },
  );
  expect(listingAdmission.holdStartedAt(nowMs)).toBeNull();
  expect(await admitOwedBatch({ lastBatchMs: null })).toEqual({
    type: "hold",
  });
  expect(listingAdmission.holdStartedAt(nowMs)).toBe(start);
  // Within the hold every question keeps its start.
  nowMs += 1000;
  expect(await listingAdmission.admit()).toBe("hold");
  expect(listingAdmission.holdStartedAt(nowMs)).toBe(start);
  // The hold lapses; twenty-five minutes later, with no run verdict in
  // between, the next hold starts then.
  while (listingAdmission.holding(nowMs)) {
    nowMs += 1000;
  }
  expect(listingAdmission.holdStartedAt(nowMs)).toBeNull();
  nowMs += 25 * 60_000;
  expect(await listingAdmission.admit()).toBe("hold");
  expect(listingAdmission.holdStartedAt(nowMs)).toBe(nowMs);
  // A run verdict ends a hold; the next starts afresh too.
  while (listingAdmission.holding(nowMs)) {
    nowMs += 1000;
  }
  verdict = "normal";
  expect(await listingAdmission.admit()).toBe("run");
  expect(listingAdmission.holdStartedAt(nowMs)).toBeNull();
  verdict = "stop";
  nowMs += 60_000;
  expect(await listingAdmission.admit()).toBe("hold");
  expect(listingAdmission.holdStartedAt(nowMs)).toBe(nowMs);
});

test("a fresh governor reads the verdict before an expiry sweep and learns of a hold in force; a held one reads nothing more", async () => {
  let reads = 0;
  const { listingAdmission } = createReconciliationLoadGovernor({
    readVerdict: async () => {
      reads += 1;
      return await Promise.resolve(verdictOf("stop"));
    },
    config: defaultConfig,
    clock: () => 1_000_000,
  });
  expect(await listingAdmission.expiryHolds()).toEqual({
    holdStartedAt: new Date(1_000_000),
  });
  expect(reads).toBe(1);
  expect(await listingAdmission.expiryHolds()).toEqual({
    holdStartedAt: new Date(1_000_000),
  });
  expect(reads).toBe(1);
});
