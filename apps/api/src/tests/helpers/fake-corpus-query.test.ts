import { describe, expect, test } from "bun:test";

import { matchesCorpusQuery } from "./fake-corpus-query";

const holding = (...terms: string[]) => ({
  is_opening: true,
  decision_terms: terms,
  text: "Krátký text",
});

describe("the fake engine's query reading", () => {
  test("reads a complement: NOT negates the whole group after it", () => {
    const query =
      'is_opening:true AND NOT ((decision_terms:"a") AND (decision_terms:"b"))';

    expect(matchesCorpusQuery(query, holding("a"))).toBe(true);
    expect(matchesCorpusQuery(query, holding("a", "b"))).toBe(false);
    expect(
      matchesCorpusQuery(
        'is_opening:true AND NOT is_opening:false AND ((decision_terms:"a") AND (decision_terms:"b"))',
        holding("a", "b"),
      ),
    ).toBe(true);
  });

  test("binds AND before OR, reads juxtaposition as AND, and bare values on the text", () => {
    expect(
      matchesCorpusQuery(
        'decision_terms:"x" OR decision_terms:"a" decision_terms:"b"',
        holding("a"),
      ),
    ).toBe(false);
    expect(matchesCorpusQuery('"krátký"', holding())).toBe(true);
    expect(matchesCorpusQuery('"dlouhý"', holding())).toBe(false);
  });

  test("counts a bool's should clauses against its minimum, beside its filter", () => {
    const query = {
      type: "dsl" as const,
      query: {
        bool: {
          filter: [{ query_string: { query: "is_opening:true" } }],
          should: [
            { query_string: { query: 'decision_terms:"a"' } },
            { query_string: { query: 'decision_terms:"b"' } },
          ],
          minimum_should_match: 2,
        },
      },
    };

    expect(matchesCorpusQuery(query, holding("a", "b"))).toBe(true);
    expect(matchesCorpusQuery(query, holding("a"))).toBe(false);
  });

  test("refuses what it cannot read rather than matching by accident", () => {
    expect(() =>
      matchesCorpusQuery(
        { type: "dsl", query: { match_all: {} } },
        holding("a"),
      ),
    ).toThrow("The fake engine reads no clause");
    expect(() => matchesCorpusQuery('decision_terms:"a', holding("a"))).toThrow(
      "An unclosed quote",
    );
  });
});
