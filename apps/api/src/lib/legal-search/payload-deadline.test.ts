import { Result } from "better-result";
import { expect, spyOn, test } from "bun:test";

import { defaultConfig } from "@stll/db-load-gate/health";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import { createCaseLawReadBrake } from "@/api/lib/case-law/read-brake";
import { zstdCompress } from "@/api/lib/compression";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { encodePack } from "@/api/lib/legal-search/corpus-pack";
import { readCorpusText } from "@/api/lib/legal-search/corpus-storage";
import { CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS } from "@/api/lib/legal-search/corpus-tombstone-answer";
import {
  prefetchCorpusTombstones,
  sessionTombstoneReader,
} from "@/api/lib/legal-search/corpus-tombstones";
import {
  refusePayloadDeadlineWait,
  withPayloadDeadline,
} from "@/api/lib/legal-search/payload-deadline";
import { createStoredRawS3Reader } from "@/api/lib/legal-search/stored-raw";
import { LIMITS } from "@/api/lib/limits";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const TEXT = "Rozsudok v mene Slovenskej republiky.";

const storedText = async () => {
  const { bytes, entries } = await encodePack({
    jurisdiction: "SVK",
    members: [
      {
        kind: "text",
        documentId: "0d2f4a5e-9c1b-4c62-8b1a-3f6f2f8f9e10",
        contentHash: "a".repeat(64),
        bytes: zstdCompress(TEXT),
      },
    ],
  });
  const { location } = entries.at(0) ?? expect.unreachable();
  return {
    key: formatCorpusLocation(location),
    readRange: async ({ offset, length }: { offset: number; length: number }) =>
      await Promise.resolve(bytes.subarray(offset, offset + length)),
  };
};

/** Counts the payload deadlines started so far. */
const watchDeadlines = () => {
  const schedule = spyOn(globalThis, "setTimeout");
  return {
    started: () =>
      schedule.mock.calls.filter(
        ([, delay]) => delay === LIMITS.corpusObjectIoTimeoutMs,
      ).length,
    restore: () => schedule.mockRestore(),
  };
};

test("a reader that may wait is asked before each deadline, also when its answer got too old", async () => {
  const { key, readRange } = await storedText();
  const startedAt = Temporal.Now.instant();
  let elapsedMs = 0;
  const clock = spyOn(Temporal.Now, "instant").mockImplementation(() =>
    startedAt.add({ milliseconds: elapsedMs }),
  );
  const deadlines = watchDeadlines();
  const startedWhenAsked: number[] = [];
  const waiting = sessionTombstoneReader(
    async (work) =>
      await work(
        transactionDouble({
          select: () => ({
            from: () => ({
              where: async () => {
                startedWhenAsked.push(deadlines.started());
                return await Promise.resolve([]);
              },
            }),
          }),
        }),
      ),
  );
  try {
    const page = await prefetchCorpusTombstones([key], waiting);
    expect(await readCorpusText(key, { readRange, readTombstones: page })).toBe(
      TEXT,
    );
    elapsedMs += CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS;
    expect(await readCorpusText(key, { readRange, readTombstones: page })).toBe(
      TEXT,
    );
    // Once for the page and once for the late read, whose own deadline was
    // not running yet: only the first read's had been started by then.
    expect(startedWhenAsked).toEqual([0, 1]);
    expect(deadlines.started()).toBe(2);
  } finally {
    deadlines.restore();
    clock.mockRestore();
  }
});

test("a session asked inside a deadline is refused by name, and answers nothing after it", async () => {
  const { key, readRange } = await storedText();
  let opened = 0;
  const brake = createCaseLawReadBrake({
    reads: "paged",
    config: defaultConfig,
    clock: () => 0,
    readVerdict: async () =>
      await Promise.resolve({ kind: "normal", signals: [] }),
    sleep: async () => await Promise.resolve(),
    onHold: () => undefined,
    onEnded: () => undefined,
  });
  const ask = async () =>
    await brake(async () => {
      opened += 1;
      return await Promise.resolve(new Set<string>());
    });
  // Outside a deadline the same question is answered.
  await ask();
  expect(opened).toBe(1);

  const refused = { _tag: "PayloadDeadlineWaitError" };
  // Not the refusal the payload reader makes of a failed question.
  expect(
    await rejectionOf(readCorpusText(key, { readRange, readTombstones: ask })),
  ).toMatchObject(refused);
  // A caller that took it for a bad payload gets no further.
  expect(await rejectionOf(ask())).toMatchObject(refused);
  expect(opened).toBe(1);
});

test("work left behind by an ended deadline may wait again", async () => {
  const ended = Promise.withResolvers<undefined>();
  let late: Promise<unknown> = Promise.resolve();
  expect(
    await rejectionOf(
      withPayloadDeadline(
        async () => {
          expect(refusePayloadDeadlineWait()).not.toBeNull();
          await Promise.resolve();
        },
        { label: "refused", timeoutMs: HAPPY_PATH_TIMEOUT_MS },
      ),
    ),
  ).toMatchObject({ _tag: "PayloadDeadlineWaitError" });
  await withPayloadDeadline(
    async () => {
      late = ended.promise.then(() => refusePayloadDeadlineWait());
      await Promise.resolve();
    },
    { label: "left behind", timeoutMs: HAPPY_PATH_TIMEOUT_MS },
  );
  ended.resolve(undefined);
  expect(await late).toBeNull();
  // Work of the process that a payload read happens to start is not in it.
  await withPayloadDeadline(
    async () => {
      expect(runInProcessScope(refusePayloadDeadlineWait)).toBeNull();
      await Promise.resolve();
    },
    { label: "process work", timeoutMs: HAPPY_PATH_TIMEOUT_MS },
  );
});

test("a read whose signal is aborted already asks nothing", async () => {
  const { key } = await storedText();
  let asked = 0;
  const waiting = sessionTombstoneReader(async () => {
    asked += 1;
    return await Promise.reject(new TypeError("unexpected question"));
  });
  const stopped = AbortSignal.abort(new TypeError("stopped"));
  const readRaw = createStoredRawS3Reader(undefined, undefined, waiting);
  expect((await readRaw(key, undefined, stopped)).isErr()).toBe(true);
  expect(
    (
      await readRaw(key, undefined, undefined, {
        mode: "replay-strict",
        signal: stopped,
      })
    ).isErr(),
  ).toBe(true);
  expect(
    await rejectionOf(
      readCorpusText(key, { readTombstones: waiting, signal: stopped }),
    ),
  ).toMatchObject({ message: "stopped" });
  expect(asked).toBe(0);
});

test("a pass's own time limit starts after its question, and only shortens the read's", async () => {
  const { key } = await storedText();
  const delays: number[] = [];
  const askedAfter: number[] = [];
  const read = createStoredRawS3Reader(
    undefined,
    (_expire, milliseconds) => {
      delays.push(milliseconds);
      return () => undefined;
    },
    Object.assign(async () => await Promise.resolve(new Set([key])), {
      askAhead: async () => {
        askedAfter.push(delays.length);
        return await Promise.resolve(
          Result.ok(async () => await Promise.resolve(new Set([key]))),
        );
      },
    }),
  );
  for (const timeoutMs of [3000, 90_000]) {
    // db-await-in-loop: no database
    const outcome = await read(key, undefined, undefined, {
      mode: "maintenance-strict",
      timeoutMs, // timeout under test
    });
    expect(outcome.isErr()).toBe(true);
  }
  expect(askedAfter).toEqual([0, 1]);
  expect(delays).toEqual([3000, 30_000]);
});
