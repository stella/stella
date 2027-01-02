import { panic } from "better-result";
import { describe, expect, it, spyOn } from "bun:test";

import { AT_BVWG_SOURCE } from "@stll/case-law-adapters/at-bvwg";
import {
  assembleAtRisDecision,
  AT_COURTS_SOURCE,
  atRisLastCompleteMonth,
  atRisMonthOf,
  atRisNextMonth,
  atRisPreviousMonth,
  createAtCourtsAdapter,
} from "@stll/case-law-adapters/at-courts";
import { AT_RIS_HEADNOTE_METADATA_URL_SCHEMA } from "@stll/case-law-adapters/at-courts.metadata-urls";
import type { AtRisReadText } from "@stll/case-law-adapters/at-ris-throttle";
import { AT_UMSE_SOURCE } from "@stll/case-law-adapters/at-umse";
import { AT_VFGH_SOURCE } from "@stll/case-law-adapters/at-vfgh";
import { readGatedResponseText } from "@stll/case-law-adapters/publisher-read";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
  toPlainTextIngestionResult,
  withStoredReadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";

import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import { readGzipJson } from "@/api/lib/gzip-json";
import { isRecord } from "@/api/lib/type-guards";
import {
  rejectionOf,
  requireReconciliation,
} from "@/api/tests/helpers/case-law-adapter-test-utils";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const SOURCE_ID = "JJT_20260115_OGH0002_0010OB00001_26A0000_000";
const SECOND_SOURCE_ID = "JJT_20260115_OGH0002_0010OB00001_26A0000_001";
const CASE_NUMBER = "1 Ob 1/26a";

const documentUrl = (id: string, extension: "html" | "xml") =>
  `https://ogd.ris.bka.gv.at/Dokumente/Justiz/${id}/${id}.${extension}`;

const listingItem = (
  id: string | null = SOURCE_ID,
  organ = "OGH",
): Record<string, unknown> => ({
  Data: {
    Metadaten: {
      Technisch: {
        ...(id === null ? {} : { ID: id }),
        Applikation: "Justiz",
        Organ: organ,
      },
      Allgemein: {
        Veroeffentlicht: "2026-01-20",
        Geaendert: "2026-01-21",
        DokumentUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=${id ?? "missing"}`,
      },
      Judikatur: {
        Dokumenttyp: "Text",
        Geschaeftszahl: { item: CASE_NUMBER },
        Normen: { item: ["ABGB §1295", "ZPO §502"] },
        Entscheidungsdatum: "2026-01-15",
        EuropeanCaseLawIdentifier:
          "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.000",
        Justiz: {
          Gericht: organ,
          Rechtsgebiete: { item: "Zivilrecht" },
          Rechtssatznummern: { item: "RS0135001" },
          Entscheidungstexte: {
            item: {
              Geschaeftszahl: CASE_NUMBER,
              Entscheidungsart: "Beschluss",
            },
          },
        },
      },
    },
    Dokumentliste: {
      ContentReference: {
        Urls: {
          ContentUrl: [
            ...(id === null
              ? []
              : [
                  { DataType: "Xml", Url: documentUrl(id, "xml") },
                  { DataType: "Html", Url: documentUrl(id, "html") },
                ]),
          ],
        },
      },
    },
  },
});

const HEADNOTE_ID = "JJR_20260115_OGH0002_0010OB00001_26A0000_001";

/** A headnote document of the same decision, as the publisher lists one. */
const headnoteItem = (): Record<string, unknown> => ({
  Data: {
    Metadaten: {
      Technisch: {
        ID: HEADNOTE_ID,
        Applikation: "Justiz",
        Organ: "OGH",
      },
      Allgemein: {
        DokumentUrl: `https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=${HEADNOTE_ID}`,
      },
      Judikatur: {
        Dokumenttyp: "Rechtssatz",
        Geschaeftszahl: { item: CASE_NUMBER },
        Entscheidungsdatum: "2026-01-15",
        EuropeanCaseLawIdentifier:
          "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.001",
        EntscheidungstextUrl: `https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=${SOURCE_ID}`,
      },
    },
    Dokumentliste: {
      ContentReference: {
        ContentType: "MainDocument",
        Urls: {
          ContentUrl: {
            DataType: "Xml",
            Url: `https://ogd.ris.bka.gv.at/Dokumente/Justiz/${HEADNOTE_ID}/${HEADNOTE_ID}.xml`,
          },
        },
      },
    },
  },
});

/** A nested element of a listing item, for a test that edits one. */
const nestedValue = (
  value: unknown,
  path: readonly string[],
): Record<string, unknown> => {
  let current = value;
  for (const key of path) {
    current = isRecord(current) ? current[key] : undefined;
  }
  if (!isRecord(current)) {
    throw new Error(`the listing fixture states no ${path.join("/")}`);
  }
  return current;
};

const contentUrlsOf = (
  item: Record<string, unknown>,
): Record<string, unknown>[] => {
  const urls = nestedValue(item, [
    "Data",
    "Dokumentliste",
    "ContentReference",
    "Urls",
  ])["ContentUrl"];
  if (!Array.isArray(urls)) {
    throw new TypeError("the listing fixture states no content URLs");
  }
  return urls.filter((entry) => isRecord(entry));
};

const listingResponse = (
  items: readonly Record<string, unknown>[],
  total = items.length,
  pageNumber = 1,
  pageSize = 100,
): Response =>
  Response.json({
    OgdSearchResult: {
      OgdDocumentResults: {
        Hits: {
          "@pageNumber": String(pageNumber),
          "@pageSize": String(pageSize),
          "#text": String(total),
        },
        ...(items.length === 0 ? {} : { OgdDocumentReference: items }),
      },
    },
  });

/** The publisher's answer to a headnote query that matches nothing. */
const emptyHeadnoteListing = (): Response => listingResponse([], 0);

const isHeadnoteQuery = (url: string): boolean =>
  new URL(url).searchParams.get("Dokumenttyp.SucheInRechtssaetzen") === "true";

/**
 * Answers the queue in order, except the headnote query every decision now
 * makes: a test that says nothing about headnotes gets the answer the
 * publisher gives for a decision with none, so the queue stays about the
 * request under test.
 */
const readFromResponse =
  (responder: (url: string) => Promise<Response> | Response): AtRisReadText =>
  async (url, init) =>
    await readGatedResponseText({
      request: async () => await responder(url),
      signal: init.signal ?? undefined,
      refusalScope: init.refusalScope ?? "document",
    });

const queuedRequest = (
  responses: readonly Response[],
  headnotes: () => Promise<Response> | Response = emptyHeadnoteListing,
) => {
  const queue = [...responses];
  const urls: string[] = [];
  const readText = readFromResponse(async (url: string): Promise<Response> => {
    urls.push(url);
    if (isHeadnoteQuery(url)) {
      return await headnotes();
    }
    const response = queue.shift();
    if (response === undefined) {
      throw new TypeError(`Unexpected request: ${url}`);
    }
    return response;
  });
  return { readText, urls };
};

/** The slice pages a run asked the publisher for, in order. */
const slicePageNumbers = (
  urls: readonly string[],
): readonly (string | null)[] =>
  urls
    .filter(
      (url) =>
        new URL(url).origin === "https://data.bka.gv.at" &&
        !isHeadnoteQuery(url),
    )
    .map((url) => new URL(url).searchParams.get("Seitennummer"));

/** The document requests a run made, in order, without the listing queries. */
const documentRequests = (urls: readonly string[]): readonly string[] =>
  urls.filter((url) => new URL(url).pathname.startsWith("/Dokumente/"));

const rawFixtureXml = async (): Promise<string> =>
  await Bun.file(
    new URL("../parsers/__fixtures__/at-ris-jjt-1925.xml", import.meta.url),
  ).text();

const stampRisXmlHeader = (
  xml: string,
  {
    court = "OGH",
    date = "15.01.2026",
    docket = CASE_NUMBER,
    ecli = "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.000",
  }: {
    court?: string;
    date?: string;
    docket?: string;
    ecli?: string | null;
  } = {},
): string =>
  xml
    .replace(
      /<absatz\b[^>]*\bct="gericht"[^>]*>[^<]*<\/absatz>/u,
      () => `<absatz typ="erltext" ct="gericht" halign="j">${court}</absatz>`,
    )
    .replace(
      /<absatz\b[^>]*\bct="entscheidungsdatum"[^>]*>[^<]*<\/absatz>/u,
      () =>
        `<absatz typ="erltext" ct="entscheidungsdatum" halign="j">${date}</absatz>`,
    )
    .replace(
      /<absatz\b[^>]*\bct="gz"[^>]*>[^<]*<\/absatz>/u,
      () => `<absatz typ="erltext" ct="gz" halign="j">${docket}</absatz>`,
    )
    .replace(/<absatz\b[^>]*\bct="ecli"[^>]*>[^<]*<\/absatz>/u, () =>
      ecli === null
        ? ""
        : `<absatz typ="erltext" ct="ecli" halign="j">${ecli}</absatz>`,
    );

const fixtureXml = async (): Promise<string> =>
  stampRisXmlHeader(await rawFixtureXml());

describe("Austrian RIS adapter", () => {
  it("quarantines a rejected docket and finishes a stable RIS slice", async () => {
    const poison = listingItem(SECOND_SOURCE_ID);
    nestedValue(poison, ["Data", "Metadaten", "Judikatur"])["Geschaeftszahl"] =
      { item: "{\\rtf1}" };
    nestedValue(poison, [
      "Data",
      "Metadaten",
      "Judikatur",
      "Justiz",
      "Entscheidungstexte",
      "item",
    ])["Geschaeftszahl"] = "{\\rtf1}";
    const fixtures = queuedRequest([
      listingResponse([listingItem(), poison]),
      new Response(null, { status: 404 }),
      new Response(null, { status: 404 }),
    ]);
    const adapter = createAtCourtsAdapter({
      readText: fixtures.readText,
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.itemBuildFailures).toEqual([
      { kind: "refused_typed", reference: SECOND_SOURCE_ID },
    ]);
    expect(page.decisions).toHaveLength(2);
    const quarantine = page.decisions.find(
      ({ sourceDocumentId }) => sourceDocumentId === SECOND_SOURCE_ID,
    );
    expect(quarantine?.caseNumberIsPlaceholder).toBe(true);
    expect(quarantine?.sourceRaw).toContain("rtf1");
    expect(page.nextCursor).toContain("verify");
  });

  it("declares the source and the publisher's crawl delay", () => {
    const adapter = createAtCourtsAdapter();
    expect(adapter.key).toBe("at-courts");
    expect(adapter.country).toBe("AUT");
    expect(adapter.language).toBe("de");
    expect(adapter.minRequestIntervalMs).toBe(2000);
    expect(adapter.pageTimeoutMs).toBe(25 * 60_000);
    expect(adapter.maxCycleMs).toBe(30 * 60_000);
    expect(adapter.maxSyncPages).toBe(1);
    const reconciliation = requireReconciliation(adapter);
    expect(reconciliation.firstSlice).toBe("1925-04");
    expect(reconciliation.tipWindowDays).toBe(3);
  });

  it("uses inverse, lexicographically ordered UTC month slices", () => {
    expect(atRisNextMonth("2025-12")).toBe("2026-01");
    expect(atRisPreviousMonth("2026-01")).toBe("2025-12");
    expect(atRisPreviousMonth("1925-04")).toBeNull();
    expect(atRisNextMonth("not-a-month")).toBeNull();
    expect(atRisMonthOf(new Date("2024-02-29T23:30:00Z"))).toBe("2024-02");
    expect(atRisLastCompleteMonth(new Date("2024-03-01T00:00:00Z"))).toBe(
      "2024-02",
    );
    const december = atRisPreviousMonth("2026-01");
    expect(december !== null && december < "2026-01").toBe(true);
  });

  it("maps the listed RIS ID through crawl, detail, AST, and raw storage", async () => {
    const xml = await fixtureXml();
    const firstListing = listingResponse([listingItem()]);
    const verificationListing = listingResponse([listingItem()]);
    const { readText, urls } = queuedRequest([
      firstListing,
      new Response(xml, { status: 200 }),
      verificationListing,
    ]);
    const delays: number[] = [];
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText,
      sleep: async (delay) => {
        delays.push(delay);
      },
    });

    const collected = await adapter.fetchPage(null, {});
    expect(collected.isOk()).toBe(true);
    const firstPage = collected.unwrap();
    expect(firstPage.decisions).toHaveLength(1);
    const decision = firstPage.decisions[0];
    expect(decision?.sourceDocumentId).toBe(SOURCE_ID);
    expect(decision?.caseNumber === CASE_NUMBER).toBe(true);
    expect(decision?.ecli).toMatch(/^ECLI:AT:OGH0002:/u);
    expect(decision?.decisionDate).toBe("2026-01-15");
    expect(decision?.decisionType === "beschluss").toBe(true);
    expect(decision?.documentAst).not.toEqual({});
    expect(
      Object.keys(decodeSourceRawEnvelope(decision?.sourceRaw ?? "") ?? {}),
    ).toEqual(["listing", "document-xml", "headnote-listing"]);
    expect(decision?.sourceRawContentType).toBe(
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    expect(delays).toEqual([]);
    expect(new URL(urls[0] ?? "").searchParams.get("Applikation")).toBe(
      "Justiz",
    );
    expect(
      new URL(urls[0] ?? "").searchParams.get(
        "Dokumenttyp.SucheInEntscheidungstexten",
      ),
    ).toBe("true");
    expect(documentRequests(urls)).toEqual([documentUrl(SOURCE_ID, "xml")]);
    // Provenance cites the listing this page was read from, not the
    // per-decision document fetch that followed it.
    expect(firstPage.sourceUrl).toBe(urls[0]);

    const verified = await adapter.fetchPage(firstPage.nextCursor, {});
    expect(verified.isOk()).toBe(true);
    expect(verified.unwrap().decisions).toEqual([]);
  });

  it("keeps distinct publisher documents that share a docket", async () => {
    const xml = await fixtureXml();
    const { readText } = queuedRequest([
      listingResponse([listingItem(), listingItem(SECOND_SOURCE_ID)]),
      new Response(xml),
      new Response(xml),
    ]);
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async () => {},
    });

    const result = await adapter.fetchPage(null, {});
    expect(result.isOk()).toBe(true);
    expect(
      result.unwrap().decisions.map((decision) => decision.sourceDocumentId),
    ).toEqual([SOURCE_ID, SECOND_SOURCE_ID]);
    expect(
      Bun.deepEquals(
        new Set(
          result.unwrap().decisions.map((decision) => decision.caseNumber),
        ),
        new Set([CASE_NUMBER]),
      ),
    ).toBe(true);
  });

  it("validates publisher pagination across collection and verification", async () => {
    const xml = await fixtureXml();
    const foreignItems = Array.from({ length: 100 }, (_, index) =>
      listingItem(
        `JJT_20260115_AUSL0001_0010AB${String(index).padStart(5, "0")}_26A0000_000`,
        "AUSL EKMR",
      ),
    );
    const { readText, urls } = queuedRequest([
      listingResponse(foreignItems, 101, 1),
      listingResponse([listingItem()], 101, 2),
      new Response(xml),
      listingResponse(foreignItems, 101, 1),
      listingResponse([listingItem()], 101, 2),
    ]);
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText,
      sleep: async () => {},
    });

    const first = (await adapter.fetchPage(null, {})).unwrap();
    expect(first.decisions).toEqual([]);
    const second = (await adapter.fetchPage(first.nextCursor, {})).unwrap();
    expect(second.decisions).toHaveLength(1);
    const verifyFirst = (
      await adapter.fetchPage(second.nextCursor, {})
    ).unwrap();
    const verified = (
      await adapter.fetchPage(verifyFirst.nextCursor, {})
    ).unwrap();

    expect(verified.decisions).toEqual([]);
    expect(slicePageNumbers(urls)).toEqual(["1", "2", "1", "2"]);
  });

  it("restarts a stable slice whose pages contain fewer items than its total", async () => {
    const xml = await fixtureXml();
    const foreignItem = listingItem(undefined, "AUSL EKMR");
    const { readText, urls } = queuedRequest([
      listingResponse([foreignItem], 101, 1),
      listingResponse([foreignItem], 101, 2),
      listingResponse([listingItem()], 101, 1),
      new Response(xml),
    ]);
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText,
      sleep: async () => {},
    });

    const first = (await adapter.fetchPage(null, {})).unwrap();
    const second = (await adapter.fetchPage(first.nextCursor, {})).unwrap();
    const restarted = (await adapter.fetchPage(second.nextCursor, {})).unwrap();

    expect(restarted.decisions).toHaveLength(1);
    expect(slicePageNumbers(urls)).toEqual(["1", "2", "1"]);
  });

  it("rejects a listing body for a different publisher page", async () => {
    const { readText } = queuedRequest([
      listingResponse([listingItem()], 101, 2),
    ]);
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async () => {},
    });

    expect((await adapter.fetchPage(null, {})).isErr()).toBe(true);
  });

  it("refuses a monthly set beyond the reconciliation page cap", async () => {
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText: readFromResponse(() =>
        listingResponse([listingItem()], 20_001),
      ),
      sleep: async () => {},
    });

    expect((await adapter.fetchPage(null, {})).isErr()).toBe(true);
    const reconciliation = requireReconciliation(adapter);
    const rejection = await rejectionOf(
      reconciliation.listSlicePage({ slice: "2026-01", page: 0 }),
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({
      message: expect.stringContaining("exceeds 200 pages"),
    });
  });

  it("quarantines an identity-less row without blocking later documents", async () => {
    const xml = await fixtureXml();
    const unkeyable = listingItem(null);
    const { readText } = queuedRequest([
      listingResponse([unkeyable, listingItem()]),
      new Response(xml),
    ]);
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async () => {},
    });

    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.decisions).toHaveLength(2);
    expect(page.decisions[0]?.sourceDocumentId).toMatch(
      /^ris-quarantine:[a-f0-9]+$/u,
    );
    expect(
      page.decisions[0]?.metadata["detailStatus"] ===
        "publisher-id-unavailable",
    ).toBe(true);
    expect(page.decisions[1]?.sourceDocumentId).toBe(SOURCE_ID);
    expect(page.decisions[1]?.sourceDocumentIdRepairAliases).toContain(
      page.decisions[0]?.sourceDocumentId,
    );
  });

  it("stores a listing-only row for a permanently missing detail", async () => {
    const { readText } = queuedRequest([
      listingResponse([listingItem()]),
      new Response(null, { status: 404 }),
    ]);
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async () => {},
    });

    const result = await adapter.fetchPage(null, {});
    expect(result.isOk()).toBe(true);
    const decision = result.unwrap().decisions[0];
    expect(decision?.sourceDocumentId).toBe(SOURCE_ID);
    expect(decision?.isListingOnly).toBe(true);
    expect(decision?.fulltext).toBeUndefined();
    expect(decision?.metadata["detailStatus"] === "detail-http-404").toBe(true);
  });

  it("throws on transient or unparseable listings and accepts an explicit zero", async () => {
    const transient = createAtCourtsAdapter({
      readText: readFromResponse(() => new Response(null, { status: 503 })),
      sleep: async () => {},
    });
    expect((await transient.fetchPage(null, {})).isErr()).toBe(true);

    const malformed = createAtCourtsAdapter({
      readText: readFromResponse(() => Response.json({ status: "ok" })),
      sleep: async () => {},
    });
    expect((await malformed.fetchPage(null, {})).isErr()).toBe(true);

    const empty = createAtCourtsAdapter({
      readText: readFromResponse(() => listingResponse([], 0)),
      sleep: async () => {},
      now: () => new Date("2026-03-01T00:00:00Z"),
    });
    const emptyResult = await empty.fetchPage(null, {});
    expect(emptyResult.isOk()).toBe(true);
    expect(emptyResult.unwrap().decisions).toEqual([]);
    expect(emptyResult.unwrap().nextCursor).not.toBeNull();
  });

  it("subtracts the publisher's foreign-court subset from its total", async () => {
    const { readText, urls } = queuedRequest([
      listingResponse([listingItem()], 172_213),
      listingResponse([listingItem(SOURCE_ID, "AUSL EKMR")], 2200),
    ]);
    const delays: number[] = [];
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async (delay) => {
        delays.push(delay);
      },
    });

    const count = await adapter.getTotalCount(new AbortController().signal);
    expect(count).toEqual({
      type: "count",
      total: 170_013,
      basis: "publisher-stated",
    });
    expect(delays).toEqual([2000]);
    expect(new URL(urls[1] ?? "").searchParams.get("Gericht")).toBe("AUSL");
  });

  it("rejects cursors outside the monthly snapshot state machine", async () => {
    const adapter = createAtCourtsAdapter({
      readText: readFromResponse(() => {
        throw new Error("should not fetch");
      }),
      sleep: async () => {},
    });
    expect((await adapter.fetchPage("abc", {})).isErr()).toBe(true);
    expect((await adapter.fetchPage("0", {})).isErr()).toBe(true);
  });

  it("lists reconciliation pages with the crawl's exact identity rule", async () => {
    const unkeyable = listingItem(null);
    const foreign = listingItem(SECOND_SOURCE_ID, "AUSL EKMR");
    const { readText, urls } = queuedRequest([
      listingResponse([listingItem(), unkeyable, foreign], 3),
    ]);
    const delays: number[] = [];
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-01T00:00:00Z"),
      readText,
      sleep: async (delay) => {
        delays.push(delay);
      },
    });
    const reconciliation = requireReconciliation(adapter);

    const listed = await reconciliation.listSlicePage({
      slice: "2026-01",
      page: 0,
    });

    expect(listed.totalPages).toBe(1);
    expect(listed.items).toHaveLength(2);
    expect(listed.items[0]?.identity).toEqual({
      type: "document",
      sourceDocumentId: SOURCE_ID,
    });
    expect(listed.items[1]?.identity).toEqual({
      type: "document",
      sourceDocumentId: expect.stringMatching(/^ris-quarantine:[a-f0-9]+$/u),
    });
    expect(delays).toEqual([2000]);
    expect(new URL(urls[0] ?? "").searchParams.get("Seitennummer")).toBe("1");
    expect(
      new URL(urls[0] ?? "").searchParams.get("EntscheidungsdatumVon"),
    ).toBe("2026-01-01");
  });

  it("builds reconciliation detail but never stores a hollow listing", async () => {
    const xml = await fixtureXml();
    const { readText } = queuedRequest([
      new Response(xml),
      new Response(null, { status: 404 }),
    ]);
    const adapter = createAtCourtsAdapter({
      readText,
      sleep: async () => {},
    });
    const reconciliation = requireReconciliation(adapter);

    const built = await reconciliation.buildDecision(listingItem());
    expect(built.type).toBe("built");
    if (built.type === "built") {
      expect(built.decision.sourceDocumentId).toBe(SOURCE_ID);
      expect(built.decision.isListingOnly).not.toBe(true);
    }
    expect(
      await reconciliation.buildDecision(listingItem(SECOND_SOURCE_ID)),
    ).toEqual({ type: "detail-unavailable" });
    expect(await reconciliation.buildDecision(listingItem(null))).toEqual({
      type: "detail-unavailable",
    });
    expect(await reconciliation.buildDecision({ status: "stale" })).toEqual({
      type: "unkeyable",
    });
  });

  it("walks reconciliation months within the immutable tip", () => {
    const adapter = createAtCourtsAdapter({
      now: () => new Date("2026-02-15T12:00:00Z"),
    });
    const reconciliation = requireReconciliation(adapter);

    expect(reconciliation.sliceOf(new Date("2026-02-15T12:00:00Z"))).toBe(
      "2026-01",
    );
    expect(reconciliation.nextSlice("2025-12")).toBe("2026-01");
    expect(reconciliation.nextSlice("2026-01")).toBeNull();
    expect(reconciliation.previousSlice("2026-01")).toBe("2025-12");
    expect(reconciliation.previousSlice(reconciliation.firstSlice)).toBeNull();
  });

  it("follows the document address the listing states, at either host", async () => {
    const xml = await fixtureXml();
    for (const origin of [
      "https://ogd.ris.bka.gv.at",
      "https://www.ris.bka.gv.at",
    ]) {
      const listed = `${origin}/Dokumente/Justiz/${SOURCE_ID}/${SOURCE_ID}.xml`;
      const item = listingItem();
      const urls = contentUrlsOf(item);
      const xmlEntry = urls.find((entry) => entry["DataType"] === "Xml");
      if (xmlEntry === undefined) {
        throw new TypeError("the listing fixture states no XML address");
      }
      xmlEntry["Url"] = listed;
      const { readText, urls: requested } = queuedRequest([
        listingResponse([item]),
        new Response(xml),
      ]);
      const adapter = createAtCourtsAdapter({
        readText,
        sleep: async () => {},
      });

      const decision = (await adapter.fetchPage(null, {})).unwrap()
        .decisions[0];

      expect(decision?.isListingOnly).not.toBe(true);
      expect(documentRequests(requested)).toEqual([listed]);
    }
  });

  it("reads a decision whose document embeds images", async () => {
    const xml = await fixtureXml();
    const item = listingItem();
    const documentList = nestedValue(item, ["Data", "Dokumentliste"]);
    const reference = documentList["ContentReference"];
    // The publisher lists such a decision as several references rather than
    // one, which is the shape that made every one of them listing-only.
    documentList["ContentReference"] = [
      reference,
      {
        ContentType: "EmbeddedAttachment",
        Name: "Anlage 1",
        Urls: {
          ContentUrl: {
            DataType: "Png",
            Url: `https://ogd.ris.bka.gv.at/Dokumente/Justiz/${SOURCE_ID}/${SOURCE_ID}.1.png`,
          },
        },
      },
    ];
    const { readText } = queuedRequest([
      listingResponse([item]),
      new Response(xml),
    ]);
    const adapter = createAtCourtsAdapter({ readText, sleep: async () => {} });
    const warnSpy = spyOn(getIngestionDiagnosticsSink(), "warn");
    try {
      const decision = (await adapter.fetchPage(null, {})).unwrap()
        .decisions[0];

      expect(decision?.isListingOnly).not.toBe(true);
      expect(decision?.metadata["documentParts"]).toHaveLength(2);
      expect(decision?.metadata["contentFormats"]).toContain("Xml");
      expect(decision?.metadata["embeddedFiles"]).toMatchObject({
        type: "absent",
        markers: 0,
        files: [{ listed: true, placed: false }],
      });
      const EVENT = "case_law.ingestion.ris_embedded_files_not_held";
      expect(warnSpy.mock.calls.filter(([name]) => name === EVENT)).toEqual([
        [
          EVENT,
          {
            adapterKey: "at-courts",
            caseNumber: CASE_NUMBER,
            markers: 0,
            files: 1,
          },
        ],
      ]);

      // The file has no mark in the text, so the text is the one the same
      // document gives when the listing names no file.
      const withoutFile = assembleAtRisDecision(
        AT_COURTS_SOURCE,
        listingItem(),
        { documentXml: xml },
      );
      expect(withoutFile.metadata["embeddedFiles"]).toBeUndefined();
      expect(withoutFile.fulltext).toBeTruthy();
      expect(decision?.fulltext).toBe(withoutFile.fulltext);
      expect(decision?.documentAst).toEqual(withoutFile.documentAst);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stores the headnotes the publisher indexes under the decision", async () => {
    const xml = await fixtureXml();
    const { readText, urls } = queuedRequest(
      [listingResponse([listingItem()]), new Response(xml)],
      () => listingResponse([headnoteItem()]),
    );
    const adapter = createAtCourtsAdapter({ readText, sleep: async () => {} });

    const decision = (await adapter.fetchPage(null, {})).unwrap().decisions[0];

    const headnoteQuery = urls.find((url) => isHeadnoteQuery(url));
    expect(
      new URL(headnoteQuery ?? "").searchParams.get("Geschaeftszahl"),
    ).toBe(CASE_NUMBER);
    expect(
      Bun.deepEquals(decision?.metadata["headnotes"], [
        {
          sourceDocumentId: HEADNOTE_ID,
          caseNumbers: [CASE_NUMBER],
          ecli: "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.001",
          documentUrl: `https://ogd.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=${HEADNOTE_ID}`,
        },
      ]),
    ).toBe(true);
    expect(
      decodeSourceRawEnvelope(decision?.sourceRaw ?? "")?.["headnote-listing"],
    ).toContain(HEADNOTE_ID);
  });

  it("rebuilds every recorded page row that the host move left listing-only", async () => {
    const xml = await fixtureXml();
    const recording: unknown = await readGzipJson(
      new URL("__fixtures__/at-courts-page.json.gz", import.meta.url),
    );
    const page = isRecord(recording) ? recording["page"] : undefined;
    const decisions = isRecord(page) ? page["decisions"] : undefined;
    if (!Array.isArray(decisions)) {
      throw new TypeError("the recorded page holds no decisions");
    }

    const listingItems = decisions.map((decision) => {
      const raw: unknown = JSON.parse(
        isRecord(decision) && typeof decision["sourceRaw"] === "string"
          ? decision["sourceRaw"]
          : "null",
      );
      const listed = isRecord(raw) ? raw["listing"] : undefined;
      if (!isRecord(listed)) {
        throw new Error("a recorded row holds no listing payload");
      }
      return listed;
    });
    const recordedListingOnly = decisions.filter(
      (decision) => isRecord(decision) && decision["isListingOnly"] === true,
    ).length;

    const rebuilt = listingItems.map((item) => {
      const judikatur = nestedValue(item, ["Data", "Metadaten", "Judikatur"]);
      const technical = nestedValue(item, ["Data", "Metadaten", "Technisch"]);
      const rawDate =
        typeof judikatur["Entscheidungsdatum"] === "string"
          ? judikatur["Entscheidungsdatum"]
          : "2026-01-15";
      const [year, month, day] = rawDate.split("-");
      const gz = isRecord(judikatur["Geschaeftszahl"])
        ? judikatur["Geschaeftszahl"]["item"]
        : undefined;
      let docket = CASE_NUMBER;
      if (typeof gz === "string") {
        docket = gz;
      } else if (Array.isArray(gz) && typeof gz[0] === "string") {
        docket = gz[0];
      }
      const court =
        typeof technical["Organ"] === "string" ? technical["Organ"] : "OGH";
      const ecli =
        typeof judikatur["EuropeanCaseLawIdentifier"] === "string"
          ? judikatur["EuropeanCaseLawIdentifier"]
          : null;
      return assembleAtRisDecision(AT_COURTS_SOURCE, item, {
        documentXml: stampRisXmlHeader(xml, {
          court,
          date: `${day ?? "15"}.${month ?? "01"}.${year ?? "2026"}`,
          docket,
          ecli,
        }),
      });
    });

    // The recording is of the defect: the publisher moved its documents to
    // another of its hosts, the crawl kept rebuilding the old address, and
    // every row it wrote that day carried a listing and no decision.
    expect(recordedListingOnly).toBe(decisions.length);
    expect(
      rebuilt.filter((decision) => decision.isListingOnly === true),
    ).toEqual([]);
  });
});

describe("RIS metadata URL provenance", () => {
  for (const candidate of [
    " https://example.org/document?a=1&amp;b=2#part ",
    "https://example.org/%26amp%3B?a=1&b=2",
    "//example.org/document",
    "/document",
    "ftp://example.org/document",
    "data:text/plain,document",
    "mailto:publisher@example.org",
  ]) {
    it(`keeps or omits every declared address for ${candidate}`, async () => {
      const item = listingItem();
      nestedValue(item, ["Data", "Metadaten", "Judikatur"])[
        "EntscheidungstextUrl"
      ] = candidate;
      for (const format of contentUrlsOf(item)) {
        format["Url"] = candidate;
      }
      const headnote = headnoteItem();
      nestedValue(headnote, ["Data", "Metadaten", "Allgemein"])["DokumentUrl"] =
        candidate;
      const decision = assembleAtRisDecision(AT_COURTS_SOURCE, item, {
        documentXml: await fixtureXml(),
        headnoteListing: await listingResponse([headnote]).text(),
      });
      const parts = decision.metadata["documentParts"];
      const part = Array.isArray(parts) ? parts.at(0) : undefined;
      const formats = isRecord(part) ? part["formats"] : undefined;
      const format = Array.isArray(formats) ? formats.at(0) : undefined;
      const headnotes = decision.metadata["headnotes"];
      const summary = Array.isArray(headnotes) ? headnotes.at(0) : undefined;
      if (candidate.trim().startsWith("https://")) {
        expect(decision.metadata).toHaveProperty(
          "decisionTextDocument",
          candidate.trim(),
        );
        expect(isRecord(format) ? format["url"] : undefined).toBe(
          candidate.trim(),
        );
        expect(isRecord(summary) ? summary["documentUrl"] : undefined).toBe(
          candidate.trim(),
        );
        expect(decision.metadata["metadataUrlDiagnostics"]).toBeUndefined();
      } else {
        expect(Object.hasOwn(decision.metadata, "decisionTextDocument")).toBe(
          false,
        );
        expect(isRecord(format) && Object.hasOwn(format, "url")).toBe(false);
        expect(isRecord(summary) && Object.hasOwn(summary, "documentUrl")).toBe(
          false,
        );
        expect(decision.metadata).toHaveProperty("metadataUrlDiagnostics", {
          entries: [
            {
              address: "decisionTextDocument",
              reason: candidate.startsWith("/")
                ? "invalid-url"
                : "unsafe-protocol",
            },
            {
              address: "documentParts[0].formats[0].url",
              reason: candidate.startsWith("/")
                ? "invalid-url"
                : "unsafe-protocol",
            },
            {
              address: "documentParts[0].formats[1].url",
              reason: candidate.startsWith("/")
                ? "invalid-url"
                : "unsafe-protocol",
            },
            {
              address: "headnotes[0].documentUrl",
              reason: candidate.startsWith("/")
                ? "invalid-url"
                : "unsafe-protocol",
            },
          ],
          overflowCount: 0,
        });
      }
    });
  }
});

it("RIS related decisions remain display text even when they resemble a URL", async () => {
  const listing: unknown = await Bun.file(
    new URL("__fixtures__/at-ris-listing-umse.json", import.meta.url),
  ).json();
  const item = nestedValue(listing, [
    "OgdSearchResult",
    "OgdDocumentResults",
    "OgdDocumentReference",
  ]);
  nestedValue(item, ["Data", "Metadaten", "Judikatur", "Umse", "Bezug"])[
    "item"
  ] = "https://example.org/item?a=1&amp;b=2";
  const decision = assembleAtRisDecision(AT_UMSE_SOURCE, item, {
    documentXml: await Bun.file(
      new URL("../parsers/__fixtures__/at-ris-umse-text.xml", import.meta.url),
    ).text(),
  });
  const projected = toPlainTextIngestionResult(
    decision,
    AT_RIS_HEADNOTE_METADATA_URL_SCHEMA,
  ).unwrap();
  for (const metadata of [decision.metadata, projected.metadata]) {
    expect(metadata).toHaveProperty("relatedDecisions", [
      "https://example.org/item?a=1&b=2",
    ]);
    expect(metadata["metadataUrlDiagnostics"]).toBeUndefined();
  }
});

describe("Austrian RIS typed publisher read outcomes", () => {
  it("stores a typed document refusal when the detail endpoint refuses", async () => {
    const { readText } = queuedRequest([
      listingResponse([listingItem()]),
      new Response("", { status: 403 }),
    ]);
    const adapter = createAtCourtsAdapter({ readText, sleep: async () => {} });

    const page = (await adapter.fetchPage(null, {})).unwrap();
    const decision = page.decisions[0];
    expect(decision?.isListingOnly).toBe(true);
    const detailStatus: unknown = decision?.metadata["detailStatus"];
    const readOutcome: unknown = decision?.metadata[READ_OUTCOME_METADATA_KEY];
    expect(detailStatus).toBe("detail-http-403");
    expect(readOutcome).toEqual({
      type: "refused",
      status: 403,
      scope: "document",
      cause: { kind: "http-status", retryAfter: null },
    });
  });

  it("fails the page when the detail endpoint returns an empty 200 or 204", async () => {
    for (const response of [
      new Response("", { status: 200 }),
      new Response(null, { status: 204 }),
    ]) {
      const { readText } = queuedRequest([
        listingResponse([listingItem()]),
        response,
      ]);
      const adapter = createAtCourtsAdapter({
        readText,
        sleep: async () => {},
      });
      expect((await adapter.fetchPage(null, {})).isErr()).toBe(true);
    }
  });

  it("keeps the decision with a typed part outcome when headnotes are refused or unavailable", async () => {
    const xml = await fixtureXml();
    const refused = queuedRequest(
      [listingResponse([listingItem()]), new Response(xml)],
      () => new Response("", { status: 403 }),
    );
    const refusedAdapter = createAtCourtsAdapter({
      readText: refused.readText,
      sleep: async () => {},
    });
    const refusedDecision = (await refusedAdapter.fetchPage(null, {})).unwrap()
      .decisions[0];
    expect(refusedDecision?.isListingOnly).not.toBe(true);
    expect(refusedDecision?.metadata["headnotes"]).toEqual([]);
    const headnotesReadOutcome: unknown =
      refusedDecision?.metadata["headnotesReadOutcome"];
    expect(headnotesReadOutcome).toEqual({
      type: "refused",
      status: 403,
      scope: "part",
      cause: { kind: "http-status", retryAfter: null },
    });

    const faulted = queuedRequest(
      [listingResponse([listingItem()]), new Response(xml)],
      () => new Response("", { status: 500 }),
    );
    const faultedAdapter = createAtCourtsAdapter({
      readText: faulted.readText,
      sleep: async () => {},
    });
    const faultedResult = await faultedAdapter.fetchPage(null, {});
    expect(faultedResult.isErr()).toBe(true);
  });
});

describe("Austrian RIS detail identity verification", () => {
  const xmlFor = ({
    courtTag = "gericht",
    court = "OGH",
    date = "15.01.2026",
    docket = CASE_NUMBER,
    ecli = "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.000",
  }: {
    courtTag?: "gericht" | "organ" | null;
    court?: string | null;
    date?: string | null;
    docket?: string | null;
    ecli?: string | null;
  } = {}): string => {
    const parts = [
      `<?xml version="1.0" encoding="UTF-8"?><risdok><nutzdaten><abschnitt>`,
      courtTag !== null && court !== null
        ? `<absatz ct="${courtTag}">${court}</absatz>`
        : "",
      date !== null ? `<absatz ct="entscheidungsdatum">${date}</absatz>` : "",
      docket !== null ? `<absatz ct="gz">${docket}</absatz>` : "",
      ecli !== null ? `<absatz ct="ecli">${ecli}</absatz>` : "",
      `<absatz ct="text">Der Oberste Gerichtshof hat in der Rechtssache entschieden.</absatz>`,
      `</abschnitt></nutzdaten></risdok>`,
    ];
    return parts.join("");
  };

  it("refuses a received XML belonging to another decision in assembleAtRisDecision, keeps the raw payload, and leaks no wrong-decision facts", async () => {
    const otherDecisionXml = await rawFixtureXml();
    const decision = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: otherDecisionXml,
    });

    expect(decision.isListingOnly).toBe(true);
    const detailStatus: unknown = decision.metadata["detailStatus"];
    expect(detailStatus).toBe("detail-identity-mismatch");
    expect(decision.fulltext).toBeUndefined();
    const envelope = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    expect(envelope?.["document-xml"]).toBe(otherDecisionXml);

    // No value existing only in the wrong XML (1925 Apotheke decision) may
    // appear anywhere in the result outside the raw envelope.
    const withoutRaw = JSON.stringify({ ...decision, sourceRaw: undefined });
    for (const wrongSentinel of [
      "3Ob270/25",
      "16.04.1925",
      "ECLI:AT:OGH0002:1925:0030OB00270.25.0416.000",
      "Apothekerkonzession",
      "SZ 7/139",
    ]) {
      expect(withoutRaw).not.toContain(wrongSentinel);
    }
  });

  it("refuses a decision by name when textFidelity finds a word difference", () => {
    const mismatchedXml = xmlFor({}).replace(
      "</absatz></abschnitt>",
      "</absatz><abstand>verloren</abstand></abschnitt>",
    );
    const decision = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: mismatchedXml,
    });
    expect(decision.isListingOnly).toBe(true);
    const detailStatus: unknown = decision.metadata["detailStatus"];
    expect(detailStatus).toBe("text-fidelity-mismatch");
    expect(decision.fulltext).toBeUndefined();
  });

  it("refuses conflicts on day, docket, ECLI (even when court, day, and docket agree), and court without a confirming pair", () => {
    const cases = [
      {
        label: "court-without-pair",
        xml: xmlFor({ court: "OLG Wien", date: null, ecli: null }),
      },
      { label: "day", xml: xmlFor({ date: "16.01.2026" }) },
      { label: "docket", xml: xmlFor({ docket: "9 Ob 99/26z", ecli: null }) },
      {
        label: "ecli-only-conflict",
        xml: xmlFor({
          ecli: "ECLI:AT:OGH0002:2026:0010OB00001.26A.0115.001",
        }),
      },
    ];
    for (const { label, xml } of cases) {
      const decision = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
        documentXml: xml,
      });
      expect(decision.isListingOnly, label).toBe(true);
      const detailStatus: unknown = decision.metadata["detailStatus"];
      expect(detailStatus, label).toBe("detail-identity-mismatch");
      expect(decision.fulltext, label).toBeUndefined();
    }
  });

  it("keeps listing-only with detail-identity-missing when neither strong fact (docket or ECLI) agrees", () => {
    const decision = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: xmlFor({ docket: null, ecli: null }),
    });
    expect(decision.isListingOnly).toBe(true);
    const detailStatus: unknown = decision.metadata["detailStatus"];
    expect(detailStatus).toBe("detail-identity-missing");
    expect(decision.fulltext).toBeUndefined();
  });

  it("refuses both decisions when two valid RIS documents are swapped on live fetch while each right pair succeeds", async () => {
    const itemA = listingItem();
    const xmlA = await fixtureXml();

    const itemB = listingItem(
      "JJT_19250416_OGH0002_0030OB00270_2500000_000",
      "OGH",
    );
    nestedValue(itemB, ["Data", "Metadaten", "Judikatur"])["Geschaeftszahl"] = {
      item: "3Ob270/25",
    };
    nestedValue(itemB, ["Data", "Metadaten", "Judikatur"])[
      "Entscheidungsdatum"
    ] = "1925-04-16";
    nestedValue(itemB, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ] = "ECLI:AT:OGH0002:1925:0030OB00270.25.0416.000";
    const xmlB = await rawFixtureXml();

    // Correctly paired live fetch: both decisions receive text.
    const matched = queuedRequest(
      [listingResponse([itemA, itemB]), new Response(xmlA), new Response(xmlB)],
      () =>
        new Response(
          JSON.stringify({
            OgdSearchResult: { OgdDocumentResults: { Hits: { "#text": "0" } } },
          }),
        ),
    );
    const matchedAdapter = createAtCourtsAdapter({
      readText: matched.readText,
      sleep: async () => {},
    });
    const matchedPage = (await matchedAdapter.fetchPage(null, {})).unwrap();
    expect(matchedPage.decisions).toHaveLength(2);
    for (const decision of matchedPage.decisions) {
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
    }

    // Swapped live fetch (A gets B's XML, B gets A's XML): neither receives text.
    const swapped = queuedRequest(
      [listingResponse([itemA, itemB]), new Response(xmlB), new Response(xmlA)],
      () =>
        new Response(
          JSON.stringify({
            OgdSearchResult: { OgdDocumentResults: { Hits: { "#text": "0" } } },
          }),
        ),
    );
    const swappedAdapter = createAtCourtsAdapter({
      readText: swapped.readText,
      sleep: async () => {},
    });
    const swappedPage = (await swappedAdapter.fetchPage(null, {})).unwrap();
    expect(swappedPage.decisions).toHaveLength(2);
    for (const decision of swappedPage.decisions) {
      expect(decision.isListingOnly).toBe(true);
      const detailStatus: unknown = decision.metadata["detailStatus"];
      expect(detailStatus).toBe("detail-identity-mismatch");
      expect(decision.fulltext).toBeUndefined();
    }
  });

  it("accepts court spelling differences when docket+day or ECLI agree, and handles multi-docket headnote XMLs", async () => {
    // Missing XML ECLI is common on older RIS XMLs; docket agrees.
    const noEcli = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: xmlFor({ ecli: null, docket: "1Ob1/26a" }),
    });
    expect(noEcli.isListingOnly).not.toBe(true);

    // Joined proceedings where listing truncated closing parenthesis.
    const joined = listingItem();
    nestedValue(joined, ["Data", "Metadaten", "Judikatur"])["Geschaeftszahl"] =
      { item: "7Ob535/88 (7Ob536/88" };
    const joinedDecision = assembleAtRisDecision(AT_COURTS_SOURCE, joined, {
      documentXml: xmlFor({
        docket: "7Ob535/88 (7Ob536/88)",
        ecli: null,
      }),
    });
    expect(joinedDecision.isListingOnly).not.toBe(true);

    // Different court spelling (LG für ZRS Graz vs LG ZRS GRAZ, or Bundesverwaltungsgericht vs BVwG)
    // is accepted with a warning only when ECLI agrees; without ECLI a different court refuses
    // even if docket and day agree (e.g. OLG Wien vs OLG Linz).
    const lgGraz = listingItem(SOURCE_ID, "LG für ZRS Graz");
    const lgWithEcli = assembleAtRisDecision(AT_COURTS_SOURCE, lgGraz, {
      documentXml: xmlFor({ court: "LG ZRS GRAZ" }),
    });
    expect(lgWithEcli.isListingOnly).not.toBe(true);

    const olgWien = listingItem(SOURCE_ID, "OLG Wien");
    delete nestedValue(olgWien, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ];
    const olgLinzWithoutEcli = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      olgWien,
      {
        documentXml: xmlFor({ court: "OLG Linz", ecli: null }),
      },
    );
    expect(olgLinzWithoutEcli.isListingOnly).toBe(true);
    const olgStatus: unknown = olgLinzWithoutEcli.metadata["detailStatus"];
    expect(olgStatus).toBe("detail-identity-mismatch");
    expect(olgLinzWithoutEcli.fulltext).toBeUndefined();

    const bvwgLike = listingItem(SOURCE_ID, "Bundesverwaltungsgericht");
    const bvwgDecision = assembleAtRisDecision(AT_COURTS_SOURCE, bvwgLike, {
      documentXml: xmlFor({ court: "BVwG", date: null }),
    });
    expect(bvwgDecision.isListingOnly).not.toBe(true);

    // Multi-docket Justiz headnote XML matches when listing carries one of its dockets and date.
    const headnoteXml = await Bun.file(
      new URL(
        "../parsers/__fixtures__/at-ris-justiz-headnote.xml",
        import.meta.url,
      ),
    ).text();
    const headnoteListing = listingItem(
      "JJR_19921104_OGH0002_0050ND00512_9200000_001",
      "OGH",
    );
    nestedValue(headnoteListing, ["Data", "Metadaten", "Judikatur"])[
      "Geschaeftszahl"
    ] = { item: "10Nc22/26f" };
    nestedValue(headnoteListing, ["Data", "Metadaten", "Judikatur"])[
      "Entscheidungsdatum"
    ] = "2026-08-03";
    nestedValue(headnoteListing, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ] = "ECLI:AT:OGH0002:1992:RS0047032";
    const headnoteDecision = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      headnoteListing,
      { documentXml: headnoteXml },
    );
    expect(headnoteDecision.isListingOnly).not.toBe(true);
  });

  it("refuses non-docket shared words, boundary-less joins, partial docket lists, and headnote XMLs served for decision-text rows", async () => {
    // 1. Two different dockets sharing only "(vereint)" or "(verb.)" (no ECLI) must not match.
    const vereintListing = listingItem();
    nestedValue(vereintListing, ["Data", "Metadaten", "Judikatur"])[
      "Geschaeftszahl"
    ] = { item: "1 Ob 1/26a (vereint)" };
    delete nestedValue(vereintListing, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ];
    const vereintDecision = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      vereintListing,
      { documentXml: xmlFor({ docket: "9 Ob 99/25z (vereint)", ecli: null }) },
    );
    expect(vereintDecision.isListingOnly).toBe(true);
    expect(vereintDecision.fulltext).toBeUndefined();

    // 2. Listing values ["12", "34"] must not concatenate into "1234".
    const splitListing = listingItem();
    nestedValue(splitListing, ["Data", "Metadaten", "Judikatur"])[
      "Geschaeftszahl"
    ] = { item: ["12", "34"] };
    delete nestedValue(splitListing, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ];
    const splitDecision = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      splitListing,
      { documentXml: xmlFor({ docket: "1234", ecli: null }) },
    );
    expect(splitDecision.isListingOnly).toBe(true);
    expect(splitDecision.fulltext).toBeUndefined();

    // 3. Partial multi-docket overlap ("1 Ob 1/26a; 2 Ob 2/26b" vs "2 Ob 2/26b; 3 Ob 3/26c")
    // without day+court/ECLI corroboration must refuse.
    const partialListing = listingItem();
    nestedValue(partialListing, ["Data", "Metadaten", "Judikatur"])[
      "Geschaeftszahl"
    ] = { item: "1 Ob 1/26a; 2 Ob 2/26b" };
    delete nestedValue(partialListing, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ];
    const partialDecision = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      partialListing,
      {
        documentXml: xmlFor({
          docket: "2 Ob 2/26b; 3 Ob 3/26c",
          date: null,
          ecli: null,
        }),
      },
    );
    expect(partialDecision.isListingOnly).toBe(true);
    expect(partialDecision.fulltext).toBeUndefined();

    // 4. Real VfGH headnote XML served for the VfGH decision-text listing row
    // (same court, day, docket, AND ECLI) must be refused on document kind.
    const vfghListingPayload: unknown = JSON.parse(
      await Bun.file(
        new URL("__fixtures__/at-ris-listing-vfgh.json", import.meta.url),
      ).text(),
    );
    const vfghRows = nestedValue(vfghListingPayload, [
      "OgdSearchResult",
      "OgdDocumentResults",
    ])["OgdDocumentReference"];
    const vfghRow = Array.isArray(vfghRows)
      ? vfghRows.find(
          (row) =>
            isRecord(row) &&
            nestedValue(row, ["Data", "Metadaten", "Technisch"])["ID"] ===
              "JFT_20250605_24E04438_00",
        )
      : undefined;
    if (!isRecord(vfghRow)) {
      panic("Expected VfGH listing row JFT_20250605_24E04438_00");
    }
    const vfghHeadnoteXml = await Bun.file(
      new URL(
        "../parsers/__fixtures__/at-ris-vfgh-headnote.xml",
        import.meta.url,
      ),
    ).text();
    const vfghHeadnoteAsText = assembleAtRisDecision(AT_VFGH_SOURCE, vfghRow, {
      documentXml: vfghHeadnoteXml,
    });
    expect(vfghHeadnoteAsText.isListingOnly).toBe(true);
    const vfghStatus: unknown = vfghHeadnoteAsText.metadata["detailStatus"];
    expect(vfghStatus).toBe("detail-identity-mismatch");
    expect(vfghHeadnoteAsText.fulltext).toBeUndefined();

    // 4b. VfGH headnote XML with a heading (`ct="kopf"`) beside `ct="rechtssatz"`
    // still classifies as headnote and refuses for a decision-text row.
    const vfghHeadnoteWithKopf = vfghHeadnoteXml.replace(
      'ct="rechtssatz"',
      () => 'ct="kopf">Rubrik</absatz><absatz typ="erltext" ct="rechtssatz"',
    );
    const vfghKopfResult = assembleAtRisDecision(AT_VFGH_SOURCE, vfghRow, {
      documentXml: vfghHeadnoteWithKopf,
    });
    expect(vfghKopfResult.isListingOnly).toBe(true);
    const vfghKopfStatus: unknown = vfghKopfResult.metadata["detailStatus"];
    expect(vfghKopfStatus).toBe("detail-identity-mismatch");
    expect(vfghKopfResult.fulltext).toBeUndefined();

    // 5. Real Justiz headnote XML served for a decision-text row must be refused on kind.
    const justizHeadnoteXml = await Bun.file(
      new URL(
        "../parsers/__fixtures__/at-ris-justiz-headnote.xml",
        import.meta.url,
      ),
    ).text();
    const justizTextListing = listingItem(
      "JJT_20260803_OGH0002_0100NC00022_26F0000_000",
      "OGH",
    );
    nestedValue(justizTextListing, ["Data", "Metadaten", "Judikatur"])[
      "Geschaeftszahl"
    ] = { item: "10Nc22/26f" };
    nestedValue(justizTextListing, ["Data", "Metadaten", "Judikatur"])[
      "Entscheidungsdatum"
    ] = "2026-08-03";
    delete nestedValue(justizTextListing, ["Data", "Metadaten", "Judikatur"])[
      "EuropeanCaseLawIdentifier"
    ];
    const justizHeadnoteAsText = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      justizTextListing,
      { documentXml: justizHeadnoteXml },
    );
    expect(justizHeadnoteAsText.isListingOnly).toBe(true);
    expect(justizHeadnoteAsText.fulltext).toBeUndefined();

    // 6. Docket spelling variant ("1 Ob 1/26a ua") is accepted when ECLI, day, court, and kind all agree.
    const docketVariant = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      listingItem(),
      { documentXml: xmlFor({ docket: "1 Ob 1/26a ua" }) },
    );
    expect(docketVariant.isListingOnly).not.toBe(true);
    expect(docketVariant.fulltext).toBeTruthy();

    // 7. Unmeasured RIS source (at-bvwg) reports mismatches with mode "report-only" without refusing.
    const bvwgListing = listingItem(
      "BVWGT_20260115_W123_2123456_1_00",
      "Bundesverwaltungsgericht",
    );
    const warnSpy = spyOn(getIngestionDiagnosticsSink(), "warn");
    try {
      const bvwgReportOnly = assembleAtRisDecision(
        AT_BVWG_SOURCE,
        bvwgListing,
        {
          documentXml: xmlFor({ docket: "9 Ob 99/26z", ecli: null }),
        },
      );
      expect(bvwgReportOnly.isListingOnly).not.toBe(true);
      expect(bvwgReportOnly.fulltext).toBeTruthy();
      expect(warnSpy).toHaveBeenCalledWith(
        "case_law.ingestion.ris_detail_identity_mismatch",
        expect.objectContaining({
          adapterKey: "at-bvwg",
          sourceDocumentId: "BVWGT_20260115_W123_2123456_1_00",
          outcome: "mismatch",
          mode: "report-only",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports margin numbers left without a name, and only those", () => {
    const xml = (opening: string) =>
      xmlFor().replace(
        "</abschnitt>",
        () =>
          `${[
            "1<tab/>Eins.",
            "2<tab/>Zwei.",
            opening,
            "3<tab/>Drei.",
            "4<tab/>Vier.",
          ]
            .map((text) => `<absatz ct="begruendung">${text}</absatz>`)
            .join("")}</abschnitt>`,
      );
    const warnSpy = spyOn(getIngestionDiagnosticsSink(), "warn");
    try {
      const assemble = (documentXml: string) =>
        assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), { documentXml });
      const EVENT = "case_law.ingestion.ris_margin_numbers_unnamed";

      assemble(xml("„Zitat“ im Satz."));
      expect(warnSpy.mock.calls.filter(([name]) => name === EVENT)).toEqual([]);

      const decision = assemble(xml("„Zitat:"));
      expect(warnSpy.mock.calls.filter(([name]) => name === EVENT)).toEqual([
        [
          EVENT,
          {
            adapterKey: "at-courts",
            caseNumber: CASE_NUMBER,
            reason: "open-quotation",
            paragraphs: 2,
          },
        ],
      ]);
      expect(JSON.stringify(decision)).not.toContain("unnamedMarginNumbers");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("reports rows printed with no height: those left out by court, those that stay as a warning", () => {
    const cells = (tag: string, texts: readonly string[]) =>
      `<tr${tag}>${texts
        .map(
          (text) =>
            `<td style="border:solid windowtext 0.5pt"><absatz typ="tabtext" ct="text">${text}</absatz></td>`,
        )
        .join("")}</tr>`;
    const DATA = cells("", ["Land", "Zahl"]) + cells("", ["Kroatien", "460"]);
    const BLANK = cells(' height="0"', ["", ""]);
    const PRINTED = cells(' height="0"', ["Summe", ""]);
    const xml = (rows: string) =>
      xmlFor().replace(
        "</abschnitt>",
        () => `<table>${rows}</table></abschnitt>`,
      );
    const sink = getIngestionDiagnosticsSink();
    const infoSpy = spyOn(sink, "info");
    const warnSpy = spyOn(sink, "warn");
    const REMOVED = "case_law.ingestion.ris_zero_height_rows_removed";
    const KEPT = "case_law.ingestion.ris_zero_height_rows_kept";
    const subject = {
      adapterKey: "at-courts",
      court: "OGH",
      decisionDate: "2026-01-15",
    };
    const reported = (rows: string) => {
      infoSpy.mockClear();
      warnSpy.mockClear();
      const decision = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
        documentXml: xml(rows),
      });
      expect(decision.isListingOnly).not.toBe(true);
      expect(JSON.stringify(decision)).not.toContain("zeroHeightRows");
      return {
        info: infoSpy.mock.calls.filter(([name]) => name === REMOVED),
        warn: warnSpy.mock.calls.filter(([name]) => name === KEPT),
      };
    };
    try {
      expect(reported(DATA)).toEqual({ info: [], warn: [] });
      expect(reported(DATA + BLANK)).toEqual({
        info: [[REMOVED, { ...subject, rows: 1 }]],
        warn: [],
      });
      expect(reported(DATA + PRINTED)).toEqual({
        info: [],
        warn: [[KEPT, { ...subject, blank: 0, printed: 1 }]],
      });
      expect(reported(DATA + BLANK + PRINTED + BLANK)).toEqual({
        info: [[REMOVED, { ...subject, rows: 1 }]],
        warn: [[KEPT, { ...subject, blank: 1, printed: 1 }]],
      });
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("archives already-fetched headnote listing on refusal and returns all three identity failures", async () => {
    const otherXml = await rawFixtureXml();
    const headnoteJson = JSON.stringify({
      OgdSearchResult: { OgdDocumentResults: { Hits: { "#text": "0" } } },
    });
    const single = queuedRequest(
      [listingResponse([listingItem()]), new Response(otherXml)],
      () => new Response(headnoteJson),
    );
    const singleAdapter = createAtCourtsAdapter({
      readText: single.readText,
      sleep: async () => {},
    });
    const singlePage = (await singleAdapter.fetchPage(null, {})).unwrap();
    const refused = singlePage.decisions[0];
    expect(refused?.isListingOnly).toBe(true);
    const envelope = decodeSourceRawEnvelope(refused?.sourceRaw ?? "");
    expect(envelope?.["document-xml"]).toBe(otherXml);
    expect(envelope?.["headnote-listing"]).toBe(headnoteJson);

    const threeItems = [1, 2, 3].map((n) =>
      listingItem(`JJT_20260115_OGH0002_0010OB0000${n}_26A0000_000`),
    );
    const massMismatch = queuedRequest(
      [
        listingResponse(threeItems),
        new Response(otherXml),
        new Response(otherXml),
        new Response(otherXml),
      ],
      () => new Response(headnoteJson),
    );
    const massAdapter = createAtCourtsAdapter({
      readText: massMismatch.readText,
      sleep: async () => {},
    });
    const result = await massAdapter.fetchPage(null, {});
    const page = result.unwrap();
    expect(page.decisions).toHaveLength(3);
    for (const decision of page.decisions) {
      expect(decision.identityFailure?.reason).toBe("detail-identity-mismatch");
      expect(decision.identityFailure?.slice).toBeTruthy();
    }
  });
});

describe("Austrian RIS stored-raw replay", () => {
  const storedInputOf = (
    decision: IngestionResult,
    overrides: Partial<StoredRawReparseInput> = {},
  ): StoredRawReparseInput => ({
    raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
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
    ...overrides,
  });

  const withBlockedFetch = async <T>(work: () => Promise<T>): Promise<T> => {
    let calls = 0;
    const blocked: typeof fetch = Object.assign(
      async (): Promise<Response> => {
        calls += 1;
        return await Promise.reject(new Error("Replay must not call fetch"));
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const value = await withTestFetch(blocked, work);
    expect(calls).toBe(0);
    return value;
  };

  it("replays a stored RIS decision identically field by field, with headnotes, without headnotes, and listing-only", async () => {
    const xml = await fixtureXml();
    const headnoteJson = await listingResponse([headnoteItem()]).text();
    const { readText } = queuedRequest(
      [listingResponse([listingItem()]), new Response(xml)],
      () => new Response(headnoteJson),
    );
    const adapter = createAtCourtsAdapter({ readText, sleep: async () => {} });
    const reparse =
      adapter.reparseStoredRaw ?? panic("Expected RIS reparseStoredRaw");

    const fetched =
      (await adapter.fetchPage(null, {})).unwrap().decisions[0] ??
      panic("Expected fetched decision");
    expect(fetched.isListingOnly).not.toBe(true);

    // 1. Full envelope (listing + document-xml + headnote-listing).
    const full = await withBlockedFetch(
      async () => await reparse(storedInputOf(fetched)),
    );
    expect(full.type).toBe("parsed");
    if (full.type === "parsed") {
      expect(full.result).toEqual(fetched);
      expect(full.result.rawHash).toBe(fetched.rawHash);
    }

    // 2. Copy without the headnote-listing part.
    const parts = decodeSourceRawEnvelope(fetched.sourceRaw ?? "");
    const withoutHeadnoteRaw = encodeSourceRawEnvelope({
      listing: parts?.["listing"] ?? "",
      "document-xml": parts?.["document-xml"] ?? "",
    });
    const expectedWithoutHeadnote = assembleAtRisDecision(
      AT_COURTS_SOURCE,
      listingItem(),
      { documentXml: xml },
    );
    const withoutHeadnote = await withBlockedFetch(
      async () =>
        await reparse(
          storedInputOf(expectedWithoutHeadnote, {
            raw: new TextEncoder().encode(withoutHeadnoteRaw),
          }),
        ),
    );
    expect(withoutHeadnote.type).toBe("parsed");
    if (withoutHeadnote.type === "parsed") {
      expect(withoutHeadnote.result).toEqual(expectedWithoutHeadnote);
      expect(withoutHeadnote.result.rawHash).toBe(
        expectedWithoutHeadnote.rawHash,
      );
    }

    // 2b. Copy with a refused headnote outcome preserved in metadata.
    const refusedHeadnotes = queuedRequest(
      [listingResponse([listingItem()]), new Response(xml)],
      () => new Response("", { status: 403 }),
    );
    const refusedHeadnotesDecision =
      (
        await createAtCourtsAdapter({
          readText: refusedHeadnotes.readText,
          sleep: async () => {},
        }).fetchPage(null, {})
      ).unwrap().decisions[0] ?? panic("Expected decision with 403 headnotes");
    const replayedRefusedHeadnotes = await withBlockedFetch(
      async () => await reparse(storedInputOf(refusedHeadnotesDecision)),
    );
    expect(replayedRefusedHeadnotes).toEqual({
      type: "parsed",
      result: refusedHeadnotesDecision,
    });

    // 3. Listing-only copies (404 absent, 403 refused, unavailable marker,
    // xml-not-listed, quarantine without publisher id, short detail body).
    const noXmlItem = listingItem();
    nestedValue(noXmlItem, ["Data", "Dokumentliste", "ContentReference"])[
      "Urls"
    ] = {
      ContentUrl: [{ DataType: "Html", Url: documentUrl(SOURCE_ID, "html") }],
    };
    const listingCases: readonly {
      label: string;
      decision: IngestionResult;
    }[] = [
      {
        label: "detail-http-404",
        decision:
          (
            await createAtCourtsAdapter({
              readText: queuedRequest([
                listingResponse([listingItem()]),
                new Response(null, { status: 404 }),
              ]).readText,
              sleep: async () => {},
            }).fetchPage(null, {})
          ).unwrap().decisions[0] ?? panic("Expected 404 listing"),
      },
      {
        label: "detail-http-403",
        decision:
          (
            await createAtCourtsAdapter({
              readText: queuedRequest([
                listingResponse([listingItem()]),
                new Response("", { status: 403 }),
              ]).readText,
              sleep: async () => {},
            }).fetchPage(null, {})
          ).unwrap().decisions[0] ?? panic("Expected 403 listing"),
      },
      {
        label: "detail-unavailable",
        decision: withStoredReadOutcome(
          assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {}),
          {
            type: "unavailable",
            scope: "document",
            cause: { kind: "status", status: 503 },
            consecutiveCycles: 3,
          },
        ),
      },
      {
        label: "xml-not-listed",
        decision:
          (
            await createAtCourtsAdapter({
              readText: queuedRequest([listingResponse([noXmlItem])]).readText,
              sleep: async () => {},
            }).fetchPage(null, {})
          ).unwrap().decisions[0] ?? panic("Expected xml-not-listed"),
      },
      {
        label: "publisher-id-unavailable",
        decision:
          (
            await createAtCourtsAdapter({
              readText: queuedRequest([listingResponse([listingItem(null)])])
                .readText,
              sleep: async () => {},
            }).fetchPage(null, {})
          ).unwrap().decisions[0] ?? panic("Expected quarantine listing"),
      },
      {
        label: "detail-body-too-short",
        decision:
          (
            await createAtCourtsAdapter({
              readText: queuedRequest([
                listingResponse([listingItem()]),
                new Response("<risdok>short</risdok>"),
              ]).readText,
              sleep: async () => {},
            }).fetchPage(null, {})
          ).unwrap().decisions[0] ?? panic("Expected short body listing"),
      },
    ];

    for (const { label, decision } of listingCases) {
      const replayed = await withBlockedFetch(
        async () => await reparse(storedInputOf(decision)),
      );
      expect(replayed.type, label).toBe("parsed");
      if (replayed.type === "parsed") {
        expect(replayed.result, label).toEqual(decision);
        expect(replayed.result.rawHash, label).toBe(decision.rawHash);
      }
    }
  });

  it("rejects broken or foreign envelopes with typed outcomes and never builds an empty decision", async () => {
    const adapter = createAtCourtsAdapter();
    const reparse =
      adapter.reparseStoredRaw ?? panic("Expected RIS reparseStoredRaw");
    const valid = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: await fixtureXml(),
    });
    const base = storedInputOf(valid);

    const foreignVfgh = listingItem("JFT_20260115_G00042_00", "VfGH");
    nestedValue(foreignVfgh, ["Data", "Metadaten", "Technisch"])[
      "Applikation"
    ] = "Vfgh";
    const excludedForeignCourt = listingItem(SECOND_SOURCE_ID, "AUSL EKMR");

    const rejections: readonly {
      label: string;
      input: StoredRawReparseInput;
      rejection: string;
    }[] = [
      {
        label: "wrong content type",
        input: { ...base, contentType: "application/json" },
        rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      },
      {
        label: "missing content type",
        input: { ...base, contentType: null },
        rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      },
      {
        label: "unparseable envelope JSON",
        input: { ...base, raw: new TextEncoder().encode("{broken") },
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      },
      {
        label: "envelope missing listing part",
        input: {
          ...base,
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({ "document-xml": await fixtureXml() }),
          ),
        },
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      },
      {
        label: "non-object listing JSON",
        input: {
          ...base,
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({ listing: "[1,2,3]" }),
          ),
        },
        rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
      },
      {
        label: "foreign Findok listing payload",
        input: {
          ...base,
          sourceDocumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({
              listing: JSON.stringify({
                stammNr: 152_649,
                dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
              }),
            }),
          ),
        },
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      },
      {
        label: "foreign RIS application (Vfgh under at-courts)",
        input: {
          ...base,
          sourceDocumentId: "JFT_20260115_G00042_00",
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({ listing: JSON.stringify(foreignVfgh) }),
          ),
        },
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      },
      {
        label: "mismatched row sourceDocumentId",
        input: { ...base, sourceDocumentId: SECOND_SOURCE_ID },
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      },
      {
        label: "null row sourceDocumentId",
        input: { ...base, sourceDocumentId: null },
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      },
      {
        label: "excluded foreign court organ",
        input: {
          ...base,
          sourceDocumentId: SECOND_SOURCE_ID,
          raw: new TextEncoder().encode(
            encodeSourceRawEnvelope({
              listing: JSON.stringify(excludedForeignCourt),
            }),
          ),
        },
        rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      },
    ];

    for (const { label, input, rejection } of rejections) {
      const outcome = await withBlockedFetch(async () => await reparse(input));
      expect(outcome, label).toMatchObject({
        type: "rejected",
        rejection,
      });
    }
  });

  it("refuses a stored listing without metadata, also under the id its empty content hashes to", async () => {
    const reparse =
      createAtCourtsAdapter().reparseStoredRaw ??
      panic("Expected RIS reparseStoredRaw");
    for (const item of [{}, { Data: {} }, { Data: { Dokumentliste: {} } }]) {
      const row = assembleAtRisDecision(AT_COURTS_SOURCE, item, {});
      expect(row.sourceDocumentId).toStartWith("ris-quarantine:");
      expect(
        await withBlockedFetch(async () => await reparse(storedInputOf(row))),
      ).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      });
    }
  });

  it("tells a stored row whose XML was never listed from one whose XML was not read", async () => {
    const reparse =
      createAtCourtsAdapter().reparseStoredRaw ??
      panic("Expected RIS reparseStoredRaw");
    const withoutXml = listingItem();
    nestedValue(withoutXml, ["Data", "Dokumentliste", "ContentReference"])[
      "Urls"
    ] = {
      ContentUrl: [{ DataType: "Html", Url: documentUrl(SOURCE_ID, "html") }],
    };
    for (const { item, detailStatus } of [
      { item: withoutXml, detailStatus: "xml-not-listed" },
      { item: listingItem(), detailStatus: "detail-not-fetched" },
    ]) {
      const row = assembleAtRisDecision(AT_COURTS_SOURCE, item, {});
      expect(
        await withBlockedFetch(async () => await reparse(storedInputOf(row))),
      ).toMatchObject({
        type: "parsed",
        result: { isListingOnly: true, metadata: { detailStatus } },
      });
    }
  });

  it.each(["\uFFFD", "&#xFFFD;"])(
    "reads a stored document containing %s as before",
    async (character) => {
      const reparse =
        createAtCourtsAdapter().reparseStoredRaw ??
        panic("Expected RIS reparseStoredRaw");
      const xml = (await fixtureXml()).replace("ü", () => character);
      expect(xml).toContain(character);
      const row = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
        documentXml: xml,
      });
      expect(row.isListingOnly).not.toBe(true);
      expect(
        await withBlockedFetch(async () => await reparse(storedInputOf(row))),
      ).toEqual({ type: "parsed", result: row });
    },
  );

  it("reads a stored document with plain-text-decoded character references in sections and headnotes as before", async () => {
    const reparse =
      createAtCourtsAdapter().reparseStoredRaw ??
      panic("Expected RIS reparseStoredRaw");
    const xml = (await fixtureXml()).replace(
      "</nutzdaten>",
      '<absatz typ="erltext" ct="rechtssatz">Satz &amp;#xFFFD; text</absatz></nutzdaten>',
    );
    const headnoteListing = JSON.stringify({
      OgdSearchResult: {
        OgdDocumentResults: {
          Hits: { "@pageNumber": "1", "@pageSize": "100", "#text": "1" },
          OgdDocumentReference: {
            Data: {
              Metadaten: {
                Technisch: {
                  ID: "JJR_20250115_OGH0002_0010OB00001_25X0000_001",
                  Applikation: "Justiz",
                  Organ: "OGH",
                },
                Allgemein: {
                  DokumentUrl:
                    "https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=JJR_20250115_OGH0002_0010OB00001_25X0000_001",
                },
                Judikatur: {
                  Dokumenttyp: "Rechtssatz",
                  Geschaeftszahl: { item: "1 Ob &#xFFFD;/25x" },
                  EntscheidungstextUrl: `https://www.ris.bka.gv.at/Dokument.wxe?Abfrage=Justiz&Dokumentnummer=${SOURCE_ID}`,
                },
              },
            },
          },
        },
      },
    });
    const row = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: xml,
      headnoteListing,
    });
    expect(row.isListingOnly).not.toBe(true);
    expect(row.textFields.legalSentence).toMatchObject({
      type: "present",
      text: "Satz \uFFFD text",
    });
    expect(row.metadata["headnotes"]).toMatchObject([
      { caseNumbers: ["1 Ob \uFFFD/25x"] },
    ]);
    expect(
      await withBlockedFetch(async () => await reparse(storedInputOf(row))),
    ).toEqual({ type: "parsed", result: row });
  });

  it("runs the fetch identity check during replay and refuses a mismatched stored XML", async () => {
    const adapter = createAtCourtsAdapter();
    const reparse =
      adapter.reparseStoredRaw ?? panic("Expected RIS reparseStoredRaw");
    const otherDecisionXml = await rawFixtureXml();
    const mismatched = assembleAtRisDecision(AT_COURTS_SOURCE, listingItem(), {
      documentXml: otherDecisionXml,
    });
    const outcome = await withBlockedFetch(
      async () => await reparse(storedInputOf(mismatched)),
    );
    expect(outcome.type).toBe("parsed");
    if (outcome.type === "parsed") {
      expect(outcome.result).toEqual(mismatched);
      expect(outcome.result.isListingOnly).toBe(true);
      const detailStatus: unknown = outcome.result.metadata["detailStatus"];
      expect(detailStatus).toBe("detail-identity-mismatch");
      expect(outcome.result.fulltext).toBeUndefined();
      const withoutRaw = JSON.stringify({
        ...outcome.result,
        sourceRaw: undefined,
      });
      expect(withoutRaw).not.toContain("Apothekerkonzession");
    }
  });

  it("preserves embedded-file declarations during replay with fetch blocked", async () => {
    const fileUrl = `https://ogd.ris.bka.gv.at/Dokumente/Justiz/${SOURCE_ID}/bild1.png`;
    const xml = (await fixtureXml()).replace(
      "</abschnitt>",
      () =>
        `<absatz ct="text"><binary><src>/Dokumente/Justiz/${SOURCE_ID}/bild1.png</src></binary></absatz></abschnitt>`,
    );
    const item = listingItem();
    const documentList = nestedValue(item, ["Data", "Dokumentliste"]);
    documentList["ContentReference"] = [
      documentList["ContentReference"],
      {
        ContentType: "EmbeddedAttachment",
        Name: "bild1.png",
        Urls: { ContentUrl: { DataType: "Png", Url: fileUrl } },
      },
    ];
    const { readText } = queuedRequest([
      listingResponse([item]),
      new Response(xml),
    ]);
    const adapter = createAtCourtsAdapter({ readText, sleep: async () => {} });
    const reparse =
      adapter.reparseStoredRaw ?? panic("Expected RIS reparseStoredRaw");
    const fetched =
      (await adapter.fetchPage(null, {})).unwrap().decisions[0] ??
      panic("Expected decision with embedded image");

    const replayed = await withBlockedFetch(
      async () => await reparse(storedInputOf(fetched)),
    );
    expect(replayed).toEqual({ type: "parsed", result: fetched });
    if (replayed.type === "parsed") {
      expect(replayed.result.fulltext).toContain(IMAGE_PLACEHOLDER.text);
      const embeddedFiles: unknown = replayed.result.metadata["embeddedFiles"];
      expect(embeddedFiles).toEqual({
        type: "absent",
        reason: "not_collected",
        markers: 1,
        files: [{ url: fileUrl, listed: true, placed: true }],
      });
    }
  });
});
