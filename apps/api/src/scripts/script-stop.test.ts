import { expect, test } from "bun:test";

import {
  type BackfillWaitRecord,
  runBackfillPass,
} from "@stll/db-load-gate/backfill-pass";
import { defaultConfig, type Verdict } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin } from "@stll/test-kit";

import { admitScriptPage } from "@/api/db/backfill-runtime";
import { openScriptStop } from "@/api/scripts/script-stop";

const healthOf = (kind: Verdict["kind"], onRead: () => void = () => {}) => ({
  readVerdict: async () => {
    onRead();
    return await Promise.resolve({ kind, signals: [] });
  },
  settle: async () => await Promise.resolve(),
});

/** The process as `openScriptStop` listens to it. */
const signalTarget = () => {
  const listeners: (() => void)[] = [];
  return {
    once: (_signal: "SIGTERM", listener: () => void) => {
      listeners.push(listener);
    },
    terminate: () => {
      for (const listener of listeners.splice(0)) {
        listener();
      }
    },
  };
};

const isStop = expect.objectContaining({
  name: "AbortError",
  message: "The task was stopped",
});

test("SIGTERM ends a held page's wait, and the cleanup after the pass runs", async () => {
  const target = signalTarget();
  const stop = openScriptStop(target);
  const waits: BackfillWaitRecord[] = [];
  let closed = false;
  const script = async () => {
    try {
      const pass = await runBackfillPass({
        step: async () => {
          const { sleepMs } = await admitScriptPage({
            health: healthOf("stop"),
            config: defaultConfig,
            clock: () => 1_000_000,
            signal: stop.signal,
          });
          return { done: true, sleepMs, value: null };
        },
        clock: () => 1_000_000,
        sleep: async (milliseconds) => {
          const wait = stop.sleep(milliseconds);
          // The wait stands by the time the signal comes.
          target.terminate();
          await wait;
        },
        log: (record) => {
          waits.push(record);
        },
      });
      if (pass.isErr()) {
        throw pass.error;
      }
    } finally {
      closed = true;
    }
  };
  expect(
    await settledWithin(rejectionOf(script()), {
      description: "the held page's wait ends with the signal",
    }),
  ).toEqual(isStop);
  expect(waits).toEqual([
    expect.objectContaining({
      action: "wait",
      reason: "hold",
      sleepMs: defaultConfig.holdBackoffMs,
    }),
  ]);
  expect(closed).toBe(true);
});

test("a stopped script admits no further page, before or after its verdict", async () => {
  for (const when of ["before", "during"] as const) {
    const target = signalTarget();
    const { signal } = openScriptStop(target);
    let read = 0;
    if (when === "before") {
      target.terminate();
    }
    const admission = admitScriptPage({
      health: healthOf("normal", () => {
        read += 1;
        target.terminate();
      }),
      config: defaultConfig,
      clock: () => 1_000_000,
      signal,
    });
    // db-await-in-loop: no database, each moment is one case
    expect(await rejectionOf(admission)).toEqual(isStop);
    expect(read).toBe(when === "before" ? 0 : 1);
  }
});
