import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  corpusIndexCommittedIngestTimeoutMs,
  CorpusIndexError,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  classifyCorpusIndexIngestAnswer,
  CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
  CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
  type CorpusIndexIngestOutcome,
  sendCorpusIndexIngestRetryingRefusals,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";
import {
  CORPUS_INDEX_INGEST_TOPOLOGIES,
  type CorpusIndexIngestTopology,
} from "@/api/lib/legal-search/corpus-index-ingest-topology";

/** The body the pinned engine answered a refused burst with, byte for byte. */
const RECORDED_REFUSAL_BODY = `{\n  "message": "${CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE}"\n}`;

const bodyArb = fc.oneof(
  fc.constant(RECORDED_REFUSAL_BODY),
  fc.constant(
    JSON.stringify({ message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE }),
  ),
  fc.constant(JSON.stringify({ message: "index `x` not found" })),
  fc.constant("<html><body>503 Service Temporarily Unavailable</body></html>"),
  fc.constant(JSON.stringify([CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE])),
  fc.constant(CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE),
  fc.constant(null),
  fc.string(),
);

const answerArb = fc.record({
  status: fc.oneof(
    fc.constantFrom(429, 503, 500, 502, 504, 408, 413),
    fc.integer({ min: 300, max: 599 }),
  ),
  body: bodyArb,
  elapsedMs: fc.oneof(
    fc.constantFrom(
      0,
      CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS - 1,
      CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
      Number.NaN,
      -1,
    ),
    fc.integer({ min: 0, max: 4 * CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS }),
  ),
  topology: fc.constantFrom(...CORPUS_INDEX_INGEST_TOPOLOGIES),
});

test("a refusal is only ever a single ingester's answer inside its persist timeout", async () => {
  await assertProperty(
    "a refusal is only ever a single ingester's answer inside its persist timeout",
    fc.property(answerArb, (answer) => {
      const classified = classifyCorpusIndexIngestAnswer(answer);
      if (classified.type === "other") {
        return;
      }
      // With remote ingesters a lost persist response reads the same.
      expect(answer.topology).toBe("single_ingester");
      // Late answers can follow a persist that timed out and wrote.
      expect(answer.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(answer.elapsedMs).toBeLessThan(
        CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
      );
      expect(answer.status).toBe(classified.status);
      switch (classified.reason) {
        case "rate_limited":
          expect(answer.status).toBe(429);
          break;
        case "no_shards_available":
          // A 503 without the engine's own reason may be a gateway's.
          expect(answer.status).toBe(503);
          expect(JSON.parse(answer.body ?? "null")).toEqual({
            message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
          });
          break;
        default:
          classified.reason satisfies never;
          panic("Unhandled refusal reason");
      }
    }),
  );
});

test("every timely refusal of a single ingester reads as refused", async () => {
  await assertProperty(
    "every timely refusal of a single ingester reads as refused",
    fc.property(
      fc.integer({ min: 0, max: CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS - 1 }),
      fc.constantFrom(
        RECORDED_REFUSAL_BODY,
        JSON.stringify({ message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE }),
      ),
      bodyArb,
      (elapsedMs, refusalBody, anyBody) => {
        const topology = "single_ingester";
        expect(
          classifyCorpusIndexIngestAnswer({
            status: 503,
            body: refusalBody,
            elapsedMs,
            topology,
          }),
        ).toEqual({
          type: "refused",
          reason: "no_shards_available",
          status: 503,
        });
        expect(
          classifyCorpusIndexIngestAnswer({
            status: 429,
            body: anyBody,
            elapsedMs,
            topology,
          }),
        ).toEqual({ type: "refused", reason: "rate_limited", status: 429 });
      },
    ),
  );
});

/**
 * What a scripted engine does with one send: whether it persisted the
 * documents, and what it answered. `persisted_then_lost` is a remote
 * ingester that wrote and whose persist response the router lost: it
 * answers exactly like a refusal. The engine contract a `single_ingester`
 * topology states excludes it.
 */
type ScriptedSend =
  | { type: "refused"; tookMs: number }
  | { type: "persisted_then_lost"; tookMs: number }
  | { type: "committed"; tookMs: number }
  | { type: "failed"; tookMs: number };

const fastMs = fc.integer({
  min: 0,
  max: CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS - 1,
});
const anyMs = fc.integer({ min: 0, max: 600_000 });

const scriptedSendArb = (
  topology: CorpusIndexIngestTopology,
): fc.Arbitrary<ScriptedSend> => {
  const refused = fc.record({
    type: fc.constant("refused" as const),
    tookMs: fastMs,
  });
  const committed = fc.record({
    type: fc.constant("committed" as const),
    tookMs: anyMs,
  });
  const failed = fc.record({
    type: fc.constant("failed" as const),
    tookMs: anyMs,
  });
  switch (topology) {
    case "single_ingester":
      return fc.oneof(
        { weight: 6, arbitrary: refused },
        { weight: 1, arbitrary: committed },
        { weight: 1, arbitrary: failed },
      );
    case "multi_ingester":
      return fc.oneof(
        { weight: 3, arbitrary: refused },
        {
          weight: 3,
          arbitrary: fc.record({
            type: fc.constant("persisted_then_lost" as const),
            tookMs: fastMs,
          }),
        },
        { weight: 1, arbitrary: committed },
        { weight: 1, arbitrary: failed },
      );
    default:
      topology satisfies never;
      return panic("Unhandled topology");
  }
};

const NO_SHARDS_ANSWER = {
  status: 503,
  body: RECORDED_REFUSAL_BODY,
} as const;

/**
 * Drive the retry with a scripted engine on a virtual clock. Each send takes
 * its scripted time, stores the revision's documents when the engine wrote
 * them, and is read through the classifier as the client reads it.
 */
const runScripted = async ({
  script,
  budgetMs,
  random,
  topology,
}: {
  script: readonly ScriptedSend[];
  budgetMs: number;
  random: number;
  topology: CorpusIndexIngestTopology;
}) => {
  let nowMs = 0;
  let copies = 0;
  const sends: { atMs: number; timeoutMs: number }[] = [];
  const waits: number[] = [];
  const outcome = await sendCorpusIndexIngestRetryingRefusals({
    budgetMs,
    schedule: {
      nowMs: () => nowMs,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
        nowMs += milliseconds;
      },
      random: () => random,
    },
    send: async (timeoutMs): Promise<CorpusIndexIngestOutcome> => {
      sends.push({ atMs: nowMs, timeoutMs }); // timeout under test
      // Past the script the engine keeps refusing.
      const scripted = script.at(sends.length - 1) ?? {
        type: "refused",
        tookMs: 1,
      };
      nowMs += scripted.tookMs;
      const answered = (): CorpusIndexIngestOutcome => {
        const classified = classifyCorpusIndexIngestAnswer({
          ...NO_SHARDS_ANSWER,
          elapsedMs: scripted.tookMs,
          topology,
        });
        return classified.type === "refused"
          ? {
              type: "refused",
              reason: classified.reason,
              status: classified.status,
              message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
              refusals: 1,
            }
          : {
              type: "failed",
              error: new CorpusIndexError({ message: "no shards available" }),
              refusals: 0,
            };
      };
      switch (scripted.type) {
        case "refused":
          return answered();
        case "persisted_then_lost":
          copies += 1;
          return answered();
        case "committed":
          copies += 1;
          return { type: "committed", refusals: 0 };
        case "failed":
          return {
            type: "failed",
            error: new CorpusIndexError({ message: "response lost" }),
            refusals: 0,
          };
        default:
          scripted satisfies never;
          return panic("Unhandled scripted send");
      }
    },
  });
  return { outcome, sends, waits, copies };
};

const runArb = (topology: CorpusIndexIngestTopology) =>
  fc.record({
    script: fc.array(scriptedSendArb(topology), { maxLength: 12 }),
    commitTimeoutSecs: fc.integer({ min: 1, max: 3600 }),
    random: fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
  });

test("an attempt never resends what a remote ingester may have written", async () => {
  await assertProperty(
    "an attempt never resends what a remote ingester may have written",
    fc.asyncProperty(
      runArb("multi_ingester"),
      async ({ script, commitTimeoutSecs, random }) => {
        const { sends, copies } = await runScripted({
          script,
          budgetMs: corpusIndexCommittedIngestTimeoutMs(commitTimeoutSecs),
          random,
          topology: "multi_ingester",
        });
        // A lost persist response reads as a refusal; resending it would
        // write the revision twice.
        expect(sends).toHaveLength(1);
        expect(copies).toBeLessThanOrEqual(1);
      },
    ),
  );
});

test("a single ingester's refusals are resent within the attempt's budget, and the revision lands once", async () => {
  await assertProperty(
    "a single ingester's refusals are resent within the attempt's budget, and the revision lands once",
    fc.asyncProperty(
      runArb("single_ingester"),
      async ({ script, commitTimeoutSecs, random }) => {
        const budgetMs = corpusIndexCommittedIngestTimeoutMs(commitTimeoutSecs);
        const { outcome, sends, waits, copies } = await runScripted({
          script,
          budgetMs,
          random,
          topology: "single_ingester",
        });
        const answered = script.slice(0, sends.length);
        // Every send but the last was refused; nothing follows an answer
        // that is not a refusal.
        expect(
          answered
            .slice(0, Math.max(0, sends.length - 1))
            .every(({ type }) => type === "refused"),
        ).toBe(true);
        const last = script.at(sends.length - 1)?.type ?? "refused";
        expect(outcome.type).toBe(
          last === "persisted_then_lost"
            ? panic("not a single ingester")
            : last,
        );
        expect(outcome.refusals).toBe(
          sends.length - (outcome.type === "refused" ? 0 : 1),
        );
        expect(copies).toBe(outcome.type === "committed" ? 1 : 0);
        // Each send has what the attempt's budget has left, and every one
        // keeps the commit window the engine holds the response open for.
        for (const { atMs, timeoutMs } of sends) {
          expect(timeoutMs).toBe(budgetMs - atMs);
          expect(timeoutMs).toBeGreaterThan(commitTimeoutSecs * 1000);
        }
        // Backoff grows up to its cap: no wait is shorter than the one
        // before it, nor more than twice as long.
        expect(waits).toHaveLength(sends.length - 1);
        for (const [index, waitMs] of waits.entries()) {
          const previous = waits.at(index - 1);
          if (index === 0 || previous === undefined) {
            expect(waitMs).toBeGreaterThan(0);
          } else {
            expect(waitMs).toBeGreaterThanOrEqual(previous - 1e-6);
            expect(waitMs).toBeLessThanOrEqual(previous * 2 + 1e-6);
          }
        }
      },
    ),
  );
});

test("a refusal that clears within the retry budget commits on the next send", async () => {
  const { outcome, sends, waits, copies } = await runScripted({
    script: [
      { type: "refused", tookMs: 120 },
      { type: "refused", tookMs: 90 },
      { type: "committed", tookMs: 9000 },
    ],
    budgetMs: corpusIndexCommittedIngestTimeoutMs(5),
    random: 0,
    topology: "single_ingester",
  });
  expect(outcome).toEqual({ type: "committed", refusals: 2 });
  expect(sends).toHaveLength(3);
  expect(waits.at(1)).toBe((waits.at(0) ?? 0) * 2);
  expect(copies).toBe(1);
});

test("an attempt budget no larger than the retry budget is a programming error", async () => {
  const rejection = await rejectionOf(
    sendCorpusIndexIngestRetryingRefusals({
      budgetMs: 30_000,
      schedule: {
        nowMs: () => 0,
        sleep: async () => {},
        random: () => 0,
      },
      send: async () => panic("must not send"),
    }),
  );
  expect(String(rejection)).toContain("refusal retry budget");
});

test("backoff at its cap still spreads attempts over half the capped wait", async () => {
  const waitsFor = async (random: number) =>
    (
      await runScripted({
        script: [],
        budgetMs: corpusIndexCommittedIngestTimeoutMs(5),
        random,
        topology: "single_ingester",
      })
    ).waits;
  const lowest = await waitsFor(0);
  const highest = await waitsFor(0.99);
  // The last wait is at the cap for both; jitter still separates them, from
  // half the capped step to nearly all of it.
  const low = lowest.at(-1) ?? panic("no wait");
  const high = highest.at(-1) ?? panic("no wait");
  expect(high).toBeGreaterThan(low * 1.9);
});

test("a wait that overruns the retry budget sends nothing more", async () => {
  let nowMs = 0;
  let sends = 0;
  const outcome = await sendCorpusIndexIngestRetryingRefusals({
    budgetMs: corpusIndexCommittedIngestTimeoutMs(5),
    schedule: {
      nowMs: () => nowMs,
      // The event loop stalls: every wait ends far later than asked.
      sleep: async (milliseconds) => {
        nowMs += milliseconds + 40_000;
      },
      random: () => 0,
    },
    send: async (): Promise<CorpusIndexIngestOutcome> => {
      sends += 1;
      return {
        type: "refused",
        reason: "no_shards_available",
        status: 503,
        message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
        refusals: 1,
      };
    },
  });
  expect(sends).toBe(1);
  expect(outcome).toMatchObject({ type: "refused", refusals: 1 });
});
