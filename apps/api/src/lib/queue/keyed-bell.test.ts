import { describe, expect, test } from "bun:test";

import { createLocalKeyedBell } from "@/api/lib/queue/keyed-bell";

const LONG_MS = 60_000;

describe("a keyed bell", () => {
  test("wakes a reader of any of its keys", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1", "run-2"]);
    const woken = listener.wait({
      timeoutMs: LONG_MS,
      signal: new AbortController().signal,
    });
    bell.ring("run-2");
    await woken;
    listener.close();
  });

  test("keeps a ring that lands between two waits", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    bell.ring("run-1");
    // The ring is delivered on the next microtask; the wait then sees it.
    await Promise.resolve();
    await listener.wait({
      timeoutMs: LONG_MS,
      signal: new AbortController().signal,
    });
    listener.close();
  });

  test("ignores rings of other keys until its bound", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    let woken = false;
    const waiting = (async () => {
      await listener.wait({
        // timeout under test
        timeoutMs: 20,
        signal: new AbortController().signal,
      });
      woken = true;
    })();
    bell.ring("run-9");
    await Promise.resolve();
    await Promise.resolve();
    expect(woken).toBe(false);
    await waiting;
    expect(woken).toBe(true);
    listener.close();
  });

  test("stops waiting when its signal aborts", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    const controller = new AbortController();
    const waiting = listener.wait({
      timeoutMs: LONG_MS,
      signal: controller.signal,
    });
    controller.abort();
    await waiting;
    listener.close();
  });
});
