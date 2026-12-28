import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { nextMacrotask } from "./event-loop";
import { createTurns } from "./turns";

describe("tasks run in turns", () => {
  test("one at a time, in the order given", async () => {
    const inTurn = createTurns();
    const first = Promise.withResolvers<string>();
    const events: string[] = [];
    const task = async (name: string, work: () => Promise<string>) =>
      await inTurn(async () => {
        events.push(`${name} starts`);
        const value = await work();
        events.push(`${name} ends`);
        return value;
      });

    const results = Promise.all([
      task("first", async () => await first.promise),
      task("second", async () => await Promise.resolve("b")),
    ]);
    await nextMacrotask();
    expect(events).toEqual(["first starts"]);

    first.resolve("a");
    expect(await results).toEqual(["a", "b"]);
    expect(events).toEqual([
      "first starts",
      "first ends",
      "second starts",
      "second ends",
    ]);
  });

  test("a task given while the line is handed on waits behind those in it", async () => {
    const inTurn = createTurns();
    const order: string[] = [];
    const late = Promise.withResolvers<undefined>();
    const first = inTurn(async () => await Promise.resolve("first"));
    const second = inTurn(async () => {
      order.push("second");
      await late.promise;
      order.push("second ends");
    });
    const third = first.then(
      async () =>
        await inTurn(async () => {
          order.push("third");
          await Promise.resolve();
        }),
    );
    await nextMacrotask();
    late.resolve(undefined);

    await Promise.all([second, third]);
    expect(order).toEqual(["second", "second ends", "third"]);
  });

  test("a task that fails lets the next one run", async () => {
    const inTurn = createTurns();
    const failure = new TypeError("failed");
    const failed = rejectionOf(
      inTurn(async () => await Promise.reject(failure)),
    );
    const next = inTurn(async () => await Promise.resolve("next"));

    expect(await failed).toBe(failure);
    expect(await next).toBe("next");
  });
});
