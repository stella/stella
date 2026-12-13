import { describe, expect, test } from "bun:test";

import {
  fenceTransactions,
  runTransactionAfter,
  runTransactionIfAfter,
} from "@/api/lib/db/fenced-transaction";
import type { TransactionRunner } from "@/api/lib/db/fenced-transaction";

type Recorder = { order: string[] };

const openRecorder: TransactionRunner<Recorder> = async (run) => {
  const tx: Recorder = { order: ["begin"] };
  const value = await run(tx);
  tx.order.push("commit");
  return value;
};

/** `depth` fences around one runner; the innermost is `fence 0`. */
const fencedTimes = (depth: number): TransactionRunner<Recorder> => {
  let runner = openRecorder;
  for (let index = 0; index < depth; index++) {
    runner = fenceTransactions({
      open: runner,
      enter: async ({ order }) => {
        order.push(`fence ${index}`);
        await Promise.resolve();
      },
    });
  }
  return runner;
};

const fences = (depth: number) =>
  Array.from({ length: depth }, (_, index) => `fence ${index}`);

describe.each([0, 1, 2, 3])("a runner under %i fences", (depth) => {
  test("enters every fence, innermost first, before plain work", async () => {
    const order = await fencedTimes(depth)(async (tx) => {
      tx.order.push("work");
      return await Promise.resolve(tx.order);
    });
    expect(order).toEqual(["begin", ...fences(depth), "work", "commit"]);
  });

  test("takes the earlier locks before any fence, in the same transaction", async () => {
    const order = await runTransactionAfter(
      fencedTimes(depth),
      async (tx) => {
        tx.order.push("earlier lock");
        await Promise.resolve();
      },
      async (tx) => {
        tx.order.push("work");
        return await Promise.resolve(tx.order);
      },
    );
    expect(order).toEqual([
      "begin",
      "earlier lock",
      ...fences(depth),
      "work",
      "commit",
    ]);
  });

  test.each([true, false])(
    "enters no fence unless the earlier lock is granted: %s",
    async (granted) => {
      let order: string[] = [];
      const value = await runTransactionIfAfter(
        fencedTimes(depth),
        async (tx) => {
          tx.order.push("earlier lock");
          order = tx.order;
          return await Promise.resolve(granted);
        },
        async (tx) => {
          tx.order.push("work");
          return await Promise.resolve("written");
        },
      );
      expect(value).toBe(granted ? "written" : null);
      expect(order).toEqual([
        "begin",
        "earlier lock",
        ...(granted ? [...fences(depth), "work"] : []),
        "commit",
      ]);
    },
  );
});
