import { Result } from "better-result";
import { SQL } from "bun";
import { describe, expect, spyOn, test } from "bun:test";

import {
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
} from "@stll/api-contract/search";

import { createCorpusSearchAdmission } from "@/api/lib/legal-search/corpus-index-admission";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_PAGE_WINDOW_CAP,
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { createPublicSearchCoalescer } from "@/api/lib/legal-search/public-search-coalescer";
import { LIMITS } from "@/api/lib/limits";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { concurrencyBusyError } from "@/api/lib/rate-limit/concurrency-lease";
import { isRecord } from "@/api/lib/type-guards";
import {
  requestSlotWait,
  runPublicSearch,
} from "@/api/mcp/public-read-request";
import { mcpToolLatencyBudgetMs } from "@/api/mcp/tool-latency-budgets";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import { structuredErrorResult, toolDataResult } from "@/api/mcp/tool-utils";
import { testAppliedProjectionsFor } from "@/api/tests/helpers/corpus-projection-revisions";
import { createManualTiming } from "@/api/tests/helpers/fake-public-read-slots";

type Data = Record<string, unknown>;

const fieldOf = (value: unknown, field: string): unknown =>
  isRecord(value) ? value[field] : null;

const errorOf = (response: unknown) => fieldOf(response, "error");

const search = async (
  execute: () => Promise<InternalToolResult<Data>>,
  clock?: () => number,
) =>
  await runPublicSearch({
    toolName: "search_case_law",
    context: {
      testDependencies: clock === undefined ? {} : { publicSearchClock: clock },
    },
    execute,
  });

const answeredTimeout = () =>
  structuredErrorResult({
    code: "public_read_timeout",
    message: "Case-law search exceeded its time budget.",
    retryable: true,
  });

/**
 * An engine with its one slot taken, and one clock for the search and the
 * queue that only the search's own steps move.
 */
const fullEngine = async () => {
  const clock = { ms: 0 };
  const engine = createCorpusSearchAdmission({
    slots: 1,
    now: () => clock.ms,
  });
  const held = await engine.acquire({
    waitLimit: new AbortController().signal,
  });
  /** One engine read that waits `ms` for a slot and leaves unadmitted. */
  const starve = async (ms: number) => {
    const limit = new AbortController();
    const queued = engine.acquire({ waitLimit: limit.signal });
    clock.ms += ms;
    limit.abort();
    expect(await queued).toMatchObject({ type: "refused" });
  };
  return {
    clock,
    starve,
    release: () => {
      if (held.type === "admitted") {
        held.release();
      }
    },
  };
};

describe("a public search answers inside its call", () => {
  test.each([
    {
      name: "a complete page",
      answer: () => toolDataResult<Data, Data>({ results: [] }),
    },
    ...[
      SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
      SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
    ].map((paginationOutcome) => ({
      name: `a page that stopped on ${paginationOutcome.reason}, which says so`,
      answer: () =>
        toolDataResult<Data, Data>({
          results: [],
          nextCursor: "cursor-for-the-rest",
          paginationOutcome,
        }),
    })),
    {
      name: "an engine refusal narrowing cannot help",
      answer: () =>
        structuredErrorResult({
          code: "upstream_unavailable",
          message: "Case-law search is temporarily unavailable",
          retryable: true,
        }),
    },
  ])("$name is the answer as the search gave it", async ({ answer }) => {
    const given = answer();
    expect(await search(async () => await Promise.resolve(given))).toBe(given);
  });

  // A page reads on up to its window cap while another window fits before its
  // answer deadline. At 1500 and 2000 ms a round, one more window would fit
  // before the call's own deadline: the read-on share ends those pages.
  test.each([
    { roundMs: 1000, windows: CORPUS_INDEX_PAGE_WINDOW_CAP },
    { roundMs: 1500, windows: 2 },
    { roundMs: 2000, windows: 1 },
  ])(
    "a search whose windows hold nothing to show reads on until its answer deadline and answers empty_page with a cursor: $roundMs ms a round",
    async ({ roundMs, windows }) => {
      expect(CORPUS_INDEX_PAGE_WINDOW_CAP).toBeGreaterThan(2);
      const rounds = LIMITS.corpusIndexSearchMaxRounds;
      const client = getCorpusIndexClient("q09");
      const scan = spyOn(client, "scoredSearch").mockImplementation(
        async ({ from, size }) =>
          await Promise.resolve(
            Result.ok({
              numHits: LIMITS.corpusIndexSearchScanLimit,
              hits: Array.from({ length: size }, (_, index) => ({
                fields: { document_id: `refused-${String(from + index)}` },
                score: 1,
              })),
            }),
          ),
      );
      const clock = spyOn(performance, "now").mockImplementation(
        () => 10_000 + scan.mock.calls.length * roundMs,
      );
      try {
        const response = await runWithinRequestLatencyBudget(
          {
            label: "search_legislation",
            budgetMs: mcpToolLatencyBudgetMs("search_legislation"),
            startedAtMs: 10_000,
          },
          async () =>
            await runPublicSearch({
              toolName: "search_legislation",
              context: { testDependencies: {} },
              execute: async () => {
                const page = await readCorpusIndexSearchPage({
                  scanTransport: SCORED_SCAN_TRANSPORT,
                  observer: "unobserved",
                  cluster: "q09",
                  indexId: "legislation_v2_cze",
                  query: "text:smlouva",
                  limit: 10,
                  order: RELEVANCE_ORDER,
                  parsedCursor: null,
                  snippetFields: [],
                  projectionRevisionField: "projection_revision",
                  hitSplitFields: null,
                  extractId: (hit) =>
                    typeof hit["document_id"] === "string"
                      ? hit["document_id"]
                      : null,
                  extractSnippet: () => null,
                  unseenScoreUpperBound: (score) => score,
                  // Every candidate is refused, as by a filter only Postgres
                  // checks.
                  rankCandidates: async (
                    probes,
                    { selectAppliedCandidates },
                  ) => {
                    selectAppliedCandidates(testAppliedProjectionsFor(probes));
                    return await Promise.resolve({
                      context: null,
                      groups: [],
                      revisionById: new Map(),
                      ranked: [],
                    });
                  },
                });
                return toolDataResult<Data, Data>({
                  paginationOutcome: page.paginationOutcome,
                  windowStart: page.nextCursor?.windowStart,
                });
              },
            }),
        );
        const data = fieldOf(response, "data");
        expect(fieldOf(data, "paginationOutcome")).toEqual(
          SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        );
        expect(fieldOf(data, "windowStart")).toBe(
          windows * rounds * LIMITS.corpusIndexSearchCandidateLimit,
        );
        expect(scan).toHaveBeenCalledTimes(windows * rounds);
      } finally {
        clock.mockRestore();
        scan.mockRestore();
      }
    },
  );

  test.each([
    { shape: "an answered timeout", read: answeredTimeout },
    {
      shape: "a cancelled statement the search threw",
      read: (): InternalToolResult<Data> => {
        throw new SQL.PostgresError("private SQL diagnostics", {
          code: "ERR_POSTGRES_SERVER_ERROR",
          errno: "57014",
          detail: "",
          hint: "",
          severity: "ERROR",
        });
      },
    },
  ])(
    "$shape answers the narrowing timeout, never a repeat",
    async ({ read }) => {
      const response = await search(async () => await Promise.resolve(read()));
      const error = errorOf(response);
      expect(error).toMatchObject({
        code: "public_read_timeout",
        retryable: false,
      });
      expect(fieldOf(error, "retryAfterMs")).toBeUndefined();
      const hint = fieldOf(error, "hint");
      expect(hint).toContain("Do not repeat it unchanged");
      expect(hint).toContain("use fewer queries");
      expect(JSON.stringify(response)).not.toContain("SQL diagnostics");
    },
  );

  test.each([
    { shape: "one read that waited out the search", waits: [19_000] },
    {
      shape: "reads that waited one after another, none for most of it",
      waits: [5000, 5000, 5000, 4000],
    },
  ])(
    "a search whose engine reads never got a slot is busy, not a timeout: $shape",
    async ({ waits }) => {
      const engine = await fullEngine();
      const response = await search(
        async () => {
          for (const ms of waits) {
            // db-await-in-loop: the reads come one after another.
            await engine.starve(ms);
          }
          engine.clock.ms += 500;
          return answeredTimeout();
        },
        () => engine.clock.ms,
      );
      const error = errorOf(response);
      expect(error).toMatchObject({
        code: "action_concurrency_busy",
        retryable: true,
      });
      const retryAfterMs = fieldOf(error, "retryAfterMs");
      expect(typeof retryAfterMs).toBe("number");
      expect(Number(retryAfterMs)).toBeGreaterThanOrEqual(1000);
      expect(Number(retryAfterMs)).toBeLessThanOrEqual(15_000);
      engine.release();
    },
  );

  test("a search that spent its time in its own reads before a short engine wait is a timeout", async () => {
    const engine = await fullEngine();
    const response = await search(
      async () => {
        // Database work of its own, then one engine read that gives up.
        engine.clock.ms += 15_000;
        await engine.starve(4000);
        return answeredTimeout();
      },
      () => engine.clock.ms,
    );
    expect(errorOf(response)).toMatchObject({
      code: "public_read_timeout",
      retryable: false,
    });
    engine.release();
  });

  test("every caller of a shared search that waited on a full engine answers busy", async () => {
    const timing = createManualTiming();
    const performanceNow = spyOn(performance, "now").mockImplementation(() =>
      timing.timing.now(),
    );
    const engine = createCorpusSearchAdmission({
      slots: 1,
      now: timing.timing.now,
    });
    const held = await engine.acquire({
      waitLimit: new AbortController().signal,
    });
    const coalescer = createPublicSearchCoalescer<InternalToolResult<Data>>({
      limits: { maxEntries: 16, maxBytes: 1024 * 1024, ttlMs: 1000 },
      now: () => 0,
      schedule: timing.timing.schedule,
    });
    const caller = async (budgetMs: number) =>
      await runWithinRequestLatencyBudget(
        { label: "search_case_law", budgetMs },
        async () =>
          await search(
            async () =>
              await coalescer.search({
                key: "k",
                cacheable: () => false,
                // One engine read, queued until the last caller leaves.
                run: async (signal) => {
                  await engine.acquire({ waitLimit: signal });
                  return answeredTimeout();
                },
              }),
            timing.timing.now,
          ),
      );
    try {
      const starter = caller(20_000);
      await timing.advance(1000);
      const follower = caller(20_000);
      await timing.advance(20_000);
      for (const response of await Promise.all([starter, follower])) {
        expect(errorOf(response)).toMatchObject({
          code: "action_concurrency_busy",
          retryable: true,
        });
      }
    } finally {
      performanceNow.mockRestore();
      if (held.type === "admitted") {
        held.release();
      }
    }
  });

  test("a caller slot refused inside the search answers busy with when to ask again", async () => {
    const response = await search(async () => {
      throw concurrencyBusyError(700);
    });
    expect(errorOf(response)).toMatchObject({
      code: "action_concurrency_busy",
      retryable: true,
      retryAfterMs: 700,
    });
  });

  test("any other failure is an internal error, not a timeout", async () => {
    const response = await search(async () => {
      throw new TypeError("private detail");
    });
    expect(errorOf(response)).toMatchObject({ code: "internal_error" });
    expect(JSON.stringify(response)).not.toContain("private detail");
  });
});

describe("the wait for a caller slot", () => {
  test("is half the time the call has left", () => {
    const wait = runWithinRequestLatencyBudget(
      { label: "search_case_law", budgetMs: 20_000 },
      requestSlotWait,
    );
    expect(wait.type).toBe("bounded");
    const maxMs = wait.type === "bounded" ? wait.maxMs : 0;
    expect(maxMs).toBeGreaterThan(9000);
    expect(maxMs).toBeLessThanOrEqual(10_000);
  });

  test.each([0, 50, 900])(
    "is one attempt within the time left, with %d ms left",
    (budgetMs) => {
      const clock = spyOn(performance, "now").mockReturnValue(1000);
      try {
        expect(
          runWithinRequestLatencyBudget(
            { label: "search_case_law", budgetMs },
            requestSlotWait,
          ),
        ).toEqual({ type: "once", withinMs: budgetMs });
      } finally {
        clock.mockRestore();
      }
    },
  );
});
