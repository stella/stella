import { Result } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CORPUS_INDEX_INCOMPLETE_ANSWER,
  getCorpusIndexClient,
  MULTI_SEARCH_MAX_BYTES,
  multiSearchAggregations,
  multiSearchBatches,
} from "@/api/lib/legal-search/corpus-index-client";
import { isRecord } from "@/api/lib/type-guards";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();

type SentRequest = {
  path: string;
  body: string;
  keepalive: boolean | undefined;
};

let sent: SentRequest[];
/** The engine's answer to a request, by its body: batches go out together. */
let answerFor: (body: string) => Response;

beforeEach(() => {
  sent = [];
  answerFor = () => Response.json({ responses: [] });
  const stub = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const body = typeof init?.body === "string" ? init.body : "";
    sent.push({ path: url.pathname, body, keepalive: init?.keepalive });
    return await Promise.resolve(answerFor(body));
  };
  testFetchState.set(
    Object.assign(stub, { preconnect: globalThis.fetch.preconnect }),
  );
});

const ASKED = { term_coverage: { terms: { field: "document_id" } } };
const BUCKETS = {
  buckets: [{ key: "a", doc_count: 1 }],
  sum_other_doc_count: 0,
  doc_count_error_upper_bound: 0,
};
const WHOLE = {
  status: 200,
  took: 4,
  timed_out: false,
  _shards: { total: 3, successful: 3, skipped: 0, failed: 0 },
  aggregations: { term_coverage: BUCKETS },
};

describe("one search's answer inside a multi-search", () => {
  test("a whole answer reads as its aggregations", () => {
    const read = multiSearchAggregations({ item: WHOLE, asked: ASKED });
    expect(Result.isOk(read) && read.value).toEqual({
      term_coverage: BUCKETS,
    });
  });

  test.each([
    ["not an object", CORPUS_INDEX_INCOMPLETE_ANSWER.missingShards, null],
    [
      "no shard count",
      CORPUS_INDEX_INCOMPLETE_ANSWER.missingShards,
      { ...WHOLE, _shards: undefined },
    ],
    [
      "a shard count without failures",
      CORPUS_INDEX_INCOMPLETE_ANSWER.missingShards,
      { ...WHOLE, _shards: { total: 3, successful: 3 } },
    ],
    [
      "timed out",
      CORPUS_INDEX_INCOMPLETE_ANSWER.timedOut,
      { ...WHOLE, timed_out: true },
    ],
    [
      "no timeout flag",
      CORPUS_INDEX_INCOMPLETE_ANSWER.timedOut,
      { ...WHOLE, timed_out: undefined },
    ],
    [
      "a failed shard",
      CORPUS_INDEX_INCOMPLETE_ANSWER.shardFailure,
      { ...WHOLE, _shards: { total: 3, successful: 2, failed: 1 } },
    ],
    [
      "no aggregations",
      CORPUS_INDEX_INCOMPLETE_ANSWER.missingAggregation,
      { ...WHOLE, aggregations: undefined },
    ],
    [
      "without the aggregation it was asked for",
      CORPUS_INDEX_INCOMPLETE_ANSWER.missingAggregation,
      { ...WHOLE, aggregations: { other: BUCKETS } },
    ],
  ])("an answer with %s fails as %s", (_, reason, item) => {
    const read = multiSearchAggregations({ item, asked: ASKED });
    expect(Result.isError(read) && read.error.incompleteAnswer).toBe(reason);
  });

  test.each([
    [400, "answered" as const],
    [404, "index_missing" as const],
    [503, "unreachable" as const],
  ])("an engine error %d fails that search alone, as %s", (status, reach) => {
    const read = multiSearchAggregations({
      item: { status, error: { reason: "refused" } },
      asked: ASKED,
    });
    if (Result.isOk(read)) {
      throw new Error("an engine error read as an answer");
    }
    expect(read.error.status).toBe(status);
    expect(read.error.reach).toBe(reach);
    expect(read.error.incompleteAnswer).toBeUndefined();
  });
});

describe("splitting a multi-search at the body limit", () => {
  // Two bytes in UTF-8 and one character: a limit counted in characters
  // would put twice the bytes in one request.
  const lineOf = (bytes: number) => ({ line: "č".repeat(bytes / 2) });

  test("searches that fill the limit exactly share one request", () => {
    const searches = [
      lineOf(MULTI_SEARCH_MAX_BYTES / 2),
      lineOf(MULTI_SEARCH_MAX_BYTES / 2),
    ];
    expect(multiSearchBatches(searches)).toEqual([searches]);
  });

  test("one byte past the limit starts the next request", () => {
    const half = lineOf(MULTI_SEARCH_MAX_BYTES / 2);
    const otherHalf = lineOf(MULTI_SEARCH_MAX_BYTES / 2);
    const oneByte = { line: "x" };
    expect(multiSearchBatches([half, otherHalf, oneByte])).toEqual([
      [half, otherHalf],
      [oneByte],
    ]);
    // Half the limit in characters past the half in bytes: one byte over.
    const halfAndOne = { line: `${"č".repeat(MULTI_SEARCH_MAX_BYTES / 4)}x` };
    expect(Buffer.byteLength(half.line + halfAndOne.line)).toBe(
      MULTI_SEARCH_MAX_BYTES + 1,
    );
    expect(multiSearchBatches([half, halfAndOne])).toEqual([
      [half],
      [halfAndOne],
    ]);
  });

  test("searches keep their order, and only a search alone exceeds the limit", async () => {
    await assertProperty(
      "searches keep their order, and only a search alone exceeds the limit",
      fc.property(
        fc.array(fc.integer({ min: 1, max: MULTI_SEARCH_MAX_BYTES / 2 + 10 }), {
          maxLength: 12,
        }),
        (sizes) => {
          const searches = sizes.map((size, position) => ({
            line: "x".repeat(size),
            position,
          }));
          const batches = multiSearchBatches(searches);
          expect(batches.flat()).toEqual(searches);
          for (const batch of batches) {
            const bytes = batch.reduce(
              (sum, { line }) => sum + Buffer.byteLength(line),
              0,
            );
            expect(batch.length === 1 || bytes <= MULTI_SEARCH_MAX_BYTES).toBe(
              true,
            );
          }
          // Greedy: no batch could have taken the next one's first search.
          for (const [index, batch] of batches.slice(0, -1).entries()) {
            const next = batches.at(index + 1)?.at(0)?.line ?? "";
            const bytes = batch.reduce(
              (sum, { line }) => sum + Buffer.byteLength(line),
              0,
            );
            expect(bytes + Buffer.byteLength(next)).toBeGreaterThan(
              MULTI_SEARCH_MAX_BYTES,
            );
          }
        },
      ),
    );
  });
});

describe("an aggregation batch", () => {
  const read = async (queries: readonly string[]) =>
    await getCorpusIndexClient("q09").aggregateBatch({
      observer: "unobserved",
      indexId: "case_law_v11_cze",
      aggregations: queries.map((query, term) => ({
        query,
        aggs: ASKED,
        term,
      })),
    });

  test("pairs every answer with the aggregation it answers, each failing on its own", async () => {
    answerFor = () =>
      Response.json({
        responses: [
          WHOLE,
          { ...WHOLE, timed_out: true },
          { status: 400, error: { reason: "unknown field" } },
        ],
      });
    const answered = await read(["alpha", "beta", "gamma"]);
    expect(sent).toHaveLength(1);
    expect(sent.at(0)?.path).toBe("/api/v1/_elastic/_msearch");
    expect(sent.at(0)?.keepalive).toBeUndefined();
    expect(
      answered.map(({ aggregation, answer }) => [
        aggregation.term,
        Result.isOk(answer)
          ? "ok"
          : (answer.error.incompleteAnswer ?? answer.error.status),
      ]),
    ).toEqual([
      [0, "ok"],
      [1, CORPUS_INDEX_INCOMPLETE_ANSWER.timedOut],
      [2, 400],
    ]);
  });

  test.each([
    ["fewer responses than searches", { responses: [WHOLE, WHOLE] }],
    [
      "more responses than searches",
      { responses: [WHOLE, WHOLE, WHOLE, WHOLE] },
    ],
    ["no responses array", { error: "unexpected" }],
  ])("an answer with %s fails every search it carried", async (_, body) => {
    answerFor = () => Response.json(body);
    const answered = await read(["alpha", "beta", "gamma"]);
    expect(answered.map(({ aggregation }) => aggregation.term)).toEqual([
      0, 1, 2,
    ]);
    expect(answered.every(({ answer }) => Result.isError(answer))).toBe(true);
  });

  test("a filter narrows every search of the batch in a clause of its own", async () => {
    answerFor = () => Response.json({ responses: [WHOLE, WHOLE] });
    await getCorpusIndexClient("q09").aggregateBatch({
      observer: "unobserved",
      indexId: "case_law_v11_cze",
      filter: "jurisdiction:CZE",
      aggregations: ["alpha OR beta", "gamma"].map((query) => ({
        query,
        aggs: ASKED,
      })),
    });
    const lines = (sent.at(0)?.body ?? "").trimEnd().split("\n");
    const queryOf = (line: string | undefined): unknown => {
      const search: unknown = JSON.parse(line ?? "null");
      return isRecord(search) ? search["query"] : undefined;
    };
    const filtered = (query: string) => ({
      bool: {
        must: [{ query_string: { query, default_operator: "AND" } }],
        filter: [
          {
            query_string: {
              query: "jurisdiction:CZE",
              default_operator: "AND",
              lenient: true,
            },
          },
        ],
      },
    });
    expect([queryOf(lines[1]), queryOf(lines[3])]).toEqual([
      filtered("alpha OR beta"),
      filtered("gamma"),
    ]);
  });

  test("a request that failed as a whole fails every search it carried", async () => {
    answerFor = () => new Response("overloaded", { status: 500 });
    const answered = await read(["alpha", "beta"]);
    expect(
      answered.map(
        ({ answer }) => Result.isError(answer) && answer.error.status,
      ),
    ).toEqual([500, 500]);
  });

  test("a search over the body limit goes alone, on a connection not kept", async () => {
    answerFor = (body) =>
      Buffer.byteLength(body) > MULTI_SEARCH_MAX_BYTES
        ? new Response("payload too large", { status: 413 })
        : Response.json({ responses: [WHOLE] });
    const answered = await read([
      "alpha",
      `text:"${"x".repeat(MULTI_SEARCH_MAX_BYTES)}"`,
      "gamma",
    ]);
    expect(sent).toHaveLength(3);
    // Only the over-size request leaves its connection unpooled.
    expect(
      sent
        .map(({ body, keepalive }) => [
          Buffer.byteLength(body) > MULTI_SEARCH_MAX_BYTES,
          keepalive,
        ])
        .toSorted(([left], [right]) => Number(left) - Number(right)),
    ).toEqual([
      [false, undefined],
      [false, undefined],
      [true, false],
    ]);
    expect(
      answered.map(({ aggregation, answer }) => [
        aggregation.term,
        Result.isOk(answer) ? "ok" : answer.error.status,
      ]),
    ).toEqual([
      [0, "ok"],
      [1, 413],
      [2, "ok"],
    ]);
  });
});
