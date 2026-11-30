import { panic } from "better-result";
import { expect, test } from "bun:test";
import fc from "fast-check";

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
  CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS,
  CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_CAP_MS,
  CORPUS_INDEX_INGEST_REFUSAL_REASONS,
  CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS,
  type CorpusIndexIngestOutcome,
  corpusIndexIngestRefusalBackoffMs,
  sendCorpusIndexIngestRetryingRefusals,
} from "@/api/lib/legal-search/corpus-index-ingest-refusal";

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
});

test("a refusal is only ever an engine answer inside its persist timeout", () => {
  assertProperty(
    "a refusal is only ever an engine answer inside its persist timeout",
    fc.property(answerArb, (answer) => {
      const classified = classifyCorpusIndexIngestAnswer(answer);
      if (classified.type === "other") {
        return;
      }
      // Late answers can follow a persist that timed out and wrote.
      expect(answer.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(answer.elapsedMs).toBeLessThan(
        CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS,
      );
      expect(answer.status).toBe(classified.status);
      switch (classified.reason) {
        case CORPUS_INDEX_INGEST_REFUSAL_REASONS.rateLimited:
          expect(answer.status).toBe(429);
          break;
        case CORPUS_INDEX_INGEST_REFUSAL_REASONS.noShardsAvailable:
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

test("every timely engine refusal reads as refused, and nothing timely at those statuses is lost", () => {
  assertProperty(
    "every timely engine refusal reads as refused, and nothing timely at those statuses is lost",
    fc.property(
      fc.integer({ min: 0, max: CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS - 1 }),
      fc.constantFrom(
        RECORDED_REFUSAL_BODY,
        JSON.stringify({ message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE }),
      ),
      bodyArb,
      (elapsedMs, refusalBody, anyBody) => {
        expect(
          classifyCorpusIndexIngestAnswer({
            status: 503,
            body: refusalBody,
            elapsedMs,
          }),
        ).toEqual({
          type: "refused",
          reason: CORPUS_INDEX_INGEST_REFUSAL_REASONS.noShardsAvailable,
          status: 503,
        });
        expect(
          classifyCorpusIndexIngestAnswer({
            status: 429,
            body: anyBody,
            elapsedMs,
          }),
        ).toEqual({
          type: "refused",
          reason: CORPUS_INDEX_INGEST_REFUSAL_REASONS.rateLimited,
          status: 429,
        });
      },
    ),
  );
});

/**
 * A scripted engine on a virtual clock: each send takes its scripted time
 * and answers its scripted outcome, and stores its revision's documents only
 * when it commits. Waits advance the same clock.
 */
type ScriptedAnswer =
  | { type: "refused"; tookMs: number }
  | { type: "committed"; tookMs: number }
  | { type: "failed"; tookMs: number };

const scriptedAnswerArb: fc.Arbitrary<ScriptedAnswer> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constant("refused" as const),
      tookMs: fc.integer({
        min: 0,
        max: CORPUS_INDEX_ENGINE_PERSIST_TIMEOUT_MS - 1,
      }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("committed" as const),
      tookMs: fc.integer({ min: 0, max: 600_000 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("failed" as const),
      tookMs: fc.integer({ min: 0, max: 600_000 }),
    }),
  },
);

const runScripted = async ({
  script,
  budgetMs,
  random,
}: {
  script: readonly ScriptedAnswer[];
  budgetMs: number;
  random: number;
}) => {
  let nowMs = 0;
  const sends: { atMs: number; timeoutMs: number }[] = [];
  const waits: number[] = [];
  /** Documents of the revision the engine holds, by send. */
  const stored: number[] = [];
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
      const answer = script.at(sends.length - 1) ?? {
        type: "refused",
        tookMs: 1,
      };
      nowMs += answer.tookMs;
      switch (answer.type) {
        case "refused":
          return {
            type: "refused",
            reason: CORPUS_INDEX_INGEST_REFUSAL_REASONS.noShardsAvailable,
            status: 503,
            message: CORPUS_INDEX_ENGINE_NO_SHARDS_MESSAGE,
            refusals: 1,
          };
        case "committed":
          stored.push(sends.length);
          return { type: "committed", refusals: 0 };
        case "failed":
          return {
            type: "failed",
            error: new CorpusIndexError({ message: "response lost" }),
            refusals: 0,
          };
        default:
          answer satisfies never;
          return panic("Unhandled scripted answer");
      }
    },
  });
  return { outcome, sends, waits, stored, endedAtMs: nowMs };
};

const commitWindowArb = fc.integer({ min: 1, max: 3600 });

test("refusals are retried within the budget, and an attempt yields its documents at most once", async () => {
  await assertProperty(
    "refusals are retried within the budget, and an attempt yields its documents at most once",
    fc.asyncProperty(
      fc.array(scriptedAnswerArb, { maxLength: 12 }),
      commitWindowArb,
      fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
      async (script, commitTimeoutSecs, random) => {
        const budgetMs = corpusIndexCommittedIngestTimeoutMs(commitTimeoutSecs);
        const { outcome, sends, waits, stored } = await runScripted({
          script,
          budgetMs,
          random,
        });
        const answered = script.slice(0, sends.length);
        const refusedAnswers = sends.filter(
          (_, index) => (script.at(index)?.type ?? "refused") === "refused",
        ).length;

        // Every send but the last was refused; nothing is sent after an
        // answer that is not a refusal.
        expect(
          answered
            .slice(0, Math.max(0, sends.length - 1))
            .every(({ type }) => type === "refused"),
        ).toBe(true);
        expect(outcome.refusals).toBe(refusedAnswers);
        expect(outcome.type).toBe(
          script.at(sends.length - 1)?.type ?? "refused",
        );

        // Waits stay inside the retry budget, so every send keeps the
        // attempt's budget less at most the retry budget.
        for (const { atMs, timeoutMs } of sends) {
          expect(atMs).toBeLessThanOrEqual(
            CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS,
          );
          expect(timeoutMs).toBe(budgetMs - atMs);
          expect(timeoutMs).toBeGreaterThanOrEqual(
            budgetMs - CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS,
          );
          expect(timeoutMs).toBeGreaterThan(commitTimeoutSecs * 1000);
        }
        expect(waits).toHaveLength(sends.length - 1);
        for (const [index, waitMs] of waits.entries()) {
          const step = Math.min(
            CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_CAP_MS,
            CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS * 2 ** index,
          );
          expect(waitMs).toBeGreaterThanOrEqual(step / 2);
          expect(waitMs).toBeLessThanOrEqual(step);
        }

        // A refusal persisted nothing: the engine holds the documents once
        // when the attempt committed and not at all otherwise.
        expect(stored).toHaveLength(outcome.type === "committed" ? 1 : 0);

        // Refused at the end only when the next wait would pass the budget.
        if (outcome.type === "refused") {
          const lastSend =
            sends.at(-1) ?? panic("A refused attempt sent nothing");
          const lastAnswer = answered.at(-1) ?? { tookMs: 1 };
          expect(
            lastSend.atMs +
              lastAnswer.tookMs +
              corpusIndexIngestRefusalBackoffMs(outcome.refusals, random),
          ).toBeGreaterThan(CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS);
        }
      },
    ),
  );
});

test("a refusal that clears within the retry budget commits on the next send", async () => {
  const { outcome, sends, waits } = await runScripted({
    script: [
      { type: "refused", tookMs: 120 },
      { type: "refused", tookMs: 90 },
      { type: "committed", tookMs: 9000 },
    ],
    budgetMs: corpusIndexCommittedIngestTimeoutMs(5),
    random: 0,
  });
  expect(outcome).toEqual({ type: "committed", refusals: 2 });
  expect(sends).toHaveLength(3);
  expect(waits).toEqual([
    CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS / 2,
    CORPUS_INDEX_INGEST_REFUSAL_BACKOFF_BASE_MS,
  ]);
});

test("an attempt budget no larger than the retry budget is a programming error", async () => {
  const rejection = await rejectionOf(
    sendCorpusIndexIngestRetryingRefusals({
      budgetMs: CORPUS_INDEX_INGEST_REFUSAL_RETRY_BUDGET_MS,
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
