import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { waitFor } from "@stll/test-kit";
import { Temporal } from "@stll/time";

import { toSafeId } from "@/api/lib/branded-types";
import { CorpusIndexError } from "@/api/lib/legal-search/corpus-index-client";
import type {
  CorpusProjectionCleanupSettlementLease,
  CorpusProjectionCleanupSettlementResult,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";

import { polledSettlement } from "./corpus-settlement-verdict";

type Verdict = NonNullable<Parameters<typeof polledSettlement>[0]>;

const lease: CorpusProjectionCleanupSettlementLease = {
  family: "legislation",
  generation: "legislation_v2",
  indexId: "settlement_verdict_fixture",
  intentIds: [
    toSafeId<"corpusIndexProjectionIntent">(
      "0198e331-e578-7000-8000-000000000601",
    ),
  ],
  deleteOpstamp: 1,
  deleteTaskCreatedAt: Temporal.Instant.from("2026-01-01T00:00:00Z"),
  leaseToken: "0198e331-e578-7000-8000-000000000602",
};

const pending: CorpusProjectionCleanupSettlementResult = {
  status: "pending",
  reason: "survivor_unconfirmed",
  settlement: {
    requiredOpstamp: 1,
    provingSplits: 1,
    excludedSplits: 0,
    laggingSplits: 0,
    minAppliedOpstamp: 1,
    settled: true,
    laggingProvingSplits: [],
    laggingExcludedSplits: [],
  },
  remainingRevisionCount: 1,
  confirmableAt: Temporal.Instant.from("2026-01-02T00:00:00Z"),
};

const answered: Verdict = { lease, result: Result.ok(pending) };
const failed = (error: CorpusIndexError): Verdict => ({
  lease,
  result: Result.err(error),
});

/** Poll the verdicts in order, as a settlement wait does. */
const waitOver = async (verdicts: readonly Verdict[]) => {
  let polls = 0;
  const outcome = await Result.tryPromise({
    try: async () =>
      await waitFor(
        async () => {
          const verdict = verdicts.at(polls);
          polls += 1;
          return await Promise.resolve(polledSettlement(verdict));
        },
        { description: "the verdict", intervalMs: 1, timeoutMs: 5000 },
      ),
    catch: (cause) => cause,
  });
  return { outcome, polls };
};

test.each([
  { failure: "a changing split list", reach: "listing_changed" },
  { failure: "an unreachable engine", reach: "unreachable" },
  { failure: "a read turned away for now", rejection: "transient" },
] as const)("a wait goes on past $failure", async ({ failure, ...grade }) => {
  const { outcome, polls } = await waitOver([
    failed(new CorpusIndexError({ message: failure, ...grade })),
    answered,
  ]);
  expect(outcome.isOk() && outcome.value).toEqual(pending);
  expect(polls).toBe(2);
});

test.each([
  { failure: "an engine error", status: 500 },
  { failure: "a refused query", status: 400, rejection: "definite" },
  { failure: "an absent index", status: 404, reach: "index_missing" },
  { failure: "a spent budget", reach: "budget_expired" },
  {
    failure: "a caller's cancel",
    reach: "caller_aborted",
    rejection: "transient",
  },
] as const)(
  "$failure ends the wait at once and stays its cause",
  async ({ failure, ...grade }) => {
    const error = new CorpusIndexError({ message: failure, ...grade });
    const { outcome, polls } = await waitOver([failed(error), answered]);
    if (outcome.isOk()) {
      panic("The wait went on past a failed settlement read");
    }
    expect(polls).toBe(1);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(
      outcome.error instanceof Error ? outcome.error.cause : undefined,
    ).toBe(error);
  },
);
