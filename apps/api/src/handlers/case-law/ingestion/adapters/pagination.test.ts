import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import type { FirstPageNumber } from "@stll/case-law-adapters/pagination";
import {
  createPagePaginatedFetch,
  decodeOffsetCursor,
  decodeTraversalCursor,
  defineWalkKind,
  encodeOffsetCursor,
  encodeTraversalCursor,
} from "@stll/case-law-adapters/pagination";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionItem } from "@stll/case-law-ingestion-core/ingestion-types";
import { WALK_WINDOW_REWALK } from "@stll/case-law-ingestion-core/item-build-failure";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  createDocumentReadSequence,
  withPublisherReadRun,
} from "@stll/case-law-ingestion-core/publisher-page";
import { fetchPublisher } from "@stll/case-law-ingestion-core/publisher-retry";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { assertProperty } from "@stll/property-testing";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  mockFetchWithFixtures,
  rejectionOf,
  saveFixture,
} from "@/api/tests/helpers/case-law-adapter-test-utils";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const testFetchState = createTestFetch();

const FIXTURE_NAME = "pagination-test.json";
const HTML_FIXTURE_NAME = "pagination-test-html.json";

type TestItem = { id: number };
type TestResponse = { results: TestItem[]; total: number };

const testResponseSchema = v.object({
  results: v.array(v.object({ id: v.number() })),
  total: v.number(),
});
const isTestResponse = (value: unknown): value is TestResponse =>
  v.is(testResponseSchema, value);

const makeFixture = (items: TestItem[], total: number) =>
  JSON.stringify({ results: items, total });

const itemToDecision = (item: TestItem): IngestionItem => ({
  type: "decision",
  decision: plainTextIngestionResult({
    caseNumber: `CASE-${item.id}`,
    court: "Test Court",
    country: "TST",
    language: "en",
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: {},
    documentAst: {},
    rawHash: `hash-${item.id}`,
  }),
});

const createTestPageFetcher = (opts?: {
  pageSize?: number;
  legacyPageSize?: number;
  firstPage?: FirstPageNumber;
  skipEven?: boolean;
  readItem?: (item: TestItem) => Promise<IngestionItem | null>;
  concurrency?: number;
}) => {
  const pageSize = opts?.pageSize ?? 3;

  return createPagePaginatedFetch<TestResponse>({
    adapterKey: ADAPTER_KEYS.PL_COURTS,
    pageSize,
    legacyPageSize: opts?.legacyPageSize,
    firstPage: opts?.firstPage ?? 1,

    buildRequest: (page) => ({
      url: `https://example.com/test-api?page=${page}`,
    }),

    isResponse: isTestResponse,
    unparseablePage: "retry-once",

    extractItems: (data) => ({
      items: data.results,
      total: data.total,
    }),

    itemConcurrency: opts?.concurrency,
    parseItem: async (raw) => {
      if (opts?.readItem) {
        return await opts.readItem(asTestRaw<TestItem>(raw));
      }
      if (opts?.concurrency) {
        await fetchPublisher(
          `https://example.com/detail/${asTestRaw<TestItem>(raw).id}`,
          {
            adapterKey: ADAPTER_KEYS.PL_COURTS,
            fetchStage: "document",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          },
        );
      }
      const item = asTestRaw<TestItem>(raw);
      if (opts?.skipEven && item.id % 2 === 0) {
        return null;
      }
      return itemToDecision(item);
    },
    rewalkOf: () => WALK_WINDOW_REWALK,
  });
};

const mockFetchFromDataset = (
  items: TestItem[],
): { restore: () => void; requestedPages: number[] } => {
  const originalFetch = globalThis.fetch;
  const requestedPages: number[] = [];

  const mockedFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request): Promise<Response> => {
      const url = (() => {
        if (typeof input === "string") {
          return input;
        }
        if (input instanceof URL) {
          return input.href;
        }
        return input.url;
      })();
      const parsedUrl = new URL(url);
      const page = Number.parseInt(
        parsedUrl.searchParams.get("page") ?? "",
        10,
      );
      const pageSize = Number.parseInt(
        parsedUrl.searchParams.get("pageSize") ?? "",
        10,
      );

      if (Number.isNaN(page) || Number.isNaN(pageSize)) {
        return new Response("Bad request", { status: 400 });
      }

      requestedPages.push(page);
      const start = page * pageSize;
      const results = items.slice(start, start + pageSize);

      return new Response(makeFixture(results, items.length), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    },
    {
      preconnect: originalFetch.preconnect.bind(originalFetch),
    },
  );

  testFetchState.set(mockedFetch);

  return {
    restore: () => {
      testFetchState.restore();
    },
    requestedPages,
  };
};

describe("createPagePaginatedFetch", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  test("parses first page and returns next cursor", async () => {
    const items = Array.from({ length: 3 }, (_, i) => ({
      id: i + 1,
    }));
    await saveFixture(FIXTURE_NAME, makeFixture(items, 10));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher();
    const result = await fetchPage(null, {});
    expect(result.isOk()).toBe(true);

    const page = result.unwrap();
    expect(page.decisions).toHaveLength(3);
    expect(page.decisions[0]?.caseNumber === "CASE-1").toBe(true);
    expect(page.nextCursor).toBe("offset:3");
  });

  test("names the listing request the page was read from", async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 10));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const page = (await createTestPageFetcher()(null, {})).unwrap();

    // The recorder cites this as a fixture's provenance, so it has to be
    // the request that served the listing rather than a URL rebuilt from
    // the same inputs, which could drift from the one actually issued.
    expect(page.sourceUrl).toBe("https://example.com/test-api?page=1");
  });

  test("parks cursor at current offset when exhausted", async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 1));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher();
    const result = await fetchPage(null, {});
    const page = result.unwrap();
    expect(page.nextCursor).toBe("offset:1");
  });

  test("parking at current offset avoids re-processing exhausted items", async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 1));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher({ firstPage: 0 });
    const result = await fetchPage("offset:21", {});
    const page = result.unwrap();
    expect(page.nextCursor).toBe("offset:22");
  });

  test("steps back when page returns zero results (overshoot)", async () => {
    // If the cursor is past the last valid page (API shrank or
    // manual cursor set), the empty response should step back
    // into the valid range instead of parking at an out-of-range
    // cursor forever.
    await saveFixture(FIXTURE_NAME, makeFixture([], 0));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher({ firstPage: 0 });
    const result = await fetchPage("10", {});
    const page = result.unwrap();
    expect(page.decisions).toHaveLength(0);
    expect(page.nextCursor).toBe("offset:27");
  });

  /**
   * The page an adapter refuses is a page nobody read, so it must fail rather
   * than arrive empty: an empty page advances a cursor, and for a traversal
   * it ends the walk it was in. Failing holds the cursor, and the same page
   * is asked for again next cycle.
   */
  test("a refused body fails the page instead of emptying it", async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 10));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 1,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      isResponse: (_value): _value is TestResponse => false,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

    const result = await fetchPage("offset:3", {});

    expect(result.isErr()).toBe(true);
    if (!Result.isError(result)) {
      return;
    }
    expect(result.error).toMatchObject({
      reason: "invalid-shape",
      cursor: "offset:3",
    });
  });

  test("a page that stays unparseable after its retry is the publisher unavailable", async () => {
    await saveFixture(
      HTML_FIXTURE_NAME,
      "<html><body>maintenance</body></html>",
    );
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: HTML_FIXTURE_NAME },
    ]);

    const result = await createTestPageFetcher()(null, {});

    expect(result.isErr()).toBe(true);
    if (!Result.isError(result)) {
      return;
    }
    expect(result.error.stopKind).toBe(INGESTION_STOP_KIND.SOURCE_UNREACHABLE);
  });

  test.each([
    {
      label: "a body challenge on the first attempt",
      responses: [
        () => new Response('<script src="/_Incapsula_Resource"></script>'),
      ],
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    },
    {
      label: "a header-only challenge on the first attempt",
      responses: [
        () => new Response(null, { headers: { "cf-mitigated": "challenge" } }),
      ],
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    },
    {
      label: "a login interstitial on the first attempt",
      responses: [
        () =>
          new Response(
            '<!-- gateway --><html><form><input type="password"></form></html>',
            {
              headers: { "content-type": "text/html" },
            },
          ),
      ],
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    },
    {
      label: "a challenge after a syntax retry",
      responses: [
        () => new Response("{"),
        () => new Response(null, { headers: { "cf-mitigated": "challenge" } }),
      ],
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    },
    {
      label: "an empty listing with Retry-After after a syntax retry",
      responses: [
        () => new Response("{"),
        () =>
          Response.json(
            { results: [], total: 0 },
            { headers: { "retry-after": "30" } },
          ),
      ],
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    },
    {
      label: "an invalid envelope after a syntax retry",
      responses: [() => new Response("{"), () => Response.json({})],
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    },
  ])(
    "holds the cursor and keeps the classification for $label",
    async ({ responses, stopKind }) => {
      let attempts = 0;
      testFetchState.set(
        asFetchMock(
          async () => responses.at(attempts++)?.() ?? Response.json({}),
        ),
      );
      restore = () => {
        testFetchState.restore();
      };

      const result = await createTestPageFetcher()("offset:3", {});

      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toMatchObject({ stopKind, cursor: "offset:3" });
      }
      expect(attempts).toBe(responses.length);
    },
  );

  test("returns error for invalid cursor", async () => {
    const fetchPage = createTestPageFetcher();
    for (const cursor of [
      "not-a-number",
      "offset:12garbage",
      "3garbage",
      "offset:1.9",
      "offset: 1",
      "offset:+1",
      "offset:01",
      "offset:9007199254740992",
    ]) {
      const result = await fetchPage(cursor, {});
      expect(result.isErr()).toBe(true);
    }
  });

  test("supports zero-indexed pages", async () => {
    const items = Array.from({ length: 5 }, (_, i) => ({
      id: i,
    }));
    await saveFixture(FIXTURE_NAME, makeFixture(items, 20));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher({
      pageSize: 5,
      firstPage: 0,
    });

    const result = await fetchPage(null, {});
    const page = result.unwrap();
    expect(page.nextCursor).toBe("offset:5");

    const result0 = await fetchPage("offset:0", {});
    expect(result0.isOk()).toBe(true);
  });

  test("skips items when parseItem returns null", async () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
    await saveFixture(FIXTURE_NAME, makeFixture(items, 3));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const fetchPage = createTestPageFetcher({
      pageSize: 5,
      skipEven: true,
    });

    const result = await fetchPage(null, {});
    const page = result.unwrap();
    expect(page.decisions).toHaveLength(2);
    expect(page.decisions[0]?.caseNumber === "CASE-1").toBe(true);
    expect(page.decisions[1]?.caseNumber === "CASE-3").toBe(true);
    expect(page.nextCursor).toBe("offset:3");
    expect(page.itemBuildFailures).toBeUndefined();
  });

  test("counts explicit item failures while progressing past intentional skips", async () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
    await saveFixture(FIXTURE_NAME, makeFixture(items, 10));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);
    const fetchPage = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 1,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => {
        const item = asTestRaw<TestItem>(raw);
        if (item.id === 2) {
          return {
            type: "item_build_failed",
            decision: null,
            failure: { kind: "unkeyable", reference: "2" },
          };
        }
        return item.id === 3 ? null : itemToDecision(item);
      },
      rewalkOf: () => WALK_WINDOW_REWALK,
    });
    const page = (await fetchPage(null, {})).unwrap();
    expect(
      Bun.deepEquals(
        page.decisions.map(({ caseNumber }) => caseNumber),
        ["CASE-1"],
      ),
    ).toBe(true);
    // The adapter's own record passes through as it was made.
    expect(page.itemBuildFailures).toEqual([
      { kind: "unkeyable", reference: "2" },
    ]);
    expect(page.nextCursor).toBe("offset:3");
  });

  test("an item whose read throws names the slices that list it again", async () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
    await saveFixture(FIXTURE_NAME, makeFixture(items, 10));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);
    const fetchPage = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 1,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => {
        const item = asTestRaw<TestItem>(raw);
        if (item.id === 2) {
          throw new AdapterFetchError({
            adapterKey: ADAPTER_KEYS.PL_COURTS,
            cursor: null,
            message: "Detail request failed",
            httpStatus: 503,
          });
        }
        return itemToDecision(item);
      },
      rewalkOf: (raw) => {
        const day = `2024-01-0${String(asTestRaw<TestItem>(raw).id)}`;
        return { fromSlice: day, toSlice: day };
      },
    });
    const page = (await fetchPage(null, {})).unwrap();
    expect(page.decisions).toHaveLength(2);
    expect(page.itemBuildFailures).toEqual([
      {
        kind: "read_failed",
        reference: null,
        httpStatus: 503,
        rewalk: { fromSlice: "2024-01-02", toSlice: "2024-01-02" },
      },
    ]);
  });

  test("resumes at the next un-fetched item after page size changes", async () => {
    const dataset = Array.from({ length: 160 }, (_, index) => ({
      id: index + 1,
    }));
    const mockedFetch = mockFetchFromDataset(dataset);
    restore = mockedFetch.restore;

    const fetchAtPageSize20 = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 20,
      firstPage: 0,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}&pageSize=20`,
      }),
      isResponse: isTestResponse,
      extractItems: (data) => ({
        items: data.results,
        total: data.total,
      }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      const result = await fetchAtPageSize20(cursor, {});
      const page = result.unwrap();
      cursor = page.nextCursor;
    }

    expect(cursor).toBe("offset:60");

    const fetchAtPageSize100 = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 100,
      legacyPageSize: 20,
      firstPage: 0,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}&pageSize=100`,
      }),
      isResponse: isTestResponse,
      extractItems: (data) => ({
        items: data.results,
        total: data.total,
      }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

    const result = await fetchAtPageSize100(cursor, {});
    const page = result.unwrap();

    expect(mockedFetch.requestedPages).toEqual([0, 1, 2, 0]);
    expect(page.decisions).toHaveLength(40);
    expect(page.decisions[0]?.caseNumber === "CASE-61").toBe(true);
    expect(page.decisions.at(-1)?.caseNumber === "CASE-100").toBe(true);
    expect(page.nextCursor).toBe("offset:100");
  });

  test("rewinds cursor to last completed chunk on abort", async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
    await saveFixture(FIXTURE_NAME, makeFixture(items, 100));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const controller = new AbortController();
    let parseCount = 0;

    const fetchPage = createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 10,
      firstPage: 0,
      itemConcurrency: 3,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      isResponse: isTestResponse,
      extractItems: (data) => ({
        items: data.results,
        total: data.total,
      }),
      parseItem: async (raw) => {
        parseCount++;
        // Abort partway through the second chunk (item 4 of items 4-6).
        if (parseCount === 4) {
          controller.abort();
        }
        return itemToDecision(asTestRaw<TestItem>(raw));
      },
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

    const result = await fetchPage(null, {}, controller.signal);
    const page = result.unwrap();

    // First chunk (items 1-3) processes fully, processedThroughIndex=3.
    // Second chunk (items 4-6) aborts mid-flight; results discarded so
    // the next cycle re-fetches and re-processes it.
    expect(page.decisions).toHaveLength(3);
    expect(page.decisions[0]?.caseNumber === "CASE-1").toBe(true);
    expect(page.decisions.at(-1)?.caseNumber === "CASE-3").toBe(true);
    expect(page.nextCursor).toBe("offset:3");
  });
});

const requestUrl = (input: string | URL | Request): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

const mockFailingEndpoint = (
  status: number,
): { restore: () => void; requestedPages: number[] } => {
  const originalFetch = globalThis.fetch;
  const requestedPages: number[] = [];

  testFetchState.set(
    Object.assign(
      async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(requestUrl(input));
        requestedPages.push(
          Number.parseInt(url.searchParams.get("page") ?? "", 10),
        );
        return await Promise.resolve(new Response("", { status }));
      },
      { preconnect: originalFetch.preconnect.bind(originalFetch) },
    ),
  );

  return {
    restore: () => {
      testFetchState.restore();
    },
    requestedPages,
  };
};

/**
 * Cursor movement is what a refused page costs, and it is only affordable when
 * the refusal is about that page. These pin which refusals are which, because
 * the two look identical in a single call and differ only over a run of them.
 */
describe("a page the origin never answered does not move the cursor", () => {
  let restore: (() => void) | undefined;
  const realSleep = Bun.sleep;

  beforeEach(() => {
    // Every refused page exhausts its retry budget, and the backoff between
    // attempts is randomized wall-clock time. Nothing here is about waiting.
    Bun.sleep = async () => {
      // no-op
    };
  });

  afterEach(() => {
    Bun.sleep = realSleep;
    restore?.();
    restore = undefined;
  });

  /**
   * Drive the walk the way the pipeline does: a failed page leaves the cursor
   * where it was, so only a successful page supplies the next one.
   */
  const walk = async (
    fetchPage: ReturnType<typeof createTestPageFetcher>,
    from: string,
    cycles: number,
  ): Promise<string | null> => {
    let cursor: string | null = from;
    for (let cycle = 0; cycle < cycles; cycle++) {
      const result = await fetchPage(cursor, {});
      if (result.isOk()) {
        cursor = result.unwrap().nextCursor;
      }
    }
    return cursor;
  };

  test("a transport timeout exhausts retries and keeps the cursor", async () => {
    const requestedPages: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: Parameters<typeof globalThis.fetch>[0]) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        requestedPages.push(url.searchParams.get("page") ?? "");
        throw new DOMException("Request timed out", "TimeoutError");
      }),
    );
    restore = () => {
      testFetchState.restore();
    };
    const fetchPage = createTestPageFetcher({ firstPage: 0 });
    const result = await fetchPage("offset:30", {});
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.stopKind).toBe("source_unreachable");
      expect(result.error.cursor).toBe("offset:30");
    }
    expect(requestedPages).toEqual(Array.from({ length: 6 }, () => "10"));
    requestedPages.length = 0;
    expect(await walk(fetchPage, "offset:30", 2)).toBe("offset:30");
    expect(requestedPages).toEqual(Array.from({ length: 12 }, () => "10"));
  });

  test("a third document can finish after two refusals but cannot send another request", async () => {
    restore = () => testFetchState.restore();
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const requests: string[] = [];
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname;
        requests.push(path);
        if (requests.length === 3) {
          started.resolve(undefined);
        }
        await started.promise;
        if (path === "/late") {
          await finish.promise;
          return new Response("judgment");
        }
        return new Response(null, { status: path === "/first" ? 403 : 451 });
      }),
    );
    const adapterKey = ADAPTER_KEYS.PL_COURTS;
    const read = createDocumentReadSequence(adapterKey);
    const send = async (path: string) =>
      await fetchPublisher(`https://example.com/${path}`, {
        adapterKey,
        fetchStage: "document",
        refusalScope: "document",
        timeoutMs: 5000,
      });
    let completed = false;
    const late = read(async () => {
      const response = await send("late");
      completed = (await response.text()) === "judgment";
      return await send("follow-up");
    });
    const results = await Promise.allSettled(
      ["first", "second"].map(
        async (path) => await read(async () => await send(path)),
      ),
    );
    finish.resolve(undefined);
    const error = await rejectionOf(late);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(error).toMatchObject({
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    });
    expect(completed).toBe(true);
    expect(requests.toSorted()).toEqual(["/first", "/late", "/second"]);
  });

  test("only served judgments separate refused documents", async () => {
    restore = () => testFetchState.restore();
    await assertProperty(
      "only served judgments separate refused documents",
      fc.property(
        fc.array(
          fc.constantFrom(
            "served",
            "head",
            "prefix",
            "repeat",
            "refused",
            "part refused",
            "broken",
            "cached",
          ),
          { minLength: 3, maxLength: 12 },
        ),
        async (outcomes) => {
          const items = outcomes.map((_, id) => ({ id }));
          const address = (id: number) => (outcomes[id] === "repeat" ? 0 : id);
          let last: number | undefined;
          const expected = outcomes.some((value, id) => {
            if (value === "refused" || value === "repeat") {
              const previous = last;
              last = address(id);
              return previous !== undefined && previous !== last;
            }
            if (["served", "head", "prefix"].includes(value)) {
              last = undefined;
            }
            return false;
          });
          for (const owned of [true, false]) {
            let answer = new Response(makeFixture(items, items.length), {
              headers: { "content-type": "application/json" },
            });
            testFetchState.set(asFetchMock(async () => answer));
            const readItem = async (item: TestItem) => {
              const outcome = outcomes[item.id];
              if (outcome === "cached") {
                return itemToDecision(item);
              }
              const part = outcome === "part refused";
              if (part || outcome === "refused" || outcome === "repeat") {
                answer = new Response(null, { status: 403 });
              } else if (outcome === "broken") {
                answer = new Response("unreadable", {
                  status: owned ? 200 : 500,
                });
              } else {
                answer = new Response(outcome === "head" ? null : "judgment");
              }
              const response = await fetchPublisher(
                `https://example.com/detail/${address(item.id)}`,
                {
                  adapterKey: ADAPTER_KEYS.PL_COURTS,
                  fetchStage: "document",
                  method: outcome === "head" ? "HEAD" : "GET",
                  refusalScope: part ? "part" : "document",
                  refusalMode: "stop-rate-limit",
                  timeoutMs: HAPPY_PATH_TIMEOUT_MS,
                },
              );
              if (outcome === "prefix") {
                const reader = response.body?.getReader();
                await reader?.read();
                await reader?.cancel();
                return itemToDecision(item);
              }
              return response.ok &&
                (outcome === "head" || (await response.text()) === "judgment")
                ? itemToDecision(item)
                : null;
            };
            const fetchPage = createTestPageFetcher({
              pageSize: items.length,
              concurrency: 1,
              readItem,
            });
            const result = await Result.tryPromise({
              try: async () =>
                await withPublisherReadRun(ADAPTER_KEYS.PL_COURTS, async () => {
                  if (owned) {
                    return await fetchPage(null, {});
                  }
                  for (const item of items) {
                    await readItem(item);
                  }
                  return Result.ok(null);
                }),
              catch: (cause) => cause,
            });
            if (expected) {
              expect(
                result.isErr()
                  ? result.error
                  : result.value.isErr() && result.value.error,
              ).toMatchObject({
                stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
              });
            } else {
              expect(result.unwrap().isOk()).toBe(true);
            }
          }
        },
      ),
      {
        examples: [
          [["refused", "head", "refused"]],
          [["refused", "prefix", "refused"]],
          [["refused", "repeat", "cached"]],
          [["refused", "broken", "refused"]],
          [["refused", "cached", "part refused", "refused"]],
          [["refused", "served", "refused"]],
        ],
      },
    );
  });

  test.each([
    { concurrency: 1, status: 451 },
    { concurrency: 3, status: 451 },
    { concurrency: 1, status: 429 },
  ])(
    "a crawl stops queued documents on $status at concurrency $concurrency",
    async ({ concurrency, status }) => {
      let sent = 0;
      testFetchState.set(
        asFetchMock(async () => {
          sent++;
          return sent === 1
            ? new Response(
                makeFixture(
                  Array.from({ length: 9 }, (_, id) => ({ id })),
                  9,
                ),
                { headers: { "content-type": "application/json" } },
              )
            : new Response(null, { status });
        }),
      );
      const attempt = await Result.tryPromise({
        try: async () =>
          await withPublisherReadRun(
            ADAPTER_KEYS.PL_COURTS,
            async () =>
              await createTestPageFetcher({ pageSize: 9, concurrency })(
                null,
                {},
              ),
          ),
        catch: (cause) => cause,
      });
      const threshold = status === 429 ? 1 : 2;
      expect(sent).toBeGreaterThanOrEqual(1 + threshold);
      expect(sent).toBeLessThanOrEqual(1 + Math.max(threshold, concurrency));
      expect(
        attempt.isErr()
          ? attempt.error
          : attempt.value.isErr() && attempt.value.error,
      ).toMatchObject({ stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL });
    },
  );
  test.each([500, 503])(
    "challenge on %i holds the cursor without retry",
    async (status) => {
      let sent = 0;
      testFetchState.set(
        asFetchMock(async () => {
          sent++;
          return new Response(
            status === 500
              ? '<iframe src="/_Incapsula_Resource"></iframe>'
              : null,
            {
              status,
              headers: status === 503 ? { "cf-mitigated": "challenge" } : {},
            },
          );
        }),
      );
      const result = await createTestPageFetcher()("offset:30", {});
      expect(sent).toBe(1);
      expect(result.isErr() && result.error.stopKind).toBe(
        INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
      );
    },
  );
  test("a bad-gateway outage holds the cursor instead of consuming the collection", async () => {
    // The gateway got nothing from the origin, so this page's items are
    // unknown. Every page answers alike while it is down, so a skip that
    // advanced would walk the whole collection one page per refusal and end
    // far past the tip.
    const endpoint = mockFailingEndpoint(502);
    restore = endpoint.restore;

    const cursor = await walk(
      createTestPageFetcher({ firstPage: 0 }),
      "offset:30",
      3,
    );

    expect(cursor).toBe("offset:30");
    expect(new Set(endpoint.requestedPages)).toEqual(new Set([10]));
  });

  /**
   * The origin answered, so the refusal is about this page and skipping it is
   * what keeps one page from stalling a source. A 504 is the publisher proxy's
   * own read timeout; a transport timeout has no response and holds the cursor.
   */
  test("a transient 500 is retried before skipping the page", async () => {
    const requestedPages: number[] = [];
    testFetchState.set(
      asFetchMock(async (input: Parameters<typeof globalThis.fetch>[0]) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        const page = Number.parseInt(url.searchParams.get("page") ?? "", 10);
        requestedPages.push(page);
        if (requestedPages.length <= 2) {
          return new Response("transient error", { status: 500 });
        }
        return Response.json({
          results: [{ id: 1 }, { id: 2 }, { id: 3 }],
          total: 40,
        });
      }),
    );
    restore = () => {
      testFetchState.restore();
    };

    const fetchPage = createTestPageFetcher({ firstPage: 0 });
    const result = await fetchPage("offset:30", {});
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.decisions).toHaveLength(3);
      expect(result.value.nextCursor).toBe("offset:33");
    }
    expect(requestedPages).toEqual([10, 10, 10]);
  });

  test.each([500, 503, 504])(
    "a %i still skips its own page",
    async (status) => {
      const endpoint = mockFailingEndpoint(status);
      restore = endpoint.restore;

      const cursor = await walk(
        createTestPageFetcher({ firstPage: 0 }),
        "offset:30",
        2,
      );

      expect(cursor).toBe("offset:36");
      expect(endpoint.requestedPages).toContain(11);
      if (status === 500) {
        expect(endpoint.requestedPages.filter((p) => p === 10)).toHaveLength(3);
      }
    },
  );
});

/**
 * A publisher that numbers pages from one usually clamps below it — asking for
 * page zero answers page one rather than an error — so a walk configured with
 * the wrong origin does not fail, it silently reads one page behind its own
 * cursor. The model here clamps for exactly that reason.
 */
const mockClampedEndpoint = (
  items: TestItem[],
  firstPage: FirstPageNumber,
  pageSize: number,
): { restore: () => void; requestedPages: number[] } => {
  const originalFetch = globalThis.fetch;
  const requestedPages: number[] = [];

  testFetchState.set(
    Object.assign(
      async (input: string | URL | Request): Promise<Response> => {
        const url = new URL(requestUrl(input));
        const requested = Number.parseInt(
          url.searchParams.get("page") ?? "",
          10,
        );
        requestedPages.push(requested);
        const start = (Math.max(firstPage, requested) - firstPage) * pageSize;
        return await Promise.resolve(
          new Response(
            makeFixture(items.slice(start, start + pageSize), items.length),
            { headers: { "Content-Type": "application/json; charset=utf-8" } },
          ),
        );
      },
      { preconnect: originalFetch.preconnect.bind(originalFetch) },
    ),
  );

  return {
    restore: () => {
      testFetchState.restore();
    },
    requestedPages,
  };
};

describe("an offset names the same items whatever the publisher numbers from", () => {
  const PAGE_SIZE = 10;
  const dataset = Array.from({ length: 200 }, (_, index) => ({
    id: index + 1,
  }));
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const firstPages = [0, 1] as const satisfies readonly FirstPageNumber[];

  /** The offset a cursor names is the item the page it fetches begins at. */
  const assertOffsetNamesItsPage = async (
    firstPage: FirstPageNumber,
  ): Promise<void> => {
    const endpoint = mockClampedEndpoint(dataset, firstPage, PAGE_SIZE);
    restore = endpoint.restore;
    const fetchPage = createTestPageFetcher({ pageSize: PAGE_SIZE, firstPage });

    for (const offset of [0, PAGE_SIZE, 3 * PAGE_SIZE, 19 * PAGE_SIZE]) {
      const result = await fetchPage(encodeOffsetCursor(offset), {});
      const page = result.unwrap();
      // The cursor is an item offset, so the first decision it yields is the
      // item at that offset — the property a wrong page origin breaks while
      // every count in the response still adds up.
      expect(page.decisions.at(0)?.caseNumber === `CASE-${offset + 1}`).toBe(
        true,
      );
      expect(page.decisions).toHaveLength(PAGE_SIZE);
      expect(page.nextCursor).toBe(encodeOffsetCursor(offset + PAGE_SIZE));
    }

    expect(endpoint.requestedPages).toEqual([
      firstPage,
      firstPage + 1,
      firstPage + 3,
      firstPage + 19,
    ]);
  };

  /** Walking from the start reads every item once and none of them twice. */
  const assertNoPageIsReadTwice = async (
    firstPage: FirstPageNumber,
  ): Promise<void> => {
    const endpoint = mockClampedEndpoint(dataset, firstPage, PAGE_SIZE);
    restore = endpoint.restore;
    const fetchPage = createTestPageFetcher({ pageSize: PAGE_SIZE, firstPage });

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let step = 0; step < 5; step += 1) {
      const result = await fetchPage(cursor, {});
      const page = result.unwrap();
      seen.push(...page.decisions.map(({ caseNumber }) => caseNumber));
      cursor = page.nextCursor;
    }

    // A first page re-read by a clamping publisher shows up here and nowhere
    // else: the counts, the cursors and the page numbers all stay plausible.
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.at(0)).toBe("CASE-1");
    expect(seen.at(-1)).toBe(`CASE-${5 * PAGE_SIZE}`);
  };

  for (const firstPage of firstPages) {
    test(`INVARIANT: the page fetched for an offset begins at that offset (firstPage ${firstPage})`, async () => {
      await assertOffsetNamesItsPage(firstPage);
    });

    test(`INVARIANT: no page is read twice while the offset advances (firstPage ${firstPage})`, async () => {
      await assertNoPageIsReadTwice(firstPage);
    });
  }
});

describe("offset cursor codec", () => {
  test("INVARIANT: every encoded safe offset decodes exactly", async () => {
    await assertProperty(
      "INVARIANT: every encoded safe offset decodes exactly",
      fc.property(
        fc.maxSafeInteger().filter((offset) => offset >= 0),
        (offset) => {
          expect(
            decodeOffsetCursor({
              cursor: encodeOffsetCursor(offset),
              firstPage: 1,
              legacyPageSize: 20,
            }),
          ).toBe(offset);
        },
      ),
      { numRuns: 500 },
    );
  });

  test("INVARIANT: suffixing a canonical cursor with non-digits is rejected", async () => {
    await assertProperty(
      "INVARIANT: suffixing a canonical cursor with non-digits is rejected",
      fc.property(
        fc.maxSafeInteger().filter((offset) => offset >= 0),
        fc.constantFrom("a", ".0", " ", "+", "-", "_"),
        (offset, suffix) => {
          expect(
            decodeOffsetCursor({
              cursor: `${encodeOffsetCursor(offset)}${suffix}`,
              firstPage: 1,
              legacyPageSize: 20,
            }),
          ).toBeNull();
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("traversal modes", () => {
  const modes = [
    {
      name: "backfill",
      buildRequest: () => ({ url: "a" }),
      followedBy: "live",
    },
    { name: "live", buildRequest: () => ({ url: "b" }), followedBy: null },
  ] as const;

  test("a cursor names the walk it belongs to", () => {
    expect(decodeTraversalCursor("backfill:1200", modes)).toEqual({
      mode: modes[0],
      offset: 1200,
    });
    expect(decodeTraversalCursor("live:0", modes)).toEqual({
      mode: modes[1],
      offset: 0,
    });
  });

  test("starts the first walk when there is no cursor", () => {
    expect(decodeTraversalCursor(null, modes)?.mode.name).toBe("backfill");
    expect(decodeTraversalCursor(null, modes)?.offset).toBe(0);
  });

  /**
   * An offset counted newest-first points somewhere unrelated oldest-first,
   * so a cursor from before the walks were declared cannot be carried into
   * one. Restarting the first walk is both safe and what catching up needs.
   */
  test("restarts the first walk for a cursor naming no walk", () => {
    for (const cursor of ["offset:1513900", "15139", "nonsense:4"]) {
      expect(decodeTraversalCursor(cursor, modes)).toEqual({
        mode: modes[0],
        offset: 0,
      });
    }
  });

  test("rejects a walk cursor whose offset is not a number", () => {
    expect(decodeTraversalCursor("backfill:-1", modes)).toBeNull();
    expect(decodeTraversalCursor("backfill:x", modes)).toBeNull();
  });

  test("round-trips", () => {
    expect(
      decodeTraversalCursor(encodeTraversalCursor("live", 42), modes),
    ).toEqual({
      mode: modes[1],
      offset: 42,
    });
  });
});

describe("traversal cursors survive the paths that write them", () => {
  const bounded = [
    {
      name: "backfill",
      buildRequest: () => ({ url: "a" }),
      followedBy: "live",
    },
    {
      name: "live",
      buildRequest: () => ({ url: "b" }),
      followedBy: null,
      windowItems: 200,
    },
  ] as const;

  /**
   * A cursor that names no walk restarts the first one, so any path writing
   * a bare offset while a walk is active would silently discard its
   * progress. This asserts the reading half of that contract.
   */
  test("a bare offset cursor discards traversal progress", () => {
    expect(decodeTraversalCursor("offset:1200", bounded)).toEqual({
      mode: bounded[0],
      offset: 0,
    });
  });

  test("a bounded walk declares where it turns back", () => {
    expect(bounded[1].windowItems).toBe(200);
    expect(bounded[0]).not.toHaveProperty("windowItems");
  });
});

/**
 * A cursor is split on its first colon, so a walk whose name carries one is
 * unfindable: every cursor it writes decodes as "no walk", and the crawl
 * restarts at the first walk on every step while its logs and its cursors
 * both look plausible. Refusing the name is the only point at which that is
 * visible.
 */
test("a walk whose name carries the cursor separator is refused", () => {
  const withName = (name: string) =>
    createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 0,
      buildRequest: () => ({ url: "https://example.com/test-api?page=0" }),
      traversal: [
        {
          name,
          buildRequest: () => ({ url: "https://example.com/test-api?page=0" }),
          followedBy: null,
        },
      ],
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

  expect(() => withName("m:2014-03")).toThrow(
    /traversal walk "m:2014-03" contains :/u,
  );
  expect(() => withName("m-2014-03")).not.toThrow();
});

/**
 * A walk with nowhere to go next can either park at the end of the collection
 * or start itself over. Naming itself as its successor is how it says the
 * latter, which is what a walk over a filtered window that keeps refilling
 * needs: parking would leave it re-reading only the tail.
 */
describe("a walk that names itself as its successor", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const selfRestartingFetch = (followedBy: string | null) =>
    createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 0,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      traversal: [
        {
          name: "recent",
          buildRequest: (page) => ({
            url: `https://example.com/test-api?page=${page}`,
          }),
          followedBy,
        },
      ],
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

  test("returns to its own head once a page comes up short", async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 1));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const restarted = await selfRestartingFetch("recent")("recent:9", {});
    const parked = await selfRestartingFetch(null)("recent:9", {});

    expect(restarted.unwrap().nextCursor).toBe("recent:0");
    expect(restarted.unwrap().restartedWalk).toBe("recent");
    expect(parked.unwrap().nextCursor).toBe("recent:10");
    expect(parked.unwrap().restartedWalk).toBeUndefined();
  });

  test("reports no restart while the walk has pages left", async () => {
    await saveFixture(
      FIXTURE_NAME,
      makeFixture([{ id: 1 }, { id: 2 }, { id: 3 }], 9),
    );
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const page = (await selfRestartingFetch("recent")("recent:0", {})).unwrap();

    expect(page.nextCursor).toBe("recent:3");
    expect(page.restartedWalk).toBeUndefined();
  });
});

/**
 * Walks materialised from a source's configuration.
 *
 * The adapter states the kinds it can serve; the configuration states which
 * walks are made and in what order. Everything that can be wrong with such a
 * policy is invisible at runtime unless the page fails: a kind nobody serves,
 * a name that collides with the cursor separator, a repeated name that makes
 * a walk unreachable. Each of those must hold the cursor rather than crawl
 * something nobody asked for.
 */
describe("walks configured by the source", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const configurableFetch = () =>
    createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 0,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      walkKinds: {
        window: defineWalkKind({
          params: { bucket: v.pipe(v.string(), v.minLength(1)) },
          objection: ({ bucket }) =>
            bucket === "empty" ? "states an empty bucket" : null,
          buildRequest:
            ({ bucket }) =>
            (page) => ({
              url: `https://example.com/test-api?page=${page}&bucket=${bucket}`,
            }),
        }),
      },
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

  const windowWalk = (name: string, bucket: string) => ({
    name,
    kind: "window",
    bucket,
  });

  const exhausted = async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 1));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);
  };

  test("the list is the chain: each walk hands over to the next", async () => {
    await exhausted();

    const page = await configurableFetch()("first:0", {
      walks: [windowWalk("first", "a"), windowWalk("second", "b")],
    });

    expect(page.unwrap().nextCursor).toBe("second:0");
  });

  test.each([
    ["Retry-After with an empty listing", { "retry-after": "30" }, 0],
    [
      "a challenge header with a nonempty listing",
      { "cf-mitigated": "challenge" },
      1,
    ],
  ] as const)(
    "holds the active walk for %s",
    async (_label, headers, count) => {
      let attempts = 0;
      testFetchState.set(
        asFetchMock(async () => {
          attempts++;
          const items = count === 0 ? [] : [{ id: 1 }];
          return Response.json({ results: items, total: count }, { headers });
        }),
      );
      restore = () => {
        testFetchState.restore();
      };

      const result = await configurableFetch()("first:0", {
        walks: [windowWalk("first", "a"), windowWalk("second", "b")],
      });

      expect(result.isErr() && result.error).toMatchObject({
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        cursor: "first:0",
      });
      expect(attempts).toBe(1);
    },
  );

  /**
   * Parking past the end of the list would leave the crawl re-reading the
   * tail of a walk that is finished; naming itself puts it back at the head,
   * which is where anything new turns up.
   */
  test("the last walk names itself, so it restarts from its own head", async () => {
    await exhausted();

    const page = await configurableFetch()("second:0", {
      walks: [windowWalk("first", "a"), windowWalk("second", "b")],
    });

    expect(page.unwrap().nextCursor).toBe("second:0");
  });

  test("the request is built by the kind the entry names", async () => {
    await exhausted();

    const page = await configurableFetch()("first:0", {
      walks: [windowWalk("first", "a")],
    });

    expect(page.unwrap().sourceUrl).toContain("bucket=a");
  });

  // A bound is about a walk that still has pages to give: a walk that runs
  // dry hands over, whatever its bound says.
  test("a per-entry item bound turns the walk back at its own head", async () => {
    await saveFixture(
      FIXTURE_NAME,
      makeFixture([{ id: 1 }, { id: 2 }, { id: 3 }], 99),
    );
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);

    const page = await configurableFetch()("first:0", {
      walks: [
        { ...windowWalk("first", "a"), windowItems: 1 },
        windowWalk("second", "b"),
      ],
    });

    expect(page.unwrap().nextCursor).toBe("first:0");
  });

  test("no policy at all is the plain walk", async () => {
    await exhausted();

    const page = await configurableFetch()(null, {});

    expect(page.unwrap().sourceUrl).not.toContain("bucket=");
    expect(page.unwrap().nextCursor).toBe("offset:1");
  });

  /**
   * Every refusal below fails the page, which holds the cursor: the same page
   * is asked for again next cycle, rather than the crawl silently reading a
   * collection nobody configured.
   */
  const refusals = [
    {
      why: "names a kind the adapter does not serve",
      walks: [{ name: "first", kind: "by-court" }],
      detail: "does not serve",
    },
    {
      why: "carries a parameter the kind does not take",
      walks: [{ name: "first", kind: "window", bucket: "a", buckets: "b" }],
      detail: "does not take buckets",
    },
    {
      why: "omits a parameter the kind requires",
      walks: [{ name: "first", kind: "window" }],
      detail: "bucket",
    },
    {
      why: "names two walks the same, making the second unreachable",
      walks: [windowWalk("first", "a"), windowWalk("first", "b")],
      detail: 'two walks are named "first"',
    },
    {
      why: "gives a name the cursor is split on",
      walks: [windowWalk("m:2014-03", "a")],
      detail: 'a walk name may not contain ":"',
    },
    {
      why: "gives a walk the name a plain cursor carries",
      walks: [windowWalk("offset", "a")],
      detail: 'may not be named "offset"',
    },
    {
      why: "combines parameters the kind will not serve together",
      walks: [windowWalk("first", "empty")],
      detail: "states an empty bucket",
    },
    {
      why: "states walks that are not a list",
      walks: "everything",
      detail: "walks",
    },
  ] as const;

  for (const { why, walks, detail } of refusals) {
    test(`a policy that ${why} fails the page`, async () => {
      await exhausted();

      const page = await configurableFetch()("first:0", { walks });

      expect(Result.isOk(page)).toBe(false);
      if (Result.isOk(page)) {
        return;
      }
      expect(page.error.message).toContain(detail);
      expect(page.error.cursor).toBe("first:0");
    });
  }
});

/**
 * What the plain walk does with cursors and configurations it did not write.
 *
 * A source that stops configuring walks, or whose configuration was never an
 * object, still has a checkpoint and still has to make progress. Each case
 * below stalls the source outright if the page fails instead: a failed page
 * holds its cursor, and nothing else rewrites it, so the next cycle is handed
 * the identical input and fails identically.
 */
describe("the plain walk recovers from what a configured one left behind", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const populated = async () => {
    await saveFixture(FIXTURE_NAME, makeFixture([{ id: 1 }], 1));
    restore = await mockFetchWithFixtures([
      { pattern: "/test-api", fixture: FIXTURE_NAME },
    ]);
  };

  const plainFetch = () =>
    createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 0,
      buildRequest: (page) => ({
        url: `https://example.com/test-api?page=${page}`,
      }),
      walkKinds: {
        window: defineWalkKind({
          params: {},
          buildRequest: () => (page) => ({
            url: `https://example.com/test-api?page=${page}&windowed=1`,
          }),
        }),
      },
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

  test("a cursor from a walk nobody configures any more starts it over", async () => {
    await populated();

    const page = await plainFetch()("m-2014-03:1200", {});

    expect(page.unwrap().sourceUrl).toContain("page=0");
    expect(page.unwrap().sourceUrl).not.toContain("windowed");
  });

  test("a cursor of neither shape is still refused", async () => {
    await populated();

    const page = await plainFetch()("m-2014-03:-1", {});

    expect(Result.isOk(page)).toBe(false);
    if (Result.isOk(page)) {
      return;
    }
    expect(page.error.message).toContain("invalid cursor");
  });

  /**
   * The column holds JSON, so a row can hold any JSON value, and rows seeded
   * from an older shape hold the string "{}". Such a value cannot carry a
   * policy, so it states none; refusing it would halt a source over a shape
   * that configures nothing.
   */
  test("a configuration that is not an object states no walks", async () => {
    await populated();

    // Decoded from the column's own JSON rather than asserted into shape, so
    // the value really is what a row holding a string hands the runner.
    const notAnObject: Record<string, unknown> = JSON.parse('"{}"');
    const page = await plainFetch()(null, notAnObject);

    expect(page.unwrap().sourceUrl).not.toContain("windowed");
    expect(page.unwrap().nextCursor).toBe("offset:1");
  });
});

/**
 * A plain cursor carries `offset` where a walk cursor carries its name, so a
 * walk of that name reads `offset:50000`, written by the plain walk, as
 * offset 50 000 inside itself and steps over everything before it.
 */
test("a walk may not take the name a plain cursor carries", () => {
  const withName = (name: string) =>
    createPagePaginatedFetch<TestResponse>({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      pageSize: 3,
      firstPage: 0,
      buildRequest: () => ({ url: "https://example.com/test-api?page=0" }),
      traversal: [
        {
          name,
          buildRequest: () => ({ url: "https://example.com/test-api?page=0" }),
          followedBy: null,
        },
      ],
      isResponse: isTestResponse,
      extractItems: (data) => ({ items: data.results, total: data.total }),
      parseItem: async (raw) => itemToDecision(asTestRaw<TestItem>(raw)),
      rewalkOf: () => WALK_WINDOW_REWALK,
    });

  expect(() => withName("offset")).toThrow(
    /traversal walk "offset" is the name a plain offset cursor carries/u,
  );
  expect(() => withName("offsets")).not.toThrow();
});
