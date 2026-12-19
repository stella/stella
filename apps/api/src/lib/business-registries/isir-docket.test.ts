import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import { Temporal } from "@stll/time";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { isirDocketPageHtml } from "./__fixtures__/isir-docket-page";
import {
  createIsirDocketReader,
  DOCKET_CACHE_MS,
  ISIR_FILINGS_PAGE_SIZE,
  isirDocketPageUrl,
  type IsirDocketReader,
  listIsirDocket,
} from "./isir-docket";
import {
  ISIR_LOOKUP_REFUSAL,
  IsirLookupBudgetError,
} from "./isir-lookup-budget";
import { createIsirLookup } from "./isir-proceeding";
import { ISIR_READS_AT_ONCE } from "./isir-read";

const SOURCE_URL =
  "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=00000000000000000000000000000001";
const FILE_NUMBER = {
  type: "file-number",
  courtCode: "KSPH",
  senate: 38,
  serial: 1234,
  year: 2024,
} as const satisfies CzInsolvencyFileNumber;
const REQUEST = {
  fileNumber: FILE_NUMBER,
  sourceUrl: SOURCE_URL,
  permit: grantThirdPartyOutboundPermit(),
  observer: "unobserved",
} as const;

const pageWith = (filings: number) =>
  isirDocketPageHtml("KSPH 38 INS 1234 / 2024", {
    A: Array.from({ length: filings }, (_, index) => ({
      number: String(index + 1),
      date: "12.09.2025",
      time: `${String(8 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`,
      titles: ["Zpráva insolvenčního správce"],
    })),
  });

type Served = { status: number; html: string };

const THREE_FILINGS: Served = { status: 200, html: pageWith(3) };

/** A register serving one page, with the clock and budget under control. */
const register = (served: Served) => {
  const requests: string[] = [];
  const state = {
    served,
    nowMs: Temporal.Instant.from("2026-12-17T12:00:00Z").epochMilliseconds,
    refusal: null as IsirLookupBudgetError | null,
  };
  const readDocket = createIsirDocketReader({
    reservePage: async () =>
      await Promise.resolve(
        state.refusal === null
          ? Result.ok(undefined)
          : Result.err(state.refusal),
      ),
    fetchStream: async ({ url }) => {
      requests.push(String(url));
      return await Promise.resolve(
        Result.ok({
          ok: state.served.status === 200,
          status: state.served.status,
          headers: new Headers(),
          body: new Blob([state.served.html]).stream(),
        }),
      );
    },
    now: () => Temporal.Instant.fromEpochMilliseconds(state.nowMs),
  });
  return { requests, state, readDocket };
};

const listed = async (readDocket: IsirDocketReader, cursor?: string) => {
  const answer = (
    await listIsirDocket({ ...REQUEST, cursor }, readDocket)
  ).unwrap();
  return answer.status === "listed"
    ? answer
    : panic(`Docket unavailable: ${answer.reason}`);
};

describe("isirDocketPageUrl", () => {
  test("asks the proceeding's own page for whole sections", () => {
    expect(isirDocketPageUrl(SOURCE_URL)).toBe(
      `${SOURCE_URL}&actSheet=A&pageA=all&pageB=all&pageC=all&pageD=all&pageP=1`,
    );
  });

  test.each([
    SOURCE_URL.replace("isir.justice.cz", "isir.justice.cz.example.test"),
    SOURCE_URL.replace("https:", "http:"),
    SOURCE_URL.replace("evidence_upadcu_detail.do", "vysledek_lustrace.do"),
    SOURCE_URL.replace("id=0", "id=x"),
    "not a url",
  ])("refuses %s", (url) => {
    expect(isirDocketPageUrl(url)).toBeNull();
  });
});

describe("createIsirDocketReader", () => {
  test("one page serves everyone who asks within the cache's time", async () => {
    const { requests, state, readDocket } = register(THREE_FILINGS);
    await Promise.all([readDocket(REQUEST), readDocket(REQUEST)]);
    await readDocket(REQUEST);
    expect(requests).toHaveLength(1);
    state.nowMs += DOCKET_CACHE_MS;
    await readDocket(REQUEST);
    expect(requests).toHaveLength(2);
  });

  test("reads only a few pages at once", async () => {
    const { requests, readDocket } = register(THREE_FILINGS);
    const proceeding = async (index: number) =>
      await readDocket({
        ...REQUEST,
        sourceUrl: `${SOURCE_URL.slice(0, -1)}${String(index)}`,
      });
    const reads = await Promise.all(
      Array.from({ length: ISIR_READS_AT_ONCE + 1 }, async (_, index) =>
        proceeding(index),
      ),
    );
    expect(reads.map((read) => read.isOk())).toEqual([
      ...Array.from({ length: ISIR_READS_AT_ONCE }, () => true),
      false,
    ]);
    expect(requests).toHaveLength(ISIR_READS_AT_ONCE);
    expect((await proceeding(ISIR_READS_AT_ONCE)).isOk()).toBe(true);
  });

  test("who stops waiting is answered, and the read serves the next one", async () => {
    const { requests, readDocket } = register(THREE_FILINGS);
    const leaving = new AbortController();
    const abandoned = readDocket({ ...REQUEST, signal: leaving.signal });
    leaving.abort();
    const refused = await abandoned;
    expect(refused.isErr() && refused.error.reason).toBe(
      "register_unavailable",
    );
    expect((await readDocket(REQUEST)).isOk()).toBe(true);
    expect(requests).toHaveLength(1);
  });

  test("a request already cancelled asks for nothing", async () => {
    const { requests, readDocket } = register(THREE_FILINGS);
    const refused = await readDocket({
      ...REQUEST,
      signal: AbortSignal.abort(),
    });
    expect(refused.isErr()).toBe(true);
    expect(requests).toEqual([]);
  });

  test("a failed read is not kept", async () => {
    const { requests, state, readDocket } = register({ status: 503, html: "" });
    const failed = await readDocket(REQUEST);
    expect(failed.isErr() && failed.error.reason).toBe("register_unavailable");
    state.served = { status: 200, html: pageWith(1) };
    expect((await readDocket(REQUEST)).isOk()).toBe(true);
    expect(requests).toHaveLength(2);
  });

  test("a refusal is answered without waiting for its text", async () => {
    let isReleased = false;
    const readDocket = createIsirDocketReader({
      reservePage: async () => await Promise.resolve(Result.ok(undefined)),
      fetchStream: async () =>
        await Promise.resolve(
          Result.ok({
            ok: false,
            status: 503,
            headers: new Headers(),
            // A body that never ends.
            body: new ReadableStream<Uint8Array>({
              cancel: () => {
                isReleased = true;
              },
            }),
          }),
        ),
      now: () => Temporal.Instant.from("2026-12-17T12:00:00Z"),
    });
    const refused = await readDocket(REQUEST);
    expect(refused.isErr() && refused.error.reason).toBe(
      "register_unavailable",
    );
    expect(isReleased).toBe(true);
  });

  test.each([
    {
      refusal: ISIR_LOOKUP_REFUSAL.SPENT,
      reason: "daily_limit_reached",
    },
    {
      refusal: ISIR_LOOKUP_REFUSAL.UNAVAILABLE,
      reason: "register_unavailable",
    },
  ])("a budget refusal ($refusal) sends nothing", async (row) => {
    const { requests, state, readDocket } = register(THREE_FILINGS);
    state.refusal = new IsirLookupBudgetError({
      message: "refused",
      reason: row.refusal,
    });
    const refused = await readDocket(REQUEST);
    expect(refused.isErr() && refused.error.reason).toBe(row.reason);
    expect(requests).toEqual([]);
  });
});

describe("listIsirDocket", () => {
  const total = 2 * ISIR_FILINGS_PAGE_SIZE + 7;

  test("pages list every filing once, newest first", async () => {
    const { readDocket } = register({ status: 200, html: pageWith(total) });
    const numbers: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listed(readDocket, cursor);
      expect(page.filingsTotal).toBe(total);
      expect(page.disputes === null).toBe(cursor !== undefined);
      numbers.push(...page.filings.map(({ number }) => number));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(numbers).toEqual(
      Array.from({ length: total }, (_, index) => `A-${String(total - index)}`),
    );
  });

  test("a filing published meanwhile neither repeats nor skips an older one", async () => {
    const { state, readDocket } = register({
      status: 200,
      html: pageWith(total),
    });
    const page = await listed(readDocket);
    state.served = { status: 200, html: pageWith(total + 1) };
    state.nowMs += DOCKET_CACHE_MS;
    const next = await listed(readDocket, page.nextCursor ?? undefined);
    expect(next.filingsTotal).toBe(total + 1);
    expect(next.filings.at(0)?.number).toBe(
      `A-${String(total - ISIR_FILINGS_PAGE_SIZE)}`,
    );
  });

  test("a cursor of another docket is refused with its fix", async () => {
    const { readDocket } = register(THREE_FILINGS);
    const refused = await listIsirDocket(
      { ...REQUEST, cursor: encodePaginationCursor(["other", 2]) },
      readDocket,
    );
    expect(refused).toMatchObject({
      status: "error",
      error: {
        code: "validation_error",
        hint: "Repeat the lookup without a cursor.",
        input: "cursor",
        reason: "foreign_cursor",
      },
    });
  });

  test("a cursor that does not decode is refused as malformed", async () => {
    const { readDocket } = register(THREE_FILINGS);
    const refused = await listIsirDocket(
      { ...REQUEST, cursor: "not-a-cursor" },
      readDocket,
    );
    expect(refused).toMatchObject({
      status: "error",
      error: { input: "cursor", reason: "malformed_cursor" },
    });
  });
});

describe("createIsirLookup", () => {
  const STATE = {
    fileNumber: "38 INS 1234/2024",
    court: "Krajský soud v Praze",
    courtCode: "KSPH",
    phase: "ongoing",
    stateCode: "KONKURS",
    insolvencyDeclaredOn: "2024-05-09",
    insolvencyEndedOn: null,
    sourceDataAsOf: null,
    source_url: SOURCE_URL,
  } as const;

  const lookupOver = (readDocket: IsirDocketReader) => {
    const asked: CzInsolvencyFileNumber[] = [];
    const lookup = createIsirLookup({
      lookupProceeding: async ({ fileNumber }) => {
        asked.push(fileNumber);
        return await Promise.resolve(Result.ok(STATE));
      },
      listDocket: async (options) => await listIsirDocket(options, readDocket),
      readDocument: async () =>
        await Promise.resolve(panic("No document was asked for")),
      now: () => 0,
    });
    const run = async (fileNumber: string, cursor?: string) =>
      await lookup({
        fileNumber,
        cursor,
        permit: REQUEST.permit,
        observer: REQUEST.observer,
      });
    return { asked, run };
  };

  test("a cursor reuses the state its lookup answered", async () => {
    const { readDocket } = register({
      status: 200,
      html: pageWith(ISIR_FILINGS_PAGE_SIZE + 1),
    });
    const { asked, run } = lookupOver(readDocket);
    const { docket, ...state } = (await run("KSPH 38 INS 1234/2024")).unwrap();
    expect(state).toEqual(STATE);
    const cursor =
      docket.status === "listed" ? (docket.nextCursor ?? undefined) : undefined;
    const older = (await run("KSPH 38 INS 1234/2024", cursor)).unwrap();
    expect(older).toMatchObject({
      ...STATE,
      docket: { filings: [{ number: "A-1" }], nextCursor: null },
    });
    expect(asked).toEqual([FILE_NUMBER]);
    await run("KSPH 38 INS 1234/2024");
    expect(asked).toHaveLength(2);
  });

  test("the state is answered, and the page reported, when it is not readable", async () => {
    const { readDocket } = register({ status: 200, html: "<html></html>" });
    const { run } = lookupOver(readDocket);
    const logs = installRecordingLogger();
    try {
      expect((await run("KSPH 38 INS 1234/2024")).unwrap()).toMatchObject({
        ...STATE,
        docket: { status: "unavailable", reason: "page_not_readable" },
      });
      expect(logs.at("ERROR").map(({ message }) => message)).toEqual([
        "businessregistries.isir.docket_page_unreadable",
      ]);
    } finally {
      logs.restore();
    }
  });

  test.each([
    {
      name: "a file number without a court",
      fileNumber: "38 INS 1234/2024",
      cursor: undefined,
      input: "courtCode",
    },
    {
      name: "a cursor of another tool",
      fileNumber: "KSPH 38 INS 1234/2024",
      cursor: encodePaginationCursor(["a", "b"]),
      input: "cursor",
    },
  ])(
    "$name is refused before any request",
    async ({ fileNumber, cursor, input }) => {
      const { requests, readDocket } = register(THREE_FILINGS);
      const { asked, run } = lookupOver(readDocket);
      expect(await run(fileNumber, cursor)).toMatchObject({
        status: "error",
        error: { code: "validation_error", input },
      });
      expect([asked, requests]).toEqual([[], []]);
    },
  );
});
