import { describe, expect, test } from "bun:test";

import { corpusEngineAnswerOf } from "@/api/lib/legal-search/corpus-engine-answer";

describe("the engine's own account of an answer", () => {
  test("a native answer gives its time in microseconds and its hit count", () => {
    expect(
      corpusEngineAnswerOf({
        num_hits: 42,
        hits: [],
        elapsed_time_micros: 1234,
      }),
    ).toEqual({ engineMs: 1.234, numHits: 42, splits: null });
  });

  test("an ES-compatible answer gives its time in milliseconds, its total and the splits it searched", () => {
    expect(
      corpusEngineAnswerOf({
        took: 87,
        _shards: { total: 12, successful: 12, skipped: 0, failed: 0 },
        hits: { total: { value: 300, relation: "eq" }, hits: [] },
      }),
    ).toEqual({ engineMs: 87, numHits: 300, splits: 12 });
  });

  test("an aggregation that tracks no total has no hit count", () => {
    expect(
      corpusEngineAnswerOf({
        took: 3,
        _shards: { total: 2, successful: 2, skipped: 0, failed: 0 },
        aggregations: {},
      }),
    ).toEqual({ engineMs: 3, numHits: null, splits: 2 });
  });

  test.each([
    { name: "not an object", response: "ok" },
    { name: "negative", response: { took: -1, num_hits: -2 } },
    { name: "not finite", response: { took: Number.NaN } },
    {
      name: "strings",
      response: { took: "5", num_hits: "1", _shards: { total: "2" } },
    },
  ])(
    "a value the answer does not carry as a count is absent ($name)",
    ({ response }) => {
      expect(corpusEngineAnswerOf(response)).toEqual({
        engineMs: null,
        numHits: null,
        splits: null,
      });
    },
  );
});
