import { expect, spyOn, test } from "bun:test";

import { sleepUntilAborted } from "./sleep-until-aborted";

test("an abort ends the wait early, resolves and releases the timer and listener", async () => {
  const controller = new AbortController();
  const remove = spyOn(controller.signal, "removeEventListener");
  const clear = spyOn(globalThis, "clearTimeout");
  try {
    const outcome = sleepUntilAborted(60_000, controller.signal).then(
      () => "settled",
    );
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe(
      "pending",
    );
    controller.abort(new Error("stopped"));
    expect(await outcome).toBe("settled");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  } finally {
    remove.mockRestore();
    clear.mockRestore();
  }
});

test("an already aborted signal resolves without arming a timer", async () => {
  const controller = new AbortController();
  controller.abort();
  const timer = spyOn(globalThis, "setTimeout");
  try {
    await sleepUntilAborted(60_000, controller.signal);
    expect(timer).not.toHaveBeenCalled();
  } finally {
    timer.mockRestore();
  }
});

test("the delay elapsing resolves and removes the listener without aborting", async () => {
  const controller = new AbortController();
  const remove = spyOn(controller.signal, "removeEventListener");
  try {
    await sleepUntilAborted(0, controller.signal);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(false);
  } finally {
    remove.mockRestore();
  }
});
