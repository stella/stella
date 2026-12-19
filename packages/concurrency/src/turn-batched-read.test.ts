import { TaggedError } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { nextMacrotask } from "./event-loop";
import { createTurnBatchedRead } from "./turn-batched-read";

class BatchReadFailedError extends TaggedError("BatchReadFailedError")<{
  message: string;
}> {}

const REQUESTS = 5;

const keysOf = (index: number) =>
  new Map([
    [`own-${index}`, index],
    ["shared", -1],
  ]);

test("requests made in one turn share one read of every key they name", async () => {
  const batched = createTurnBatchedRead<number, ReadonlyMap<string, number>>();
  const reads: string[][] = [];
  const read = async (items: ReadonlyMap<string, number>) => {
    reads.push([...items.keys()]);
    return await Promise.resolve(new Map(items));
  };

  const answers = await Promise.all(
    Array.from(
      { length: REQUESTS },
      async (_unused, index) =>
        await batched({ scope: "filters", items: keysOf(index), read }),
    ),
  );

  expect(reads).toEqual([
    ["own-0", "shared", "own-1", "own-2", "own-3", "own-4"],
  ]);
  for (const [index, answer] of answers.entries()) {
    expect(answer.get(`own-${index}`)).toBe(index);
    expect(answer.get("shared")).toBe(-1);
  }
});

test("a failed read fails every request of its batch with the same error", async () => {
  const batched = createTurnBatchedRead<number, number>();
  let reads = 0;
  const failure = new BatchReadFailedError({ message: "read failed" });
  const read = async () => {
    reads += 1;
    return await Promise.reject(failure);
  };

  const errors = await Promise.all(
    Array.from(
      { length: REQUESTS },
      async (_unused, index) =>
        await rejectionOf(
          batched({ scope: "filters", items: keysOf(index), read }),
        ),
    ),
  );

  expect(reads).toBe(1);
  for (const error of errors) {
    expect(error).toBe(failure);
  }
});

test("requests under different scopes, or after the batch closed, read apart", async () => {
  const batched = createTurnBatchedRead<number, number>();
  const scopes: string[] = [];
  const readFor = (scope: string) => async () => {
    scopes.push(scope);
    return await Promise.resolve(scopes.length);
  };

  await Promise.all([
    batched({ scope: "court", items: keysOf(0), read: readFor("court") }),
    batched({ scope: "courts", items: keysOf(1), read: readFor("courts") }),
  ]);
  const first = batched({
    scope: "court",
    items: keysOf(2),
    read: readFor("court again"),
  });
  await nextMacrotask();
  const later = batched({
    scope: "court",
    items: keysOf(3),
    read: readFor("court later"),
  });

  expect(await Promise.all([first, later])).toEqual([3, 4]);
  expect(scopes).toEqual(["court", "courts", "court again", "court later"]);
});

test("separate retries include the first request even when all keys overlap", async () => {
  const batched = createTurnBatchedRead<number, number>("retry-separately");
  const reads: number[] = [];
  const answers = await Promise.all(
    Array.from(
      { length: REQUESTS },
      async (_unused, index) =>
        await batched({
          scope: "filters",
          items: keysOf(0),
          read: async () => {
            reads.push(index);
            if (reads.length === 1) {
              throw new BatchReadFailedError({
                message: "combined read failed",
              });
            }
            return await Promise.resolve(index);
          },
        }),
    ),
  );
  expect(reads).toHaveLength(REQUESTS + 1);
  expect(reads.slice(1).toSorted((left, right) => left - right)).toEqual(
    answers,
  );
  expect(answers).toEqual(
    Array.from({ length: REQUESTS }, (_unused, index) => index),
  );
});
