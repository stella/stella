import { panic, Result } from "better-result";
import { afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { coeEchrAdapter } from "./coe-echr";
import { listHudocWindowPage } from "./coe-echr-listing";
import { HUDOC_ROW } from "./coe-echr-record";

const fixtures = new URL("__fixtures__/coe-echr/", import.meta.url);
const pair = v.parse(
  v.object({ results: v.array(v.unknown()) }),
  await Bun.file(new URL("pair.json", fixtures)).json(),
);
const listed = pair.results
  .map((row) => v.safeParse(HUDOC_ROW, row))
  .find((row) => row.success && row.output.columns.itemid === "001-181821");
if (listed?.success !== true) {
  panic("Missing recorded English HUDOC judgment");
}
const english = listed.output;
const fetchState = createTestFetch();
const CLOUDFLARE_CHALLENGE =
  '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>';
afterEach(() => fetchState.restore());

test("the bounded HUDOC recheck can recover a stored placeholder without a listing revision", async () => {
  const recheck = coeEchrAdapter.reconciliation.textlessHeldRecheck;
  expect(recheck).toMatchObject({
    minimumAgeDays: 7,
    perWorkUnitLimit: 12,
    values: [
      "publisher-placeholder",
      "publisher-non-docx",
      "document-absent",
      "document-unreadable",
    ],
  });
  const placeholder = {
    ...english,
    columns: { ...english.columns, isplaceholder: "true" },
  };
  const observed =
    await coeEchrAdapter.reconciliation.buildDecision(placeholder);
  if (observed.type !== "built") {
    panic("Expected a retained HUDOC placeholder");
  }
  const { decision } = observed;
  expect(decision.isListingOnly).toBe(true);
  expect(decision.fulltext).toBeUndefined();
  const requests: string[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      requests.push(url.searchParams.get("id") ?? "");
      return new Response(Bun.file(new URL("zubac-verified.docx", fixtures)));
    }),
  );
  const restored = await recheck.buildDecisionFromStored({
    raw: new TextEncoder().encode(decision.sourceRaw),
    contentType: decision.sourceRawContentType ?? null,
    caseNumber: decision.caseNumber,
    sourceDocumentId: decision.sourceDocumentId ?? null,
    language: decision.language,
    court: decision.court,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata: decision.metadata,
  });
  expect(restored).toMatchObject({
    type: "built",
    decision: {
      isListingOnly: false,
      fulltext: expect.stringContaining("ZUBAC"),
    },
  });
  expect(requests).toEqual(["001-181821"]);
});

test.each([
  {
    body: "Temporarily unable to process downloads",
    contentType: "text/html; charset=UTF-8",
  },
  {
    body: "<!-- Publisher response --><div>Temporarily unable to process downloads</div>",
    contentType: "text/plain",
  },
  { body: "<span>Access denied</span>", contentType: "text/plain" },
  { body: "%PDF-1.7", contentType: "application/pdf" },
  { body: "PK\x03\x04truncated", contentType: "application/octet-stream" },
])(
  "the conversion route reports a non-ZIP success response as unavailable ($contentType)",
  async ({ body, contentType }) => {
    let requests = 0;
    fetchState.set(
      asFetchMock(async () => {
        requests++;
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": contentType },
        });
      }),
    );
    const built = await Result.tryPromise(
      async () => await coeEchrAdapter.reconciliation.buildDecision(english),
    );
    expect(built).toMatchObject({
      status: "error",
      error: {
        cause: {
          reason: "unexpected-format",
          stopKind: INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
          responseStatus: 200,
        },
      },
    });
    expect(requests).toBe(1);
  },
);

test("a bot challenge on the conversion route fails the build as a publisher refusal", async () => {
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(CLOUDFLARE_CHALLENGE, {
        headers: { "Content-Type": "text/html" },
      });
    }),
  );
  const built = await Result.tryPromise(
    async () => await coeEchrAdapter.reconciliation.buildDecision(english),
  );
  expect(built).toMatchObject({
    status: "error",
    error: {
      cause: {
        reason: "interstitial",
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        responseStatus: 200,
      },
    },
  });
  expect(requests).toBe(1);
});

test("the conversion route reads an intact DOCX despite its content type", async () => {
  fetchState.set(
    asFetchMock(
      async () =>
        new Response(Bun.file(new URL("zubac-verified.docx", fixtures)), {
          headers: { "Content-Type": "text/html" },
        }),
    ),
  );
  expect(
    await coeEchrAdapter.reconciliation.buildDecision(english),
  ).toMatchObject({
    type: "built",
    decision: { isListingOnly: false },
  });
});

test.each([401, 403])(
  "a %i on the conversion route fails the build as a typed publisher refusal",
  async (status) => {
    fetchState.set(asFetchMock(async () => new Response(null, { status })));
    const built = await Result.tryPromise(
      async () => await coeEchrAdapter.reconciliation.buildDecision(english),
    );
    expect(built).toMatchObject({
      status: "error",
      error: {
        cause: {
          _tag: "AdapterFetchError",
          stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
          httpStatus: status,
        },
      },
    });
  },
);

test("the publisher total preserves refusal classification and does not retry", async () => {
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(null, {
        status: 403,
        headers: { "Retry-After": "864000" },
      });
    }),
  );
  const total = await Result.tryPromise(
    async () => await coeEchrAdapter.getTotalCount(AbortSignal.timeout(1000)),
  );
  expect(total).toMatchObject({
    status: "error",
    error: {
      cause: {
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        httpStatus: 403,
        retryAfter: "864000",
      },
    },
  });
  expect(requests).toBe(1);
});

test("the publisher total rejects invalid UTF-8 before interpreting JSON", async () => {
  const body = new TextEncoder().encode(
    '{"resultcount":1,"results":[{"columns":{"docname":"X"}}]}',
  );
  const marker = body.indexOf(0x58);
  expect(marker).toBeGreaterThan(0);
  body[marker] = 0xff;
  fetchState.set(asFetchMock(async () => new Response(body)));
  expect(
    await coeEchrAdapter.getTotalCount(AbortSignal.timeout(1000)),
  ).toMatchObject({
    type: "probe-failed",
    errorTag: "unreadable-payload",
  });
});

test("the publisher total classifies a challenge with an invalid UTF-8 byte as a refusal", async () => {
  const body = new TextEncoder().encode(
    CLOUDFLARE_CHALLENGE.replace("<body>", "<body><p>X</p>"),
  );
  const marker = body.indexOf(0x58);
  expect(marker).toBeGreaterThan(0);
  body[marker] = 0xff;
  fetchState.set(asFetchMock(async () => new Response(body)));
  const total = await Result.tryPromise(
    async () => await coeEchrAdapter.getTotalCount(AbortSignal.timeout(1000)),
  );
  expect(total).toMatchObject({
    status: "error",
    error: {
      cause: {
        stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
        responseStatus: 200,
      },
    },
  });
});

test("a daily HUDOC window includes afternoon decisions and excludes the next midnight", async () => {
  const day = Temporal.PlainDate.from("2018-04-05");
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      const query = url.searchParams.get("query") ?? "";
      const rows = [
        {
          ...english,
          columns: { ...english.columns, kpdate: "2018-04-05T12:00:00" },
        },
        {
          ...english,
          columns: {
            ...english.columns,
            itemid: "001-181822",
            kpdate: "2018-04-06T00:00:00",
          },
        },
      ];
      const { end, operator } =
        /kpdate(?<operator><=?)"(?<end>[^"]+)"/u.exec(query)?.groups ?? {};
      if (end === undefined) {
        panic("Expected a HUDOC upper date bound");
      }
      const cutoff = Temporal.Instant.from(end);
      const included = rows.filter(({ columns }) => {
        const compared = Temporal.Instant.compare(`${columns.kpdate}Z`, cutoff);
        return compared < 0 || (compared === 0 && operator === "<=");
      });
      return Response.json({ resultcount: included.length, results: included });
    }),
  );
  const page = await listHudocWindowPage({
    window: { from: day, to: day, language: "ENG" },
    page: 0,
    pageSize: 200,
  });
  expect(page.count).toBe(1);
  expect(page.rows.map((row) => row.sourceDocumentId)).toEqual(["001-181821"]);
});

test("a single over-cap day stops with a named diagnostic before requesting child windows", async () => {
  const day = Temporal.PlainDate.from("2018-04-05");
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return Response.json({ resultcount: 10_001, results: [english] });
    }),
  );
  const page = await Result.tryPromise(
    async () =>
      await listHudocWindowPage({
        window: { from: day, to: day, language: "ENG" },
        page: 0,
        pageSize: 1,
      }),
  );
  expect(page).toMatchObject({
    status: "error",
    error: {
      cause: {
        name: "HudocDailyResultCapError",
        message: expect.stringContaining("2018-04-05, ENG, 10001"),
        stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
      },
    },
  });
  expect(requests).toBe(1);
});
