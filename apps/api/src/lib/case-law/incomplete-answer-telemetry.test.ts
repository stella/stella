import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PHASE_NOT_DUE,
} from "@stll/api-contract/search";

import {
  reportCaseLawIncompleteAnswer,
  reportCaseLawSearchStops,
} from "@/api/lib/case-law/incomplete-answer-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

describe("case-law incomplete-answer telemetry", () => {
  let recording: RecordingLogger;

  beforeEach(() => {
    recording = installRecordingLogger();
  });

  afterEach(() => {
    recording.restore();
  });

  test("emits the typed surface, reason and count", () => {
    reportCaseLawIncompleteAnswer({
      surface: "search",
      reason: "pagination_truncated",
      count: 2,
    });

    expect(recording.records).toEqual([
      {
        severityText: "INFO",
        message: "case_law.answer.incomplete",
        attributes: {
          surface: "search",
          reason: "pagination_truncated",
          count: 2,
        },
      },
    ]);
  });

  test("does not emit an empty count", () => {
    reportCaseLawIncompleteAnswer({
      surface: "research",
      reason: "passage_budget",
      count: 0,
    });
    expect(recording.records).toEqual([]);
  });

  const finished = (
    outcome:
      | typeof SEARCH_PAGINATION_COMPLETE
      | typeof SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  ) => ({ state: "finished", outcome }) as const;

  test.each([
    {
      name: "a scan that read everything",
      phases: {
        scan: SEARCH_PAGINATION_COMPLETE,
        partialMatches: SEARCH_PHASE_NOT_DUE,
      },
      reason: null,
    },
    {
      name: "a full-match scan that spent its budget",
      phases: {
        scan: SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
        partialMatches: SEARCH_PHASE_NOT_DUE,
      },
      reason: "scan_budget_spent",
    },
    {
      name: "a partial-match pass that spent its budget after a full scan",
      phases: {
        scan: SEARCH_PAGINATION_COMPLETE,
        partialMatches: finished(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET),
      },
      reason: "scan_budget_spent",
    },
    {
      name: "a cursor that could not carry its groups",
      phases: {
        scan: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
        partialMatches: finished(SEARCH_PAGINATION_COMPLETE),
      },
      reason: "pagination_truncated",
    },
    {
      name: "a page that found nothing yet and reads on",
      phases: {
        scan: SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        partialMatches: SEARCH_PHASE_NOT_DUE,
      },
      reason: "empty_page_continued",
    },
  ] as const)("counts the stop of $name once", ({ phases, reason }) => {
    reportCaseLawSearchStops(phases);
    expect(
      recording.records.map(({ attributes }) => attributes?.["reason"]),
    ).toEqual(reason === null ? [] : [reason]);
  });
});
