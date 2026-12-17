import { describe, expect, test } from "bun:test";

import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";

import { fakeCorpusQueryEngine } from "./fake-corpus-query";

const engine = fakeCorpusQueryEngine(
  CORPUS_INDEX_MANIFESTS.case_law_v11.engine.indexConfig,
);

const holding = (...terms: string[]) => ({
  document_id: "doc 1",
  court: "Nejvyšší soud",
  is_opening: true,
  decision_terms: terms,
  text: "Krátký text",
});

const queryString = (query: string, defaultOperator?: "AND" | "OR") => ({
  type: "dsl" as const,
  query: {
    query_string: {
      query,
      ...(defaultOperator === undefined
        ? {}
        : { default_operator: defaultOperator }),
    },
  },
});

describe("the fake engine's query reading", () => {
  test("reads a complement: NOT negates the whole group after it", () => {
    const query =
      'is_opening:true AND NOT ((decision_terms:"a") AND (decision_terms:"b"))';

    expect(engine.matches(query, holding("a"))).toBe(true);
    expect(engine.matches(query, holding("a", "b"))).toBe(false);
    expect(
      engine.matches(
        'is_opening:true AND NOT is_opening:false AND ((decision_terms:"a") AND (decision_terms:"b"))',
        holding("a", "b"),
      ),
    ).toBe(true);
  });

  test("joins juxtaposed terms by the clause's default operator: AND when sent bare, the engine's OR when a clause names none", () => {
    const pair = 'decision_terms:"a" decision_terms:"b"';

    expect(engine.matches(pair, holding("a"))).toBe(false);
    expect(engine.matches(queryString(pair, "AND"), holding("a"))).toBe(false);
    expect(engine.matches(queryString(pair, "OR"), holding("a"))).toBe(true);
    expect(engine.matches(queryString(pair), holding("a"))).toBe(true);
    // AND binds before OR, juxtaposed or explicit.
    expect(
      engine.matches(
        'decision_terms:"x" OR decision_terms:"a" decision_terms:"b"',
        holding("x"),
      ),
    ).toBe(true);
    expect(
      engine.matches(
        queryString(
          'decision_terms:"x" decision_terms:"a" AND decision_terms:"b"',
        ),
        holding("a"),
      ),
    ).toBe(false);
  });

  test("reads a raw field as whole values and a tokenized one as folded words", () => {
    expect(engine.matches('document_id:"doc 1"', holding())).toBe(true);
    expect(engine.matches("document_id:doc", holding())).toBe(false);
    expect(engine.matches('court:"nejvyšší soud"', holding())).toBe(false);
    expect(engine.matches("text:kratky", holding())).toBe(true);
    expect(engine.matches('text:"krátký text"', holding())).toBe(true);
    expect(engine.matches('text:"text krátký"', holding())).toBe(false);
    // A bare value reaches the default search fields.
    expect(engine.matches('"krátký"', holding())).toBe(true);
    expect(engine.matches('"dlouhý"', holding())).toBe(false);
    expect(engine.matches('document_id: IN ["doc 0" "doc 1"]', holding())).toBe(
      true,
    );
    expect(engine.matches('document_id: IN ["doc 0"]', holding())).toBe(false);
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

    expect(engine.matches(query, holding("a", "b"))).toBe(true);
    expect(engine.matches(query, holding("a"))).toBe(false);
  });

  test("refuses what it cannot read rather than matching by accident", () => {
    expect(() =>
      engine.matches({ type: "dsl", query: { match_all: {} } }, holding("a")),
    ).toThrow("The fake engine reads no clause");
    expect(() => engine.matches('decision_terms:"a', holding("a"))).toThrow(
      "An unclosed quote",
    );
    expect(() => engine.matches("unmapped:a", holding("a"))).toThrow(
      "The index maps no field unmapped",
    );
    expect(() => engine.matches("language_group_key:a", holding("a"))).toThrow(
      "The index does not index language_group_key",
    );
  });
});

describe("the fake engine's aggregations", () => {
  const documents = [
    { ...holding("a"), document_id: "doc 1", court: "Ústavní soud" },
    { ...holding("a"), document_id: "doc 1", court: "Ústavní soud" },
    { ...holding("a", "b"), document_id: "doc 2", court: "Nejvyšší soud" },
    { ...holding("b"), document_id: "doc 3", court: "Nejvyšší soud" },
    { ...holding("a"), document_id: "doc 4", court: "Krajský soud" },
  ];

  test("count distinct values over the documents the query and filter match", () => {
    expect(
      engine.aggregate(
        {
          query: 'decision_terms:"a"',
          filter: "is_opening:true",
          aggs: { decisions: { cardinality: { field: "document_id" } } },
        },
        documents,
      ),
    ).toEqual({ decisions: { value: 3 } });
  });

  test("bucket terms in their order, nested aggregations within each, the rest counted", () => {
    expect(
      engine.aggregate(
        {
          query: "is_opening:true",
          aggs: {
            court: {
              terms: { field: "court", size: 2 },
              aggs: { decisions: { cardinality: { field: "document_id" } } },
            },
            byKey: { terms: { field: "court", order: { _key: "asc" } } },
          },
        },
        documents,
      ),
    ).toEqual({
      court: {
        buckets: [
          { key: "Nejvyšší soud", doc_count: 2, decisions: { value: 2 } },
          { key: "Ústavní soud", doc_count: 2, decisions: { value: 1 } },
        ],
        sum_other_doc_count: 1,
        doc_count_error_upper_bound: 0,
      },
      byKey: {
        buckets: [
          { key: "Krajský soud", doc_count: 1 },
          { key: "Nejvyšší soud", doc_count: 2 },
          { key: "Ústavní soud", doc_count: 2 },
        ],
        sum_other_doc_count: 0,
        doc_count_error_upper_bound: 0,
      },
    });
  });
});
