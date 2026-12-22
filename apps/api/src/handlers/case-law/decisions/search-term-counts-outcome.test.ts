import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  caseLawPageOutcome,
  FACET_COUNT_TYPE,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_TOTAL_NOT_COUNTED,
} from "@stll/api-contract/search";

import {
  answerCaseLawSearch,
  type CaseLawAnswerParts,
  createCaseLawSearchAnswers,
  everyAnswerPartRead,
  settledTermDecisionCounts,
} from "@/api/handlers/case-law/decisions/search";
import {
  relaxedPhaseOutcome,
  relaxedTopUpOutcome,
  type TermDecisionCounts,
} from "@/api/handlers/case-law/decisions/search-relaxed";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const counts: TermDecisionCounts = {
  allTerms: 2,
  terms: [
    { term: "smlouva", count: 40 },
    { term: "loajalita", count: 3 },
  ],
  countType: FACET_COUNT_TYPE.ESTIMATE,
};

const budgetCut = new TimeoutError({
  message: "case-law-term-decision-counts exceeded its 4000ms latency budget",
  label: "case-law-term-decision-counts",
  timeoutMs: 4000, // timeout: an error fixture, nothing waits on it
});

describe("per-word decision counts that did not finish", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  const messages = () => recording.records.map(({ message }) => message);
  const incomplete = () =>
    recording.records
      .filter(({ message }) => message === "case_law.answer.incomplete")
      .map(({ attributes }) => attributes);

  test("a count its budget cut is an incomplete answer, never a failure", () => {
    expect(
      settledTermDecisionCounts({
        type: "degraded",
        reason: "budget_exhausted",
      }),
    ).toEqual({ state: "not_counted", reason: "budget_exhausted" });
    expect(incomplete()).toEqual([
      { surface: "search", reason: "term_decision_counts_skipped", count: 1 },
    ]);
    // Nothing a release gate reads as an error: no warning, no failure.
    expect(recording.at("WARN")).toEqual([]);
    expect(recording.at("ERROR")).toEqual([]);
    expect(messages()).not.toContain(
      "case_law.search_term_decision_counts.skipped",
    );
  });

  test("a count that failed is still observed as a failure, and counted", () => {
    const failed = new Error("engine answered without aggregations");
    expect(
      settledTermDecisionCounts({ type: "skipped", error: failed }),
    ).toEqual({ state: "not_counted", reason: "failed" });
    expect(messages()).toContain(
      "case_law.search_term_decision_counts.skipped",
    );
    expect(incomplete()).toEqual([
      { surface: "search", reason: "term_decision_counts_skipped", count: 1 },
    ]);
  });

  test("counts that were read are returned and report nothing", () => {
    expect(settledTermDecisionCounts({ type: "read", value: counts })).toEqual({
      state: "complete",
      counts,
    });
    expect(recording.records).toEqual([]);
  });
});

test.each([
  {
    name: "every part read or not due",
    parts: {
      termDecisionCounts: { state: "complete" },
      facets: { state: "not_due" },
      queryExpansion: { state: "complete" },
    },
    kept: true,
  },
  {
    name: "counts their budget cut",
    parts: {
      termDecisionCounts: { state: "not_counted", reason: "budget_exhausted" },
      facets: { state: "complete" },
      queryExpansion: { state: "complete" },
    },
    kept: false,
  },
  {
    name: "facets that could not be read",
    parts: {
      termDecisionCounts: { state: "not_due" },
      facets: { state: "not_counted", reason: "unavailable" },
      queryExpansion: { state: "complete" },
    },
    kept: false,
  },
  {
    name: "a query run before its expansion dictionary loaded",
    parts: {
      termDecisionCounts: { state: "complete" },
      facets: { state: "complete" },
      queryExpansion: { state: "not_counted", reason: "dictionary_warming" },
    },
    kept: false,
  },
] as const satisfies readonly {
  name: string;
  parts: CaseLawAnswerParts;
  kept: boolean;
}[])("an answer with $name is kept: $kept", ({ parts, kept }) => {
  expect(everyAnswerPartRead(parts)).toBe(kept);
});

describe("the ranked path's counts under their budget", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  test("enough decisions holding every word are due no counts", () => {
    expect(
      settledTermDecisionCounts(
        relaxedTopUpOutcome({ status: "complete", value: Result.ok(null) }),
      ),
    ).toEqual({ state: "not_due" });
    expect(recording.records).toEqual([]);
  });

  test("read counts are complete", () => {
    expect(
      settledTermDecisionCounts(
        relaxedTopUpOutcome({ status: "complete", value: Result.ok(counts) }),
      ),
    ).toEqual({ state: "complete", counts });
  });

  test("a budget cut and a failure are not counted, each with its reason", () => {
    expect(
      settledTermDecisionCounts(
        relaxedTopUpOutcome({
          status: "degraded",
          reason: "budget_exhausted",
          budgetMs: 4000,
          error: budgetCut,
        }),
      ),
    ).toEqual({ state: "not_counted", reason: "budget_exhausted" });
    expect(
      settledTermDecisionCounts(
        relaxedTopUpOutcome({
          status: "complete",
          value: Result.err(budgetCut),
        }),
      ),
    ).toEqual({ state: "not_counted", reason: "failed" });
  });
});

describe("a search answer kept for the next caller", () => {
  const page = {
    hits: [],
    facets: null,
    total: SEARCH_TOTAL_NOT_COUNTED,
    nextCursor: null,
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    pageReach: SEARCH_PAGE_REACH.REACHED,
    queryUsed: "smlouva",
    warnings: [],
    hitOrder: "all_words_first" as const,
    relaxedHitCount: 0,
    termDecisionCounts: null,
  };
  const countsNotCounted = {
    termDecisionCounts: { state: "not_counted", reason: "budget_exhausted" },
    facets: { state: "not_due" },
    queryExpansion: { state: "complete" },
  } as const satisfies CaseLawAnswerParts;
  const everyPartRead = {
    termDecisionCounts: { state: "complete" },
    facets: { state: "not_due" },
    queryExpansion: { state: "complete" },
  } as const satisfies CaseLawAnswerParts;

  test.each([
    {
      name: "requested counts not counted are read again",
      parts: countsNotCounted,
      runs: 2,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    },
    {
      name: "every requested part read is kept",
      parts: everyPartRead,
      runs: 1,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    },
    {
      name: "a partial scan that read empty is retried for the next caller",
      parts: everyPartRead,
      runs: 2,
      paginationOutcome: caseLawPageOutcome({
        scan: SEARCH_PAGINATION_COMPLETE,
        partialMatches: relaxedPhaseOutcome(
          {
            provider: "index",
            candidates: 0,
            shown: 0,
            nextCursor: {
              score: 0,
              id: "boundary",
              sort: "relevance",
              windowStart: 100,
            },
          },
          SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        ),
      }),
    },
  ])("$name", async ({ parts, runs, paginationOutcome }) => {
    const answer = { ...page, paginationOutcome };
    const answers = createCaseLawSearchAnswers(() => 0);
    let ran = 0;
    const search = async () =>
      await answerCaseLawSearch({
        answers,
        key: "CZE:smlouva",
        signal: undefined,
        run: async (reportAnswerParts) => {
          ran += 1;
          reportAnswerParts(parts);
          return await Promise.resolve(structuredClone(answer));
        },
      });

    expect(await search()).toEqual(answer);
    expect(await search()).toEqual(answer);
    expect(ran).toBe(runs);
  });
});
