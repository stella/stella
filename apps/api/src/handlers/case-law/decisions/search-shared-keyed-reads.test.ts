import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createSharedKeyedReads } from "./search-shared-keyed-reads";

/** The value the store holds for a key: what any read of it answers. */
const truth = (scope: string, key: string) => `${scope}:${key}`;

type Caller = {
  scope: string;
  keys: string[];
  /** This caller's own reads that fail, by their order among its reads. */
  failingReads: number[];
  /**
   * Callers of one batch start together, so they meet each other's reads in
   * flight; a later batch starts once the earlier ones have finished, so it
   * meets their settled reads.
   */
  batch: number;
};

type Sent = { caller: number; scope: string; keys: readonly string[] };

const callerArbitrary = fc.record({
  scope: fc.constantFrom("a", "b"),
  keys: fc.array(fc.constantFrom("k1", "k2", "k3", "k4", "k5", "k6"), {
    maxLength: 6,
  }),
  failingReads: fc.uniqueArray(fc.integer({ min: 0, max: 2 }), {
    maxLength: 2,
  }),
  batch: fc.integer({ min: 0, max: 2 }),
});

type Answer =
  { ok: true; values: Map<string, string>; shared: number } | { ok: false };

/**
 * Runs the callers against one shared reader, batch by batch. A batch's
 * callers all start before any read settles (everything up to a caller's
 * read runs synchronously), so the reads they issue are held and then
 * settle in the order `order` picks. A read issued after that, for keys a
 * failed sibling read left a caller, settles as soon as it is made.
 */
const runShared = async (
  callers: readonly Caller[],
  order: readonly number[],
) => {
  const readShared = createSharedKeyedReads<string>();
  const sent: Sent[] = [];
  const answers: Answer[] = callers.map(() => ({ ok: false }));
  const attempts = callers.map(() => 0);

  type Held = { holding: boolean; reads: { settle: () => void }[] };

  const runCaller = async (index: number, held: Held): Promise<void> => {
    const caller = callers[index];
    if (caller === undefined) {
      return;
    }
    try {
      const answer = await readShared({
        scope: caller.scope,
        keys: caller.keys,
        read: async (keys) => {
          const attempt = attempts[index] ?? 0;
          attempts[index] = attempt + 1;
          sent.push({ caller: index, scope: caller.scope, keys });
          const { promise, resolve, reject } =
            Promise.withResolvers<ReadonlyMap<string, string>>();
          const settle = () => {
            if (caller.failingReads.includes(attempt)) {
              reject(new Error("read failed"));
            } else {
              resolve(
                new Map(keys.map((key) => [key, truth(caller.scope, key)])),
              );
            }
          };
          if (held.holding) {
            held.reads.push({ settle });
          } else {
            settle();
          }
          return await promise;
        },
      });
      answers[index] = {
        ok: true,
        values: new Map(answer.values),
        shared: answer.shared,
      };
    } catch {
      answers[index] = { ok: false };
    }
  };

  const batches = [...new Set(callers.map(({ batch }) => batch))].toSorted(
    (left, right) => left - right,
  );
  let step = 0;
  for (const batch of batches) {
    const held: Held = { holding: true, reads: [] };
    const runs = callers.flatMap((caller, index) =>
      caller.batch === batch ? [runCaller(index, held)] : [],
    );
    held.holding = false;
    while (held.reads.length > 0) {
      const pick = (order[step] ?? 0) % held.reads.length;
      step += 1;
      held.reads.splice(pick, 1).at(0)?.settle();
    }
    // A batch starts only once the earlier one has finished.
    await Promise.all(runs);
  }
  return { answers, sent };
};

/** Which of the reads sent failed, by the attempt each was for its caller. */
const failedReads = (callers: readonly Caller[], sent: readonly Sent[]) =>
  sent.filter((read, at) => {
    const attempt = sent
      .slice(0, at)
      .filter((earlier) => earlier.caller === read.caller).length;
    return callers[read.caller]?.failingReads.includes(attempt) ?? false;
  });

test("callers sharing a reader answer as each would alone, and a key is read again only after its read failed", async () => {
  await assertProperty(
    "callers sharing a reader answer as each would alone, and a key is read again only after its read failed",
    fc.asyncProperty(
      fc.array(callerArbitrary, { minLength: 1, maxLength: 5 }),
      fc.array(fc.nat(), { maxLength: 30 }),
      async (callers, order) => {
        const { answers, sent } = await runShared(callers, order);
        const failed = failedReads(callers, sent);
        for (const [index, caller] of callers.entries()) {
          const answer = answers[index];
          const ownSends = sent.filter((read) => read.caller === index);
          if (answer?.ok === true) {
            // Exactly the caller's keys, each with the store's value.
            expect(new Set(answer.values.keys())).toEqual(new Set(caller.keys));
            for (const [key, value] of answer.values) {
              expect(value).toBe(truth(caller.scope, key));
            }
            // Shared is what the caller's own reads did not cover.
            const ownKeys = new Set(ownSends.flatMap((read) => read.keys));
            expect(answer.shared).toBe(
              [...new Set(caller.keys)].filter((key) => !ownKeys.has(key))
                .length,
            );
          } else {
            // A caller fails only where one of its own reads failed.
            expect(failed.some((read) => read.caller === index)).toBe(true);
          }
        }
        // A key of a scope is sent once, unless a read of it failed.
        const readsOfKey = new Map<string, number>();
        for (const read of sent) {
          for (const key of read.keys) {
            const id = `${read.scope}:${key}`;
            readsOfKey.set(id, (readsOfKey.get(id) ?? 0) + 1);
          }
        }
        for (const [id, count] of readsOfKey) {
          const failures = failed.filter((read) =>
            read.keys.some((key) => `${read.scope}:${key}` === id),
          ).length;
          if (failures === 0) {
            expect(count).toBe(1);
          } else {
            expect(count).toBeLessThanOrEqual(1 + failures * callers.length);
          }
        }
      },
    ),
    { numRuns: 400 },
  );
});

test("a caller whose keys were all read before reads nothing", async () => {
  const readShared = createSharedKeyedReads<string>();
  let reads = 0;
  const read = async (keys: readonly string[]) => {
    reads += 1;
    return await Promise.resolve(new Map(keys.map((key) => [key, key])));
  };
  const first = await readShared({ scope: "s", keys: ["a", "b"], read });
  const second = await readShared({ scope: "s", keys: ["b", "a"], read });
  expect(reads).toBe(1);
  expect(first.shared).toBe(0);
  expect(second.shared).toBe(2);
  expect(second.values).toEqual(
    new Map([
      ["a", "a"],
      ["b", "b"],
    ]),
  );
  // Another scope shares nothing.
  const other = await readShared({ scope: "t", keys: ["a"], read });
  expect(reads).toBe(2);
  expect(other.shared).toBe(0);
});
