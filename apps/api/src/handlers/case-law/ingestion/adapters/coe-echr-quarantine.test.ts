import { panic } from "better-result";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import * as v from "valibot";

import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";

import { fingerprintReconciliationPayload } from "@/api/lib/legal-search/reconciliation-payload";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { coeEchrAdapter } from "./coe-echr";
import { HUDOC_ROW, hudocQuarantinePayload } from "./coe-echr-record";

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
const stated = { ...listed.output.columns, isplaceholder: "True" };
const fetchState = createTestFetch();
afterEach(() => {
  fetchState.restore();
  setSystemTime();
});

test("the crawl checkpoints valid neighbors and preserves a counted row with no locator", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  const missing = {
    columns: {
      ...stated,
      docname: "ZUBAC v. CROATIA (REVIEW)",
      itemid: "",
      sourcedocnumberowstext: null,
    },
  };
  const rows = [
    {
      columns: { ...stated, itemid: "", sourcedocnumberowstext: "001-181820" },
    },
    missing,
    {
      columns: { ...stated, itemid: "", sourcedocnumberowstext: "001-181822" },
    },
    { columns: { ...stated, itemid: "001-181823" } },
  ];
  const requests: string[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      requests.push(url.pathname);
      return Response.json({ resultcount: rows.length, results: rows });
    }),
  );
  const page = (await coeEchrAdapter.fetchPage(null, {})).unwrap();
  const quarantine =
    page.decisions.find(
      (decision) =>
        decision.metadata["hudocTextState"] === "publisher-listing-quarantine",
    ) ?? panic("Missing HUDOC quarantine row");
  expect(page.decisions.map((decision) => decision.sourceDocumentId)).toEqual([
    "001-181820",
    quarantine.sourceDocumentId,
    "001-181822",
    "001-181823",
  ]);
  expect(quarantine).toMatchObject({
    sourceDocumentId: expect.stringMatching(/^hudoc-quarantine:[0-9a-f]{64}$/u),
    isListingOnly: true,
    language: "en",
  });
  const parts = decodeSourceRawEnvelope(quarantine.sourceRaw ?? "");
  const rawListing: unknown = JSON.parse(parts?.["listing"] ?? "null");
  expect(rawListing).toEqual(missing);
  expect(page.nextCursor).toBe(
    JSON.stringify({ date: "2018-04-05", language: "FRE", page: 0 }),
  );
  expect(requests).toEqual(["/app/query/results"]);

  const historical = await coeEchrAdapter.reconciliation.listSlicePage({
    slice: "2018-04:ENG",
    page: 0,
  });
  expect(historical.publisherCount).toBe(4);
  expect(page.decisions.map((decision) => decision.sourceDocumentId)).toEqual(
    historical.items.map(({ identity }) =>
      identity.type === "document"
        ? identity.sourceDocumentId
        : panic("HUDOC reconciliation must list a document identity"),
    ),
  );
  const pending =
    historical.items.at(1) ??
    panic("Counted HUDOC quarantine identity is missing from reconciliation");
  const archived = await coeEchrAdapter.reconciliation.buildDecision(
    pending.payload,
  );
  expect(archived).toMatchObject({
    type: "built",
    decision: {
      sourceDocumentId: quarantine.sourceDocumentId,
      sourceRaw: quarantine.sourceRaw,
    },
  });

  const repaired = {
    columns: {
      ...missing.columns,
      itemid: "001-181821",
      sourcedocnumberowstext: "001-181821",
      rank: "1.25",
    },
  };
  const built = await coeEchrAdapter.reconciliation.buildDecision(repaired);
  expect(built).toMatchObject({
    type: "built",
    decision: {
      sourceDocumentId: "001-181821",
      sourceDocumentIdRepairAliases: [quarantine.sourceDocumentId],
    },
  });
  const other = await coeEchrAdapter.reconciliation.buildDecision({
    columns: { ...repaired.columns, docname: stated.docname },
  });
  expect(other.type).toBe("built");
  if (other.type === "built") {
    expect(other.decision.sourceDocumentIdRepairAliases).not.toContain(
      quarantine.sourceDocumentId,
    );
  }
});

test("the crawl archives invalid row shapes but rejects well-formed rows from outside the dated query", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  const malformed = { columns: { ...stated, kpdate: { state: "pending" } } };
  fetchState.set(
    asFetchMock(async () =>
      Response.json({
        resultcount: 2,
        results: [malformed, { columns: stated }],
      }),
    ),
  );
  const page = (await coeEchrAdapter.fetchPage(null, {})).unwrap();
  expect(page.decisions).toHaveLength(2);
  const quarantined =
    page.decisions.at(0) ?? panic("Missing malformed row archive");
  expect(quarantined).toMatchObject({
    metadata: { hudocTextState: "publisher-listing-quarantine" },
  });
  const parts = decodeSourceRawEnvelope(quarantined.sourceRaw ?? "");
  const rawListing: unknown = JSON.parse(parts?.["listing"] ?? "null");
  expect(rawListing).toEqual(malformed);

  fetchState.set(
    asFetchMock(async () =>
      Response.json({
        resultcount: 1,
        results: [{ columns: { ...stated, kpdate: "2018-04-06T00:00:00" } }],
      }),
    ),
  );
  expect(await coeEchrAdapter.fetchPage(null, {})).toMatchObject({
    status: "error",
    error: { message: expect.stringContaining("outside its query") },
  });
});

test.each([
  { itemid: "001-181821", sourcedocnumberowstext: null },
  { itemid: { state: "pending" }, sourcedocnumberowstext: "001-181821" },
])(
  "quarantine and corrected listing share the independently readable locator (%j)",
  async (locator) => {
    setSystemTime(new Date("2018-04-06T12:00:00Z"));
    const malformed = {
      columns: { ...stated, ...locator, kpdate: { state: "pending" } },
    };
    const corrected = { columns: stated };
    let observed: unknown = malformed;
    fetchState.set(
      asFetchMock(async () =>
        Response.json({ resultcount: 1, results: [observed] }),
      ),
    );
    const checkpoint = (await coeEchrAdapter.fetchPage(null, {})).unwrap();
    expect(checkpoint.decisions).toMatchObject([
      {
        sourceDocumentId: "001-181821",
        metadata: { hudocTextState: "publisher-listing-quarantine" },
      },
    ]);
    const earlier = await coeEchrAdapter.reconciliation.listSlicePage({
      slice: "2018-04:ENG",
      page: 0,
    });
    observed = corrected;
    const fresh = await coeEchrAdapter.reconciliation.listSlicePage({
      slice: "2018-04:ENG",
      page: 0,
    });
    expect(earlier.items.map(({ identity }) => identity)).toEqual(
      fresh.items.map(({ identity }) => identity),
    );
    expect(earlier.items.at(0)).toMatchObject({ payload: { raw: malformed } });
    expect(fresh.items.at(0)).toMatchObject({ payload: corrected });
  },
);

test("reconciliation sees amended malformed evidence at the same document locator", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  const original = { columns: { ...stated, kpdate: { state: "pending" } } };
  const amended = {
    columns: { ...original.columns, docname: "ZUBAC v. CROATIA (REVIEW)" },
  };
  let observed = original;
  fetchState.set(
    asFetchMock(async () =>
      Response.json({ resultcount: 1, results: [observed] }),
    ),
  );
  const { reconciliation } = coeEchrAdapter;
  const firstSeen = (await coeEchrAdapter.fetchPage(null, {})).unwrap();
  const quarantined =
    firstSeen.decisions.at(0) ?? panic("Missing original archive");
  const listItem = async () => {
    const listing = await reconciliation.listSlicePage({
      slice: "2018-04:ENG",
      page: 0,
    });
    return listing.items.at(0) ?? panic("Missing HUDOC reconciliation item");
  };
  const before = await listItem();
  observed = amended;
  const after = await listItem();
  expect(before.identity).toEqual({
    type: "document",
    sourceDocumentId: "001-181821",
  });
  expect(after.identity).toEqual(before.identity);

  const { storedListingRevisionKey } = reconciliation;
  const storedRevision = quarantined.metadata[storedListingRevisionKey] ?? null;
  expect(fingerprintReconciliationPayload(storedRevision)).toBe(
    fingerprintReconciliationPayload(reconciliation.revisionOf(before.payload)),
  );
  expect(fingerprintReconciliationPayload(storedRevision)).not.toBe(
    fingerprintReconciliationPayload(reconciliation.revisionOf(after.payload)),
  );

  const archived = await reconciliation.buildDecision(after.payload);
  if (archived.type !== "built") {
    panic("Missing revised HUDOC archive");
  }
  const parts = decodeSourceRawEnvelope(archived.decision.sourceRaw ?? "");
  const rawListing: unknown = JSON.parse(parts?.["listing"] ?? "null");
  expect(rawListing).toEqual(amended);
  expect(
    fingerprintReconciliationPayload(
      archived.decision.metadata[storedListingRevisionKey],
    ),
  ).toBe(
    fingerprintReconciliationPayload(reconciliation.revisionOf(after.payload)),
  );

  const { rank: _rank, ...validRevision } = stated;
  expect(reconciliation.revisionOf({ columns: stated })).toEqual(validRevision);
});

test("quarantine retains publisher rank without treating rank changes as revisions", async () => {
  const original = {
    columns: { ...stated, kpdate: { state: "pending" }, rank: "1" },
  };
  const reranked = { columns: { ...original.columns, rank: "2" } };
  const amended = {
    columns: { ...reranked.columns, docname: "ZUBAC v. CROATIA (REVIEW)" },
  };
  const { reconciliation } = coeEchrAdapter;
  const originalRevision = reconciliation.revisionOf(
    hudocQuarantinePayload(original, "ENG"),
  );
  const rerankedPayload = hudocQuarantinePayload(reranked, "ENG");
  expect(reconciliation.revisionOf(rerankedPayload)).toEqual(originalRevision);
  expect(
    reconciliation.revisionOf(hudocQuarantinePayload(amended, "ENG")),
  ).not.toEqual(originalRevision);

  const archived = await reconciliation.buildDecision(rerankedPayload);
  if (archived.type !== "built") {
    panic("Missing reranked HUDOC archive");
  }
  expect(
    fingerprintReconciliationPayload(
      archived.decision.metadata[reconciliation.storedListingRevisionKey],
    ),
  ).toBe(fingerprintReconciliationPayload(originalRevision));
  const parts = decodeSourceRawEnvelope(archived.decision.sourceRaw ?? "");
  expect(parts?.["listing"]).toBe(JSON.stringify(reranked));
});
