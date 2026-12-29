import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { VERDICT_FRESH_MS } from "@/api/lib/case-law/read-brake";
import {
  formatCorpusLocation,
  type PackedCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import { withReadableCorpusMember } from "@/api/lib/legal-search/corpus-storage";
import {
  answerTiming,
  CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS,
} from "@/api/lib/legal-search/corpus-tombstone-answer";
import {
  ASK_AHEAD_RETRY_MS,
  type CorpusTombstoneReader,
  prefetchCorpusTombstones,
  sessionTombstoneReader,
} from "@/api/lib/legal-search/corpus-tombstones";
import { tombstonesBeforeDeadline } from "@/api/lib/legal-search/payload-deadline";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const MEMBERS = ["a", "b", "c"].map((digit, index): PackedCorpusLocation => ({
  type: "packed",
  packKey: "legal-corpus/packs/jurisdiction=CZE/deadbeef.stlpack",
  offset: index * 64,
  length: 64,
  sha256: digit.repeat(64),
}));
const ADDRESSES = MEMBERS.map((member) => formatCorpusLocation(member));

const PROPERTY =
  "a payload is read on a current denial answer, and a slow query alone refuses none";
const delay = fc.integer({
  min: 0,
  max: 2 * CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS,
});
const quickOrSlow = fc.oneof(fc.integer({ min: 0, max: 50 }), delay);
const member = fc.integer({ min: 0, max: MEMBERS.length - 1 });

const scenario = fc.record({
  /** What answers at the bottom: a plain query, or a session that may wait. */
  source: fc.constantFrom("query", "session"),
  /** When each member is erased; null for never. */
  erasedAt: fc.tuple(
    fc.option(fc.integer({ min: 0, max: 40_000 })),
    fc.option(fc.integer({ min: 0, max: 40_000 })),
    fc.option(fc.integer({ min: 0, max: 40_000 })),
  ),
  /** The waits before a query, and its own time, by turns. */
  waits: fc.array(quickOrSlow, { minLength: 1, maxLength: 6 }),
  queries: fc.array(quickOrSlow, { minLength: 1, maxLength: 6 }),
  /** Each layer hands the answer on after a delay. */
  layers: fc.array(
    fc.record({
      hands: fc.constantFrom("prefetch", "beforeDeadline", "passes"),
      members: fc.uniqueArray(member, { minLength: 1 }),
      after: quickOrSlow,
    }),
    { maxLength: 4 },
  ),
  reads: fc.array(
    fc.record({ member, after: quickOrSlow, inDeadline: quickOrSlow }),
    { minLength: 1, maxLength: 6 },
  ),
});

test(PROPERTY, async () => {
  let served = 0;
  await assertProperty(
    PROPERTY,
    fc.asyncProperty(
      scenario,
      async ({ source, erasedAt, waits, queries, layers, reads }) => {
        let nowMs = 0;
        let asked = 0;
        const now = () => nowMs;
        const timing = {
          now,
          sleep: async (milliseconds: number) => {
            nowMs += milliseconds;
            await Promise.resolve();
          },
        };
        /** The erasures committed when the query starts, after its own time. */
        const query = async () => {
          const startedAt = nowMs;
          nowMs += queries[asked % queries.length] ?? 0;
          asked += 1;
          return await Promise.resolve(
            ADDRESSES.filter((_, index) => {
              const at = erasedAt[index] ?? null;
              return at !== null && at <= startedAt;
            }),
          );
        };
        const wait = () => {
          nowMs += waits[asked % waits.length] ?? 0;
        };
        const plain: CorpusTombstoneReader = async () => new Set(await query());
        let reader =
          source === "query"
            ? plain
            : sessionTombstoneReader(async (work) => {
                wait();
                return await work(
                  transactionDouble({
                    select: () => ({
                      from: () => ({
                        where: async () =>
                          (await query()).map((location) => ({ location })),
                      }),
                    }),
                  }),
                );
              }, timing);
        const handOn = async (
          { hands, members }: (typeof layers)[number],
          inner: CorpusTombstoneReader,
        ): Promise<CorpusTombstoneReader> => {
          const page = members.map((index) => ADDRESSES[index] ?? "");
          switch (hands) {
            case "prefetch":
              return await prefetchCorpusTombstones(page, inner, timing);
            case "beforeDeadline":
              return await tombstonesBeforeDeadline({
                readTombstones: inner,
                storedKey: page[0] ?? "",
                signal: undefined,
              });
            case "passes":
              return inner.askAhead === undefined
                ? async (locations) => await inner(locations)
                : inner;
            default:
              hands satisfies never;
              return expect.unreachable();
          }
        };
        for (const layer of layers) {
          const inner = reader;
          // db-await-in-loop: no database, the layers build on each other
          const handed = await Result.tryPromise(
            async () => await handOn(layer, inner),
          );
          // No fresh enough answer to hand on is a refusal, not a reader.
          reader = handed.isOk() ? handed.value : inner;
          nowMs += layer.after;
        }
        for (const { member: index, after, inDeadline } of reads) {
          nowMs += after;
          const location = MEMBERS[index] ?? expect.unreachable();
          const page = reader;
          // db-await-in-loop: no database, one read after the other
          const ahead = await Result.tryPromise(
            async () =>
              await tombstonesBeforeDeadline({
                readTombstones: page,
                storedKey: formatCorpusLocation(location),
                signal: undefined,
              }),
          );
          if (ahead.isErr()) {
            continue;
          }
          nowMs += inDeadline;
          const enteredAt = nowMs;
          const readAt = await withReadableCorpusMember({
            location,
            readTombstones: ahead.value,
            now,
            read: async () => await Promise.resolve(now()),
          });
          const at = erasedAt[index] ?? null;
          if (readAt.isErr()) {
            if (source === "query") {
              // A request's reader: only an erasure refuses, never the time.
              expect(readAt.error.refusal).toBe("erased");
              expect(at).not.toBeNull();
            }
            continue;
          }
          served += 1;
          // By the world's own clock, not by what the answer says of itself:
          // an erasure this read missed is a recent one, or it came while the
          // read's own query ran.
          expect(
            at === null ||
              at > enteredAt ||
              readAt.value - at < CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS,
          ).toBe(true);
        }
      },
    ),
    {},
  );
  expect(served).toBeGreaterThan(0);
});

/** A plain query over a clock that the test moves. */
const world = () => {
  const state = { nowMs: 100_000, queryMs: 0, erased: new Set<string>() };
  const asked: string[][] = [];
  const waits: number[] = [];
  const query: CorpusTombstoneReader = async (locations) => {
    asked.push([...locations]);
    const denied = locations.filter((address) => state.erased.has(address));
    state.nowMs += state.queryMs;
    return await Promise.resolve(new Set(denied));
  };
  const timing = {
    now: () => state.nowMs,
    sleep: async (milliseconds: number) => {
      waits.push(milliseconds);
      state.nowMs += milliseconds;
      await Promise.resolve();
    },
  };
  const read = async (index: number, readTombstones: CorpusTombstoneReader) =>
    await withReadableCorpusMember({
      location: MEMBERS[index] ?? expect.unreachable(),
      readTombstones,
      now: timing.now,
      read: async () => await Promise.resolve("bytes"),
    });
  return { state, asked, waits, query, timing, read };
};
const [FIRST = "", SECOND = ""] = ADDRESSES;

test("a query slower than the window serves its own read", async () => {
  const { state, query, read } = world();
  state.queryMs = 2 * CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS;
  expect((await read(0, query)).isOk()).toBe(true);
});

test("a member the page never asked about is as current as its own query", async () => {
  const { state, asked, query, timing, read } = world();
  const page = await prefetchCorpusTombstones([FIRST], query, timing);
  state.nowMs += 4400;
  state.queryMs = 700;
  expect((await read(1, page)).isOk()).toBe(true);
  expect(asked).toEqual([[FIRST], [SECOND]]);
});

test("a held answer about to run out is asked again, not handed on and refused", async () => {
  const { state, asked, query, timing } = world();
  const page = await prefetchCorpusTombstones([FIRST], query, timing);
  state.nowMs += CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS - 1;
  await page([FIRST]);
  expect(asked).toHaveLength(2);
  // Also when only the lookup of another member made it that old.
  state.nowMs += 4000;
  state.queryMs = 2000;
  const mixed = await page([FIRST, SECOND]);
  expect(asked.slice(2)).toEqual([[SECOND], [FIRST, SECOND]]);
  expect(state.nowMs - (mixed.askedAtMs ?? 0)).toBe(2000);
});

test("a clock that went back makes a held answer too old", async () => {
  const { state, asked, query, timing, read } = world();
  const page = await prefetchCorpusTombstones([FIRST], query, timing);
  state.nowMs -= 60_000;
  state.erased.add(FIRST);
  expect((await read(0, page)).isErr()).toBe(true);
  expect(asked).toHaveLength(2);
});

test("asking ahead waits for a new load verdict between its attempts, and gives up by name", async () => {
  // Shorter, and the next attempt would run on the verdict of the last.
  expect(ASK_AHEAD_RETRY_MS).toBeGreaterThanOrEqual(VERDICT_FRESH_MS);
  const { state, waits, timing } = world();
  let queryMs = [3000, 0];
  let queries = 0;
  const session = sessionTombstoneReader(
    async (work) =>
      await work(
        transactionDouble({
          select: () => ({
            from: () => ({
              where: async () => {
                state.nowMs += queryMs[queries] ?? 3000;
                queries += 1;
                return await Promise.resolve([]);
              },
            }),
          }),
        }),
      ),
    timing,
  );
  await prefetchCorpusTombstones([FIRST], session, timing);
  expect({ queries, waits }).toEqual({
    queries: 2,
    waits: [ASK_AHEAD_RETRY_MS],
  });
  queryMs = [];
  const failed = await Result.tryPromise(
    async () => await prefetchCorpusTombstones([FIRST], session, timing),
  );
  expect(failed.isErr()).toBe(true);
  expect({ queries, waited: waits.length }).toEqual({ queries: 5, waited: 3 });
});

test("a read that is given up ends the wait between two attempts", async () => {
  const { state, timing } = world();
  const stop = new AbortController();
  const givenUp = new DOMException("The read was given up", "AbortError");
  let queries = 0;
  const session = sessionTombstoneReader(
    async (work) =>
      await work(
        transactionDouble({
          select: () => ({
            from: () => ({
              where: async () => {
                state.nowMs += 3000;
                queries += 1;
                return await Promise.resolve([]);
              },
            }),
          }),
        }),
      ),
    {
      now: timing.now,
      sleep: async (milliseconds, signal) => {
        const wait = answerTiming.sleep(milliseconds, signal);
        stop.abort(givenUp);
        await wait;
      },
    },
  );
  expect(
    await rejectionOf(
      tombstonesBeforeDeadline({
        readTombstones: session,
        storedKey: FIRST,
        signal: stop.signal,
      }),
    ),
  ).toBe(givenUp);
  expect(queries).toBe(1);
});
