import { describe, expect, test } from "bun:test";

import { SEARCH_TOTAL_NOT_COUNTED } from "@stll/api-contract/search";

import { decisionFilterRail } from "@/features/case-law/decision-filter-facets.logic";
import type { SearchDescription } from "@/features/case-law/queries/decisions";

import {
  type SearchDescriptionRead,
  searchDescriptionState,
} from "./search-description-state.logic";

const BROWSE = { country: [], court: [], year: [] };

const description = (count: number): SearchDescription => ({
  facets: {
    court: [],
    courtYear: null,
    year: [{ value: "2024", label: null, count }],
    decisionType: [],
    source: [],
    language: [],
  },
  total: { type: "estimate", count },
});

const read = (
  overrides: Partial<SearchDescriptionRead>,
): SearchDescriptionRead => ({
  data: undefined,
  isPlaceholderData: false,
  isError: false,
  isFetching: false,
  ...overrides,
});

const retry = () => undefined;

const stateOf = (readState: Partial<SearchDescriptionRead>, searching = true) =>
  searchDescriptionState({ searching, read: read(readState), onRetry: retry });

describe("a search's description state", () => {
  test("a browse listing describes nothing, whatever the query holds", () => {
    expect(stateOf({ data: description(3) }, false)).toEqual({
      type: "browsing",
    });
  });

  test("the first description is pending until it answers", () => {
    expect(stateOf({ isFetching: true })).toEqual({ type: "pending" });
    expect(stateOf({ data: description(3) })).toEqual({
      type: "answered",
      description: description(3),
    });
  });

  test("an earlier search's description is kept, as refreshing, beside a new page", () => {
    const kept = stateOf({
      data: description(3),
      isPlaceholderData: true,
      isFetching: true,
    });
    expect(kept).toEqual({ type: "refreshing", description: description(3) });
    // The rail draws the kept facets, marked as not this search's.
    expect(
      decisionFilterRail({ browse: BROWSE, description: kept }),
    ).toMatchObject({
      type: "refreshing",
      facets: { year: description(3).facets?.year },
    });
  });

  test("a failure is this search's own, even while an earlier one's is kept", () => {
    expect(
      stateOf({ data: description(3), isPlaceholderData: true, isError: true }),
    ).toEqual({ type: "failed", retrying: false, onRetry: retry });
  });

  test("a retry is retrying until it answers, then answered", () => {
    expect(stateOf({ isError: true })).toMatchObject({
      type: "failed",
      retrying: false,
    });
    expect(stateOf({ isError: true, isFetching: true })).toMatchObject({
      type: "failed",
      retrying: true,
    });
    expect(stateOf({ data: description(5) })).toEqual({
      type: "answered",
      description: description(5),
    });
    expect(
      decisionFilterRail({
        browse: BROWSE,
        description: stateOf({ isError: true, isFetching: true }),
      }),
    ).toMatchObject({ type: "unavailable", retrying: true });
  });

  test("a description with no facets draws the corpus's, with its own count", () => {
    const answered = stateOf({
      data: { facets: null, total: SEARCH_TOTAL_NOT_COUNTED },
    });
    expect(answered).toEqual({
      type: "answered",
      description: { facets: null, total: SEARCH_TOTAL_NOT_COUNTED },
    });
    expect(
      decisionFilterRail({ browse: BROWSE, description: answered }),
    ).toEqual(
      decisionFilterRail({ browse: BROWSE, description: { type: "browsing" } }),
    );
  });
});
