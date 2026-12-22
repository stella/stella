/**
 * The walks pl-courts can be asked to make over the SAOS dump.
 *
 * Two things are checked here and nowhere else. What each walk kind asks the
 * publisher for, read back out of the URL the kind actually builds, so the
 * assertion is about the request a crawl would send. And what the adapter
 * does with a walk policy: a configuration is operator input, and every way
 * of getting it wrong is otherwise silent — an unserved kind, a name that
 * collides with the cursor separator, a chain that never returns to a walk
 * where new judgments appear.
 *
 * The policies below are small examples written for the assertion they
 * carry. The corpus a deployment configures is not this file's business.
 */

import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import {
  listPlCourtsDayPage,
  PL_COURTS_DETAIL_READ_STATE,
  PL_COURTS_WALK_KIND,
  PL_COURTS_WALK_KINDS,
  plCourtsAdapter,
  plCourtsModifiedSince,
} from "@stll/case-law-adapters/pl-courts";
import { PUBLISHER_BODY_MAX_BYTES } from "@stll/case-law-adapters/publisher-read";
import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import { BodyByteLimitError } from "@stll/fetch/body-reader";
import { Temporal } from "@stll/time";

import { isRecord } from "@/api/lib/type-guards";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetchState = createTestFetch();

/** One policy entry naming a kind this adapter serves. */
type WalkEntry = {
  name: string;
  kind: keyof typeof PL_COURTS_WALK_KINDS;
} & Record<string, unknown>;

/**
 * A source's configuration, which is untyped JSON: an entry naming a kind
 * this adapter does not serve is something an operator can write, and one of
 * the cases below.
 */
const policy = (
  ...walks: Readonly<Record<string, unknown>>[]
): Record<string, unknown> => ({
  walks,
});

const dateWindow = (name: string, from?: string, to?: string): WalkEntry => ({
  name,
  kind: PL_COURTS_WALK_KIND.JUDGMENT_DATE,
  ...(from === undefined ? {} : { from }),
  ...(to === undefined ? {} : { to }),
});

/**
 * What a kind asks for, read off the URL it builds. The entry goes through
 * the kind's own validation, so a test policy the adapter would refuse fails
 * here rather than asserting against a request nobody could send.
 */
const paramsOf = (entry: WalkEntry, page = 0): URLSearchParams => {
  const built = PL_COURTS_WALK_KINDS[entry.kind].build(entry);
  if (Result.isError(built)) {
    throw new TypeError(`pl-courts refused the entry: ${built.error}`);
  }
  return new URL(built.value(page).url).searchParams;
};

describe("what each walk kind asks the dump for", () => {
  test("a date window bounds both ends of the judgment date", () => {
    expect(
      Object.fromEntries(
        paramsOf(dateWindow("m-2014-03", "2014-03-01", "2014-03-31"), 7),
      ),
    ).toEqual({
      pageSize: "100",
      pageNumber: "7",
      withGenerated: "true",
      judgmentStartDate: "2014-03-01",
      judgmentEndDate: "2014-03-31",
    });
  });

  /**
   * `judgmentDate` is publisher data and a few records carry impossible
   * years, so a policy that means to reach every record needs open ends.
   */
  test("an omitted bound leaves that side of the window open", () => {
    const head = paramsOf(dateWindow("before-1986", undefined, "1986-05-27"));
    expect(head.get("judgmentStartDate")).toBeNull();
    expect(head.get("judgmentEndDate")).toBe("1986-05-27");

    const tail = paramsOf(dateWindow("after-2030", "2031-01-01"));
    expect(tail.get("judgmentStartDate")).toBe("2031-01-01");
    expect(tail.get("judgmentEndDate")).toBeNull();
  });

  test("a since-modified lane filters on modification, not judgment date", () => {
    const params = paramsOf(
      {
        name: "recent",
        kind: PL_COURTS_WALK_KIND.SINCE_MODIFIED,
        lookbackDays: 45,
      },
      3,
    );
    expect(params.get("judgmentStartDate")).toBeNull();
    expect(params.get("judgmentEndDate")).toBeNull();
    expect(params.get("pageNumber")).toBe("3");
    expect(params.get("sinceModificationDate")).toBe(
      plCourtsModifiedSince(Temporal.Now.plainDateISO("UTC"), 45),
    );
  });

  test("the lookback is counted in whole days from the current one", () => {
    expect(
      plCourtsModifiedSince(Temporal.PlainDate.from("2026-09-10"), 45),
    ).toBe("2026-07-27T00:00:00.000");
  });

  test("the plain walk filters nothing", () => {
    expect(
      Object.fromEntries(
        paramsOf({ name: "all", kind: PL_COURTS_WALK_KIND.WHOLE_DUMP }, 2),
      ),
    ).toEqual({ pageSize: "100", pageNumber: "2", withGenerated: "true" });
  });
});

describe("a policy entry the adapter cannot serve", () => {
  const refusalFor = (entry: WalkEntry): string => {
    const built = PL_COURTS_WALK_KINDS[entry.kind].build(entry);
    if (Result.isOk(built)) {
      throw new Error("the entry was accepted");
    }
    return built.error;
  };

  test("a date window that is not a date is refused", () => {
    expect(refusalFor(dateWindow("m-2014-03", "March 2014"))).toContain("from");
  });

  test("a lane with no lookback is refused", () => {
    expect(
      refusalFor({ name: "recent", kind: PL_COURTS_WALK_KIND.SINCE_MODIFIED }),
    ).toContain("lookbackDays");
  });

  /**
   * Both bounds are dates and the pair is still not a window. Left accepted,
   * it would be the one malformed entry that looks like success: the
   * publisher holds no date inside it, so its first page comes back empty,
   * which is the signal a walk has finished — the walk would hand over on its
   * first request of every cycle and never say anything was wrong.
   */
  test("a window that ends before it starts is refused", () => {
    expect(refusalFor(dateWindow("y-1987", "1987-12-31", "1987-01-01"))).toBe(
      "states a judgment-date window from 1987-12-31 back to 1987-01-01",
    );
  });

  test("a window of a single day is not reversed", () => {
    expect(
      paramsOf(dateWindow("d-1987", "1987-01-01", "1987-01-01")).get(
        "judgmentEndDate",
      ),
    ).toBe("1987-01-01");
  });

  /**
   * A mistyped parameter would otherwise read as an absent one, and the walk
   * would ask the publisher for a window nobody configured.
   */
  test("a parameter the kind does not take is refused, not ignored", () => {
    expect(
      refusalFor({
        name: "m-2014-03",
        kind: PL_COURTS_WALK_KIND.JUDGMENT_DATE,
        form: "2014-03-01",
      }),
    ).toBe("does not take form");
  });
});

// ── The configured walk, end to end ──────────────────────

/** The listing request a page was read from, which every page names. */
const requestedParams = (sourceUrl: string | undefined): URLSearchParams => {
  if (sourceUrl === undefined) {
    throw new Error("the page names no listing request");
  }
  return new URL(sourceUrl).searchParams;
};

const answerWith = (body: unknown): (() => void) => {
  testFetchState.set(
    asFetchMock(
      async () =>
        await Promise.resolve(
          new Response(JSON.stringify(body), {
            headers: { "Content-Type": "application/json; charset=utf-8" },
          }),
        ),
    ),
  );
  return () => {
    testFetchState.restore();
  };
};

describe("a configured policy drives the crawl", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  const THREE_WINDOWS_AND_A_LANE = policy(
    dateWindow("before-1986", undefined, "1986-05-27"),
    dateWindow("y-1986", "1986-05-28", "1986-12-31"),
    dateWindow("y-1987", "1987-01-01", "1987-12-31"),
    {
      name: "recent",
      kind: PL_COURTS_WALK_KIND.SINCE_MODIFIED,
      lookbackDays: 45,
    },
  );

  test("a walk that runs dry hands over to the next one in the list", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage(
      "y-1986:0",
      THREE_WINDOWS_AND_A_LANE,
    );

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }
    expect(result.value.nextCursor).toBe("y-1987:0");
  });

  /**
   * The last entry names itself, so the crawl settles on it rather than
   * parking past the end of a list it has finished.
   */
  test("the last walk restarts from its own head", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage(
      "recent:0",
      THREE_WINDOWS_AND_A_LANE,
    );

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }
    expect(result.value.nextCursor).toBe("recent:0");
  });

  test("the page is fetched from the window its cursor names", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage(
      "y-1987:0",
      THREE_WINDOWS_AND_A_LANE,
    );

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }
    const params = requestedParams(result.value.sourceUrl);
    expect(params.get("judgmentStartDate")).toBe("1987-01-01");
    expect(params.get("judgmentEndDate")).toBe("1987-12-31");
  });

  /**
   * A cursor written under one policy names a walk the next one need not
   * declare, and an offset counted inside a date window points nowhere in
   * another. Restarting at the first walk is how such a crawl recovers.
   */
  test("a cursor naming an undeclared walk restarts at the first one", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage(
      "m-2014-03:100",
      THREE_WINDOWS_AND_A_LANE,
    );

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }
    expect(requestedParams(result.value.sourceUrl).get("pageNumber")).toBe("0");
    expect(result.value.nextCursor).toBe("y-1986:0");
  });

  test("a rejected label keeps its listing quarantine and advances past good items", async () => {
    const rows = [
      {
        id: 1,
        courtType: "COMMON",
        courtCases: [{ caseNumber: "I C 1/24" }],
        textContent: "Good decision",
      },
      {
        id: 2,
        courtType: "COMMON",
        courtCases: [{ caseNumber: "\\par\\pard broken" }],
        textContent: "Rejected label",
      },
    ];
    restore = () => {
      testFetchState.restore();
    };
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        return new Response(
          JSON.stringify(url.includes("/judgments/") ? {} : { items: rows }),
          {
            headers: { "Content-Type": "application/json" },
          },
        );
      }),
    );
    const page = (await plCourtsAdapter.fetchPage("offset:0", {})).unwrap();
    expect(page.decisions).toHaveLength(2);
    expect(page.nextCursor).toBe("offset:2");
    const rejected = page.decisions.find(
      ({ sourceDocumentId }) => sourceDocumentId === "2",
    );
    expect(rejected).toMatchObject({
      isListingOnly: true,
      metadata: {
        listedOnlyReason: "item_build_failed",
        plainTextFailureReason: "rtf-syntax",
      },
    });
    expect(
      page.decisions.find(({ sourceDocumentId }) => sourceDocumentId === "1")
        ?.caseNumber === "I C 1/24",
    ).toBe(true);
  });

  test("a source that configures no walks is crawled the plain way", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage("offset:0", {});

    expect(Result.isOk(result)).toBe(true);
    if (!Result.isOk(result)) {
      return;
    }
    const params = requestedParams(result.value.sourceUrl);
    expect(params.get("judgmentStartDate")).toBeNull();
    expect(params.get("judgmentEndDate")).toBeNull();
    expect(params.get("sinceModificationDate")).toBeNull();
    expect(result.value.nextCursor).toBe("offset:0");
  });

  test("a policy the adapter cannot serve fails the page and holds the cursor", async () => {
    restore = answerWith({ items: [] });

    const result = await plCourtsAdapter.fetchPage(
      "y-1986:100",
      policy({ name: "y-1986", kind: "by-court" }),
    );

    expect(Result.isOk(result)).toBe(false);
    if (Result.isOk(result)) {
      return;
    }
    expect(result.error.message).toContain("does not serve");
    expect(result.error.cursor).toBe("y-1986:100");
  });
});

/**
 * What a walk does with an answer it cannot read.
 *
 * An empty page is how a walk says it is finished, so a payload read as empty
 * is a payload that ends a walk. A malformed answer must therefore not be
 * read as empty: it has to fail the page, which holds the cursor and asks the
 * same walk again next cycle, rather than handing over and leaving the rest
 * of that walk unread until some later sweep.
 */
describe("a dump answer the crawl cannot read", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  test("a page with no items array fails instead of ending the walk", async () => {
    restore = answerWith({ queryTemplate: {} });

    const result = await plCourtsAdapter.fetchPage("offset:0", {});

    expect(Result.isOk(result)).toBe(false);
    if (Result.isOk(result)) {
      return;
    }
    expect(result.error).toMatchObject({
      classification: "unusable",
      reason: "invalid-shape",
    });
  });
});

/** Finite valid JSON when read whole; a bounded reader stops before the tail. */
const oversizedPublisherResponse = (
  onCancel: (reason: unknown) => void,
  tail = '{"items":[],"info":{"totalResults":0}}',
): Response =>
  new Response(
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(
            new Uint8Array(PUBLISHER_BODY_MAX_BYTES + 1).fill(32),
          );
        },
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(tail));
          controller.close();
        },
        cancel: onCancel,
      },
      { highWaterMark: 0 },
    ),
    {
      headers: { "Content-Type": "application/json" },
    },
  );

describe("SAOS listing response bounds", () => {
  afterEach(() => testFetchState.restore());

  test("an oversized dump page fails at its current cursor instead of ending the walk", async () => {
    let cancelledWith: unknown;
    testFetchState.set(
      asFetchMock(async () =>
        oversizedPublisherResponse((reason) => {
          cancelledWith = reason;
        }),
      ),
    );
    const result = await plCourtsAdapter.fetchPage("offset:100", {});
    expect(Result.isError(result)).toBe(true);
    if (!Result.isError(result)) {
      expect.unreachable("Expected a failed page");
    }
    expect(result.error.cursor).toBe("offset:100");
    expect(BodyByteLimitError.is(cancelledWith)).toBe(true);
    expect(cancelledWith).toHaveProperty("limit", PUBLISHER_BODY_MAX_BYTES);
  });

  test("an oversized total probe fails rather than reporting a stated zero", async () => {
    let cancelledWith: unknown;
    testFetchState.set(
      asFetchMock(async () =>
        oversizedPublisherResponse((reason) => {
          cancelledWith = reason;
        }),
      ),
    );
    expect(
      await plCourtsAdapter.getTotalCount(new AbortController().signal),
    ).toMatchObject({
      type: "probe-failed",
      refusal: undefined,
      errorTag: "BodyByteLimitError",
    });
    expect(BodyByteLimitError.is(cancelledWith)).toBe(true);
  });

  test("an oversized day listing cannot settle an empty slice", async () => {
    let cancelledWith: unknown;
    testFetchState.set(
      asFetchMock(async () =>
        oversizedPublisherResponse((reason) => {
          cancelledWith = reason;
        }),
      ),
    );
    const failure = await listPlCourtsDayPage({
      date: "2024-01-01",
      page: 0,
    }).catch((error: unknown) => error);
    expect(BodyByteLimitError.is(failure)).toBe(true);
    expect(cancelledWith).toBe(failure);
  });

  test("an oversized detail preserves the captured dump decision and raw payload", async () => {
    const capture: unknown = JSON.parse(
      new TextDecoder().decode(
        Bun.gunzipSync(
          await Bun.file(
            new URL("__fixtures__/pl-courts-dump-day.json.gz", import.meta.url),
          ).bytes(),
        ),
      ),
    );
    if (!isRecord(capture) || !Array.isArray(capture["items"])) {
      panic("Captured dump declares items");
    }
    const listing: unknown = capture["items"].find(
      (row: unknown) => isRecord(row) && row["id"] === 332_735,
    );
    if (!isRecord(listing)) {
      panic("Captured dump contains judgment 332735");
    }
    let detailResponse: () => Response = () =>
      new Response(null, { status: 404 });
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname.includes("/dump/")) {
          return Response.json({ items: [listing] });
        }
        expect(url.pathname).toEndWith("/332735");
        return detailResponse();
      }),
    );
    const normalPage = (await plCourtsAdapter.fetchPage(null, {})).unwrap();
    const normal =
      normalPage.decisions.at(0) ?? panic("Captured listing yields a decision");
    const normalFulltext =
      normal.fulltext ?? panic("Captured listing has fulltext");
    expect(normalFulltext.length).toBeGreaterThan(0);

    let cancelledWith: unknown;
    detailResponse = () =>
      oversizedPublisherResponse(
        (reason) => {
          cancelledWith = reason;
        },
        JSON.stringify({ data: listing }),
      );
    const page = (await plCourtsAdapter.fetchPage(null, {})).unwrap();
    expect(page.decisions).toHaveLength(1);
    const decision =
      page.decisions.at(0) ??
      panic("Oversized detail retains its listed decision");
    expect(decision.sourceDocumentId).toBe(normal.sourceDocumentId);
    expect(decision.fulltext).toBe(normalFulltext);
    expect(decision.metadata).toHaveProperty(
      "detailReadState",
      PL_COURTS_DETAIL_READ_STATE.FAILED,
    );
    expect(
      decodeSourceRawEnvelope(
        decision.sourceRaw ?? panic("Dump payload is retained"),
      ),
    ).toEqual({
      "listing-dump": JSON.stringify(listing),
    });
    expect(page.nextCursor).toBe(normalPage.nextCursor);
    expect(BodyByteLimitError.is(cancelledWith)).toBe(true);
  });

  test("a chunked empty listing retains its request and recovers its cursor", async () => {
    const bytes = new TextEncoder().encode('{"items":[]}');
    testFetchState.set(
      asFetchMock(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const byte of bytes) {
                  controller.enqueue(new Uint8Array([byte]));
                }
                controller.close();
              },
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
      ),
    );
    const page = (await plCourtsAdapter.fetchPage("offset:100", {})).unwrap();
    expect(page.decisions).toEqual([]);
    expect(page.nextCursor).toBe("offset:0");
    expect(requestedParams(page.sourceUrl).get("pageNumber")).toBe("1");
  });
});
