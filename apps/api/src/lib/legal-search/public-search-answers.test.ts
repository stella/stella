import { describe, expect, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { runWithPublicReadScope } from "@/api/lib/legal-search/public-read-timeout-context";
import { createPublicSearchAnswers } from "@/api/lib/legal-search/public-search-answers";
import {
  findRequestBudgetExpiry,
  remainingRequestBudgetMs,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";

type Answer = { value: number; complete: boolean };

const createAnswers = (
  overrides: { now?: () => number; ttlMs?: number; maxEntries?: number } = {},
) =>
  createPublicSearchAnswers<Answer>({
    limits: {
      maxEntries: overrides.maxEntries ?? 16,
      maxBytes: 1024 * 1024,
      ttlMs: overrides.ttlMs ?? 1000,
    },
    now: overrides.now ?? (() => 0),
  });

const cacheable = (answer: Answer) => answer.complete;

const deferred = <T>() => Promise.withResolvers<T>();

/** `performance.now()` read from `now`, restored when the test ends. */
const clockAt = (now: () => number) => {
  const performanceNow = spyOn(performance, "now").mockImplementation(now);
  return { [Symbol.dispose]: () => performanceNow.mockRestore() };
};

describe("public search answers", () => {
  test("identical searches in flight together each run their own read", async () => {
    const answers = createAnswers();
    const gate = deferred<Answer>();
    let runs = 0;
    const searches = Array.from(
      { length: 5 },
      async () =>
        await answers.search({
          key: "same",
          cacheable,
          run: async () => {
            runs += 1;
            return await gate.promise;
          },
        }),
    );
    gate.resolve({ value: 7, complete: true });
    await Promise.all(searches);
    expect(runs).toBe(5);
  });

  test("distinct keys each run their own read", async () => {
    const answers = createAnswers();
    const ran: string[] = [];
    const search = async (key: string) =>
      await answers.search({
        key,
        cacheable,
        run: async () => {
          ran.push(key);
          return await Promise.resolve({ value: ran.length, complete: true });
        },
      });
    await search("a");
    await search("b");
    await search("c");
    expect(ran).toEqual(["a", "b", "c"]);
  });

  test("a complete answer is served within the TTL and refetched after it", async () => {
    let clock = 0;
    const answers = createAnswers({ now: () => clock, ttlMs: 100 });
    let runs = 0;
    const search = async () =>
      await answers.search({
        key: "k",
        cacheable,
        run: async () => {
          runs += 1;
          return await Promise.resolve({ value: runs, complete: true });
        },
      });
    expect((await search()).value).toBe(1);
    clock = 50;
    expect((await search()).value).toBe(1);
    expect(runs).toBe(1);
    clock = 101;
    expect((await search()).value).toBe(2);
  });

  test("an incomplete answer is answered to its caller and never kept", async () => {
    const answers = createAnswers();
    let runs = 0;
    const search = async () =>
      await answers.search({
        key: "k",
        cacheable,
        run: async () => {
          runs += 1;
          return await Promise.resolve({ value: runs, complete: false });
        },
      });
    expect((await search()).value).toBe(1);
    expect((await search()).value).toBe(2);
    expect(runs).toBe(2);
  });

  test("a kept answer is private: mutating any caller's copy changes nothing", async () => {
    const answers = createAnswers();
    const run = async () => await Promise.resolve({ value: 1, complete: true });
    const first = await answers.search({ key: "k", cacheable, run });
    first.value = 98;
    const second = await answers.search({ key: "k", cacheable, run });
    second.value = 99;
    const third = await answers.search({ key: "k", cacheable, run });
    expect(third.value).toBe(1);
  });

  test("a failed read rejects its caller and is not kept", async () => {
    const answers = createAnswers();
    expect(
      await rejectionOf(
        answers.search({
          key: "k",
          cacheable,
          run: async () => await Promise.reject(new Error("engine down")),
        }),
      ),
    ).toMatchObject({ message: "engine down" });
    const retried = await answers.search({
      key: "k",
      cacheable,
      run: async () => await Promise.resolve({ value: 3, complete: true }),
    });
    expect(retried.value).toBe(3);
  });

  test("a caller already cancelled runs nothing and is answered nothing kept", async () => {
    const answers = createAnswers();
    await answers.search({
      key: "k",
      cacheable,
      run: async () => await Promise.resolve({ value: 1, complete: true }),
    });
    const left = new AbortController();
    left.abort(new Error("gone"));
    let runs = 0;
    const run = async () => {
      runs += 1;
      return await Promise.resolve({ value: 2, complete: true });
    };
    for (const key of ["k", "other"]) {
      expect(
        // db-await-in-loop: a kept answer, then none.
        await rejectionOf(
          answers.search({ key, signal: left.signal, cacheable, run }),
        ),
      ).toMatchObject({ message: "gone" });
    }
    const scopeLeft = new AbortController();
    scopeLeft.abort(new Error("scope gone"));
    const inScope = await runWithPublicReadScope(
      { budgetMs: 1000, signal: scopeLeft.signal },
      async () => await answers.search({ key: "k", cacheable, run }),
    );
    expect(inScope.isErr()).toBe(true);
    expect(runs).toBe(0);
  });

  test("the entry bound evicts the least recently used answer", async () => {
    const answers = createAnswers({ maxEntries: 2 });
    let runs = 0;
    const search = async (key: string) =>
      await answers.search({
        key,
        cacheable,
        run: async () => {
          runs += 1;
          return await Promise.resolve({ value: runs, complete: true });
        },
      });
    await search("a");
    await search("b");
    await search("a");
    await search("c");
    expect(runs).toBe(3);
    // "a" was refreshed before "c" arrived, so "b" is the one evicted.
    await search("a");
    expect(runs).toBe(3);
    await search("b");
    expect(runs).toBe(4);
  });

  test("a caller's own search runs under its own deadline", async () => {
    const answers = createAnswers();
    using _clock = clockAt(() => 0);
    const left = await runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 700, startedAtMs: -200 },
      async () =>
        await answers.search({
          key: "k",
          cacheable,
          run: async () =>
            await Promise.resolve({
              value: remainingRequestBudgetMs() ?? -1,
              complete: false,
            }),
        }),
    );
    expect(left.value).toBe(500);
  });
});

describe("a caller out of time is answered nothing kept", () => {
  const isDeadline = (error: unknown) =>
    findRequestBudgetExpiry(error) !== undefined;

  /** A kept answer for "k", and a clock the test moves. */
  const keptAnswer = async () => {
    const answers = createAnswers();
    await answers.search({
      key: "k",
      cacheable,
      run: async () => await Promise.resolve({ value: 1, complete: true }),
    });
    return answers;
  };

  test("whose deadline passed before it asked", async () => {
    const answers = await keptAnswer();
    using _clock = clockAt(() => 0);
    const late = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 500, startedAtMs: -500 },
      async () =>
        await answers.search({
          key: "k",
          cacheable,
          run: async () => await Promise.resolve({ value: 2, complete: true }),
        }),
    );
    expect(isDeadline(await rejectionOf(late))).toBe(true);
  });

  test("whose deadline passed while the kept answer was copied", async () => {
    const answers = await keptAnswer();
    // Read once before the copy, then after it, by which time 500 ms passed.
    let readings = 0;
    using _clock = clockAt(() => (readings++ === 0 ? 0 : 500));
    const late = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 500, startedAtMs: 0 },
      async () =>
        await answers.search({
          key: "k",
          cacheable,
          run: async () => await Promise.resolve({ value: 2, complete: true }),
        }),
    );
    expect(isDeadline(await rejectionOf(late))).toBe(true);
  });
});
