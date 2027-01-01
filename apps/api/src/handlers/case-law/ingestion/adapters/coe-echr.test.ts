import { panic, Result } from "better-result";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import { coeEchrRetention } from "../retention/sources/coe-echr";
import { coeEchrAdapter } from "./coe-echr";
import { listHudocWindowPage } from "./coe-echr-listing";
import { buildHudocDecision, HUDOC_ROW, HUDOC_SELECT } from "./coe-echr-record";

const fixtures = new URL("__fixtures__/coe-echr/", import.meta.url);
const readListing = async (name: string) =>
  v.parse(
    v.object({ results: v.array(v.unknown()) }),
    await Bun.file(new URL(name, fixtures)).json(),
  ).results;
const paired = await readListing("pair.json");
const official = paired.flatMap((item) => {
  const parsed = v.safeParse(HUDOC_ROW, item);
  return parsed.success ? [parsed.output] : [];
});
const rowFor = (id: string) =>
  official.find(({ columns }) => columns.itemid === id) ??
  panic("Missing recorded HUDOC listing row");
const english = rowFor("001-181821");
const french = rowFor("001-182297");
const englishDocx = await Bun.file(
  new URL("zubac-verified.docx", fixtures),
).arrayBuffer();
const frenchDocx = await Bun.file(
  new URL("zubac-fr.docx", fixtures),
).arrayBuffer();
const fetchState = createTestFetch();
const urlOf = (input: string | URL | Request) =>
  new URL(input instanceof Request ? input.url : input.toString());

afterEach(() => {
  fetchState.restore();
  setSystemTime();
});

test("paired official expressions preserve itemids, work ECLI, listing metadata and exact DOCX", async () => {
  const documentUrls: string[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = urlOf(input);
      const id = url.searchParams.get("id");
      if (id === null) {
        panic("Expected a HUDOC document id on the conversion URL");
      }
      documentUrls.push(url.pathname);
      expect(url.searchParams.get("filename")).toBe(`${id}.docx`);
      return new Response(
        id === english.columns.itemid ? englishDocx : frenchDocx,
      );
    }),
  );
  const en = await coeEchrAdapter.reconciliation.buildDecision(english);
  const fr = await coeEchrAdapter.reconciliation.buildDecision(french);
  if (en.type !== "built" || fr.type !== "built") {
    panic("Expected both recorded DOCX expressions to build");
  }
  expect(documentUrls).toEqual([
    "/app/conversion/docx",
    "/app/conversion/docx",
  ]);
  expect(en.decision).toMatchObject({
    sourceDocumentId: "001-181821",
    language: "en",
    caseNumber: "40160/12",
    decisionType: "judgment",
    ecli: "ECLI:CE:ECHR:2018:0405JUD004016012",
    metadata: {
      applicationNumbers: ["40160/12"],
      caseName: english.columns.docname,
      respondentStates: ["HRV"],
      importance: "1",
      articles: ["6", "6-1"],
      separateOpinion: false,
      hudocTextRoute: "docx",
      hudoc: { doctypebranch: "GRANDCHAMBER", scl: english.columns.scl },
    },
  });
  expect(fr.decision).toMatchObject({
    sourceDocumentId: "001-182297",
    language: "fr",
    decisionType: "arrêt",
    ecli: en.decision.ecli,
  });
  expect(en.decision.metadata["citedCases"]).toContain(
    "Andrejeva v. Latvia [GC], no 55707/00, § 97, ECHR 2009",
  );
  const decision = en.decision;
  const sourceRaw = decision.sourceRaw ?? panic("Missing HUDOC envelope");
  const sourceRawObjects =
    decision.sourceRawObjects ?? panic("Missing HUDOC DOCX sidecar");
  const document =
    sourceRawObjects["document"] ?? panic("Missing HUDOC document");
  expect(sha256Hex(document.bytes)).toBe(
    sha256Hex(new Uint8Array(englishDocx)),
  );
  const parts =
    decodeSourceRawEnvelope(sourceRaw) ?? panic("Unreadable HUDOC envelope");
  expect(JSON.parse(parts["listing"] ?? "null")).toEqual(english);
  const projection = await coeEchrRetention.project(sourceRaw, {
    sourceRawObjects,
  });
  expect(projection).toMatchObject({
    type: "source",
    source: { type: "paragraphs" },
  });
  const raw = new TextEncoder().encode(
    encodeSourceRawEnvelope(parts, {
      document: {
        location: "retained-hudoc-document",
        byteLength: document.bytes.length,
        sha256: sha256Hex(document.bytes),
        contentType: DOCX_MIME_TYPE,
      },
    }),
  );
  const replay = await coeEchrAdapter.reparseStoredRaw?.({
    raw,
    readObject: async (location) =>
      Result.ok(location === "retained-hudoc-document" ? document.bytes : null),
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
  expect(replay).toMatchObject({
    type: "parsed",
    result: { rawHash: decision.rawHash, documentAst: decision.documentAst },
  });
  expect(documentUrls).toHaveLength(2);
});

test("the selected HUDOC row preserves explicit null metadata when its DOCX is parsed", async () => {
  const rows = await readListing("widefields.json");
  const shape = v.object({ columns: v.record(v.string(), v.unknown()) });
  const record = rows
    .map((row) => v.parse(shape, row))
    .find(({ columns }) => columns["itemid"] === "001-229896");
  if (record === undefined) {
    panic("Missing recorded HUDOC row for Suty");
  }
  const select = new Set(HUDOC_SELECT.split(","));
  const columns = Object.fromEntries(
    Object.entries(record.columns).filter(([field]) => select.has(field)),
  );
  expect(columns).toMatchObject({
    judges: null,
    concepts: null,
    locations: null,
  });
  const row = v.parse(HUDOC_ROW, { columns });
  const bytes = new Uint8Array(
    await Bun.file(new URL("french-only.docx", fixtures)).arrayBuffer(),
  );
  const built = await buildHudocDecision(row, { type: "docx", bytes });
  expect(built).toMatchObject({
    sourceDocumentId: "001-229896",
    isListingOnly: false,
    metadata: { hudoc: { judges: null, concepts: null, locations: null } },
  });
  const raw = decodeSourceRawEnvelope(built.sourceRaw ?? "");
  const rawListing: unknown = JSON.parse(raw?.["listing"] ?? "null");
  expect(rawListing).toEqual({ columns });
});

test("publisher placeholders retain the listed language expression without requesting a document", async () => {
  const listing = await readListing("french-only-identity.json");
  const counterpart = listing
    .map((row) => v.safeParse(HUDOC_ROW, row))
    .find((row) => row.success && row.output.columns.itemid === "001-230321");
  if (counterpart?.success !== true) {
    panic("Missing recorded French-only counterpart");
  }
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(null, { status: 404 });
    }),
  );
  const outcome = await coeEchrAdapter.reconciliation.buildDecision(
    counterpart.output,
  );
  expect(outcome).toMatchObject({
    type: "built",
    decision: {
      sourceDocumentId: "001-230321",
      language: "en",
      isListingOnly: true,
      metadata: { hudocTextState: "publisher-placeholder" },
    },
  });
  expect(requests).toBe(0);
});

test("a non-Word listing still asks for DOCX and marks a stated absence as no DOCX", async () => {
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(null, { status: 404 });
    }),
  );
  const outcome = await coeEchrAdapter.reconciliation.buildDecision({
    ...english,
    columns: { ...english.columns, application: "TEXT" },
  });
  expect(outcome).toMatchObject({
    type: "built",
    decision: {
      isListingOnly: true,
      metadata: {
        hudocTextState: "publisher-non-docx",
        applicationNumbers: ["40160/12"],
        hudoc: { application: "TEXT" },
      },
    },
  });
  expect(requests).toBe(1);
});

test("the alternate publisher locator archives a listed decision whose DOCX is absent", async () => {
  const requested: URL[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      requested.push(urlOf(input));
      return new Response(null, { status: 404 });
    }),
  );
  const outcome = await coeEchrAdapter.reconciliation.buildDecision({
    ...english,
    columns: {
      ...english.columns,
      itemid: "",
      sourcedocnumberowstext: "001-181821",
    },
  });
  expect(outcome).toMatchObject({
    type: "built",
    decision: {
      sourceDocumentId: "001-181821",
      isListingOnly: true,
      metadata: {
        hudocTextState: "document-absent",
        applicationNumbers: ["40160/12"],
      },
    },
  });
  expect(requested.map((url) => url.searchParams.get("id"))).toEqual([
    "001-181821",
  ]);
});

test("a challenge served in an HTTP 200 response halts the entire crawl after one request", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  let requests = 0;
  fetchState.set(
    asFetchMock(async () => {
      requests++;
      return new Response(
        '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1"></script></body></html>',
        { headers: { "Content-Type": "text/html" } },
      );
    }),
  );
  const result = await coeEchrAdapter.fetchPage(null, {});
  expect(result).toMatchObject({
    status: "error",
    error: { stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL },
  });
  expect(requests).toBe(1);
});

test("a document challenge aborts the page before requesting later listed documents", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  const requested: URL[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = urlOf(input);
      requested.push(url);
      if (url.pathname === "/app/query/results") {
        return Response.json({
          resultcount: 2,
          results: [
            english,
            {
              ...english,
              columns: { ...english.columns, itemid: "001-181822" },
            },
          ],
        });
      }
      return new Response("publisher interstitial", {
        headers: { "cf-mitigated": "challenge" },
      });
    }),
  );
  const result = await coeEchrAdapter.fetchPage(null, {});
  expect(result).toMatchObject({
    status: "error",
    error: { stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL },
  });
  expect(requested.map((url) => url.searchParams.get("id"))).toEqual([
    null,
    "001-181821",
  ]);
});

test("the closed-day cursor parks without requests and restarts a withdrawn saved page", async () => {
  setSystemTime(new Date("2018-04-06T12:00:00Z"));
  const requested: URL[] = [];
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      requested.push(urlOf(input));
      return Response.json({ resultcount: 0, results: [] });
    }),
  );
  const parked = JSON.stringify({
    date: "2018-04-06",
    language: "ENG",
    page: 0,
  });
  expect((await coeEchrAdapter.fetchPage(parked, {})).unwrap()).toMatchObject({
    nextCursor: parked,
    publisherRequest: "none",
  });
  expect(requested).toHaveLength(0);
  const resumed = JSON.stringify({
    date: "2018-04-05",
    language: "ENG",
    page: 1,
    count: 13,
    after: "001-181821",
  });
  expect((await coeEchrAdapter.fetchPage(resumed, {})).unwrap()).toMatchObject({
    nextCursor: JSON.stringify({
      date: "2018-04-05",
      language: "ENG",
      page: 0,
    }),
    publisherRequest: "answered",
  });
  expect(requested.map((url) => url.searchParams.get("start"))).toEqual(["12"]);
});

test("an over-cap window returns pages from both disjoint date ranges and rejects inconsistent counts", async () => {
  const from = Temporal.PlainDate.from("2018-04-05");
  const to = from.add({ days: 1 });
  let drifted = false;
  fetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = urlOf(input);
      const query = url.searchParams.get("query") ?? "";
      const start = Number(url.searchParams.get("start"));
      const length = Number(url.searchParams.get("length"));
      const first = query.includes('kpdate>="2018-04-05');
      const last = query.includes('kpdate<="2018-04-06');
      const rightCount = drifted ? 5000 : 5001;
      const partitionCount = first ? 5000 : rightCount;
      const count = first && last ? 10_001 : partitionCount;
      const date = first ? from : to;
      return Response.json({
        resultcount: count,
        results: Array.from(
          { length: Math.min(length, count - start) },
          (_, index) => ({
            columns: {
              ...english.columns,
              itemid: `001-${(first ? 100_000 : 200_000) + start + index}`,
              kpdate: `${date.toString()}T00:00:00`,
            },
          }),
        ),
      });
    }),
  );
  const options = {
    window: { from, to, language: "ENG" as const },
    pageSize: 200,
  };
  const leftEnd = await listHudocWindowPage({ ...options, page: 24 });
  const rightStart = await listHudocWindowPage({ ...options, page: 25 });
  const rightEnd = await listHudocWindowPage({ ...options, page: 50 });
  expect(leftEnd.rows.at(-1)?.sourceDocumentId).toBe("001-104999");
  expect(rightStart.rows.at(0)?.sourceDocumentId).toBe("001-200000");
  expect(rightEnd).toMatchObject({ count: 10_001, totalPages: 51 });
  expect(rightEnd.rows.map((row) => row.sourceDocumentId)).toEqual([
    "001-205000",
  ]);
  drifted = true;
  expect(
    await Result.tryPromise(
      async () => await listHudocWindowPage({ ...options, page: 0 }),
    ),
  ).toMatchObject({
    status: "error",
    error: {
      cause: { message: expect.stringContaining("does not reconcile") },
    },
  });
});
