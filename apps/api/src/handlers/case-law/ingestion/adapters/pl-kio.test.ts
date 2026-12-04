import { panic, Result } from "better-result";
/**
 * pl-kio against pages orzeczenia.uzp.gov.pl actually served.
 *
 * Every listing, record and document fixture is a verbatim capture with a
 * provenance sidecar; the few inline pages below are built in the same markup
 * to isolate one behaviour the captures cannot show together.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { buildPlDecision } from "@stll/case-law-adapters/pl-courts";
import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import {
  decodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  withStoredReadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { ORDERED_DOCUMENT_HOLD_KEY } from "@stll/case-law-ingestion-core/ordered-document-hold";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { sha256Hex as hashContent } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import {
  assemblePlKioDecision as uncheckedAssemblePlKioDecision,
  encodePlKioCursor,
  normalizeProcurementDocket,
  parsePlKioCursor,
  plKioAdapter,
  plKioCaseOf,
  plKioHeaderDate,
  plKioListingIdentity,
  plProcurementRulingKeys,
  readPlKioDetail,
  readPlKioListing,
} from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import { CITATION_STORAGE_WIDTHS } from "@/api/lib/case-law/citation-storage-bounds";
import { UNPERSISTABLE_DECISION_FIELDS } from "@/api/lib/errors/tagged-errors";
import {
  fitsDecisionSearchCandidateRow,
  sanitizeResult,
} from "@/api/lib/legal-search/ingestion-normalization";
import { rejectionOf } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

import {
  PL_KIO_DOCUMENT_REJECTION,
  PL_KIO_HTML_BUDGET,
  PL_KIO_RESPONSE_BYTE_CAP,
} from "./pl-kio-response-budget";
import { resetPublisherGateFixtures } from "./publisher-request-gate";

const assemblePlKioDecision = guardParser(uncheckedAssemblePlKioDecision);
const testFetchState = createTestFetch();

const FIXTURES_DIR = new URL("__fixtures__/", import.meta.url);
const INGESTION_DIR = new URL("../", import.meta.url);
const CAPTURED_KIO_DOCUMENTS = [
  ...new Bun.Glob("**/pl-kio-content-*.html.gz").scanSync({
    cwd: fileURLToPath(INGESTION_DIR),
  }),
].toSorted();

const fixtureText = async (name: string): Promise<string> =>
  await Bun.file(new URL(name, FIXTURES_DIR)).text();

const gzFixtureText = async (
  name: string,
  dir = FIXTURES_DIR,
): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(
      new Uint8Array(await Bun.file(new URL(name, dir)).arrayBuffer()),
    ),
  );

const originalSleep = Bun.sleep;

beforeEach(() => {
  resetPublisherGateFixtures();
  // These fixtures prove retry outcomes; backoff timing is covered by retry.test.ts.
  Bun.sleep = async () => {};
});

afterEach(() => {
  testFetchState.restore();
  Bun.sleep = originalSleep;
});

const html = (body: string, status = 200): Response =>
  new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });

/**
 * Every outcome carries a decision: a row that cannot be fully read is kept
 * listing-only under a quarantine reason rather than dropped.
 */
const built = (
  outcome: ReturnType<typeof assemblePlKioDecision>,
): IngestionResult => outcome.decision;

/** One listing row in the page's own markup. */
const listingRow = (id: string, signature: string, date: string): string =>
  `<div class="search-list-item"><div class="search-result-item__rate-wrapper"><div>
  <label>Organ wydający:</label> Krajowa Izba Odwo&#x142;awcza</div></div>
  <p><label>Rodzaj dokumentu:</label> wyrok</p>
  <p><label>Sygnatura:</label> ${signature}</p>
  <p><label>Data wydania:</label> ${date}</p>
  <a class="link-details" href="/Home/Details/${id}">Wyświetl szczegóły</a></div>`;

const listingPage = (total: number, rows: readonly string[]): string =>
  `<input type="hidden" value="${total},${total},0,0,0" id="resultCounts" />${rows.join("")}`;

const protectionScript = '<script src="/_Incapsula_Resource"></script>';

// ── The listing ──────────────────────────────────────────

describe("reading a listing page", () => {
  test("one decision date lists its count, and its two pages hold that many distinct ids", async () => {
    const first = readPlKioListing(
      await fixtureText("pl-kio-listing-2025-09-01-p1.html"),
    );
    const second = readPlKioListing(
      await fixtureText("pl-kio-listing-2025-09-01-p2.html"),
    );
    expect(first?.counts).toEqual([20, 20, 0, 0, 0]);
    expect(first?.rows).toHaveLength(10);
    expect(second?.rows).toHaveLength(10);

    const ids = [...(first?.rows ?? []), ...(second?.rows ?? [])].map(
      (row) => row.id,
    );
    expect(new Set(ids).size).toBe(20);
    expect(ids.every((id) => id !== undefined && /^\d+$/u.test(id))).toBe(true);
  });

  test("a row states its signature, type and date as printed, entities decoded", async () => {
    const listing = readPlKioListing(
      await fixtureText("pl-kio-listing-2025-09-01-p1.html"),
    );
    expect(listing?.rows.find((row) => row.id === "30308")).toMatchObject({
      id: "30308",
      court: "Krajowa Izba Odwoławcza",
      documentType: "wyrok",
      signature: "KIO 2845/25|KIO 2846/25",
      issueDate: "01-09-2025",
    });
  });

  test("rulings with no issue date head the newest-first listing, printed as a dash", async () => {
    const listing = readPlKioListing(
      await fixtureText("pl-kio-listing-undated-p1.html"),
    );
    expect(listing?.counts[0]).toBeGreaterThan(30_000);
    expect(listing?.rows).toHaveLength(10);
    expect(listing?.rows.every((row) => row.issueDate === undefined)).toBe(
      true,
    );
  });

  test("the unfiltered listing mixes the chamber and the courts, and counts them apart", async () => {
    const listing = readPlKioListing(
      await fixtureText("pl-kio-listing-2010-so.html"),
    );
    expect(listing?.counts).toEqual([2, 1, 1, 0, 0]);
    expect(listing?.rows.map((row) => row.court).toSorted()).toEqual([
      "Krajowa Izba Odwoławcza",
      "Sąd Okręgowy w Szczecinie",
    ]);
  });

  test("a page without a result count is not a listing, however it looks", async () => {
    expect(
      readPlKioListing(await fixtureText("pl-kio-detail-30308.html")),
    ).toBeNull();
    expect(
      readPlKioListing("<html><body>Access denied</body></html>"),
    ).toBeNull();
  });

  test("a row is keyed by the database id, never by its signature", () => {
    expect(
      plKioListingIdentity({ id: "30308", signature: "KIO 2845/25" }),
    ).toEqual({
      type: "document",
      sourceDocumentId: "30308",
    });
    expect(
      plKioListingIdentity({ signature: "KIO 2845/25" }).type === "document" &&
        plKioListingIdentity({ signature: "KIO 2845/25" }),
    ).toMatchObject({
      sourceDocumentId: expect.stringMatching(/^uzp-quarantine:/u),
    });
  });
});

// ── The record page ──────────────────────────────────────

describe("reading a record page", () => {
  test("a court ruling names the appeal it reviewed between signature and outcome", async () => {
    const detail = readPlKioDetail(
      await fixtureText("pl-kio-detail-8247.html"),
    );
    expect(detail?.kind).toBe("SO");
    expect(detail?.fields.get("Organ wydający")).toBe(
      "Sąd Okręgowy w Szczecinie",
    );
    expect(detail?.cases).toEqual([
      {
        caseNumber: "VIII Ga 248/09",
        reviewedCaseNumber: "1244/09",
        outcome: "oddala skargę",
      },
    ]);
  });

  test("a Supreme Court record has no case list; the heading carries the signature", async () => {
    const detail = readPlKioDetail(
      await fixtureText("pl-kio-detail-9016.html"),
    );
    expect(detail?.kind).toBe("SN");
    expect(detail?.heading).toBe("I CZ 140/10");
    expect(detail?.cases).toEqual([]);
    expect(detail?.fields.get("Izba")).toBe("Izba Cywilna");
  });

  test("an early chamber signature with spaces round its slash stays one signature", () => {
    expect(plKioCaseOf("KIO/UZP 192 / 08 / oddalone", false)).toEqual([
      { caseNumber: "KIO/UZP 192 / 08", outcome: "oddalone" },
    ]);
  });

  test("joined appeals on one line are one case each, sharing the outcome", () => {
    expect(plKioCaseOf("KIO 2845/25|KIO 2846/25 / oddalone", false)).toEqual([
      { caseNumber: "KIO 2845/25", outcome: "oddalone" },
      { caseNumber: "KIO 2846/25", outcome: "oddalone" },
    ]);
  });

  test("every label on the captured records is one the adapter maps", async () => {
    const pages = ["30308", "8247", "13694", "9016", "9019"];
    for (const id of pages) {
      const decision = built(
        assemblePlKioDecision({
          item: { id },
          detailHtml: await fixtureText(`pl-kio-detail-${id}.html`),
          document: { type: "unavailable" },
        }),
      );
      expect({ id, unmapped: decision.metadata["unmappedFields"] }).toEqual({
        id,
        unmapped: undefined,
      });
    }
  });

  test("a label the adapter has never seen is kept verbatim and reported", async () => {
    const page = (await fixtureText("pl-kio-detail-30308.html")).replace(
      '<label for="Procedure">',
      '<label for="Publisher">Publikator</label><br />Biuletyn Zamówień Publicznych</p></div><div class="col-md-6"><p><label for="Procedure">',
    );
    const decision = built(
      assemblePlKioDecision({
        item: { id: "30308" },
        detailHtml: page,
        document: { type: "unavailable" },
      }),
    );
    expect(
      Bun.deepEquals(decision.metadata["unmappedFields"], {
        Publikator: "Biuletyn Zamówień Publicznych",
      }),
    ).toBe(true);
  });
});

// ── Building a ruling ────────────────────────────────────

describe("building a ruling from its three pages", () => {
  const joined = async (): Promise<IngestionResult> =>
    built(
      assemblePlKioDecision({
        item: {
          id: "30308",
          signature: "KIO 2845/25|KIO 2846/25",
          issueDate: "01-09-2025",
        },
        detailHtml: await fixtureText("pl-kio-detail-30308.html"),
        document: {
          type: "read",
          html: await gzFixtureText("pl-kio-content-30308.html.gz"),
        },
      }),
    );

  test("joined appeals: the first is the case number, the rest are identifiers", async () => {
    const decision = await joined();
    expect(decision.caseNumber === "KIO 2845/25").toBe(true);
    expect(
      Bun.deepEquals(decision.identifiers, [
        { type: "case-number", value: "KIO 2846/25" },
      ]),
    ).toBe(true);
    expect(decision.sourceDocumentId).toBe("30308");
    expect(decision.court === "Krajowa Izba Odwoławcza").toBe(true);
    expect(decision.decisionDate).toBe("2025-09-01");
    expect(decision.decisionType === "wyrok").toBe(true);
    expect(
      Bun.deepEquals(decision.judges, [
        { role: "presiding", nameAsPrinted: "Ewa Sikorska" },
      ]),
    ).toBe(true);
    expect(
      decision.metadata["contractingAuthority"] ===
        "PKP Polskie Linie Kolejowe Spółkę akcyjną w Warszawie",
    ).toBe(true);
    expect(decision.metadata["decisionDateSource"] === "publisher").toBe(true);
  });

  test("provisions and index terms are split into items, joined or linked singly", async () => {
    const decision = await joined();
    const bases = decision.metadata["legalBases"];
    expect(Array.isArray(bases) && bases.length > 1).toBe(true);
    expect(
      Array.isArray(bases) &&
        bases.every((item) => typeof item === "string" && !item.includes("|")),
    ).toBe(true);
    const terms = decision.metadata["keywords"];
    expect(Array.isArray(terms) && terms.length > 0).toBe(true);
  });

  test("the document parses to text the ruling states", async () => {
    const decision = await joined();
    expect(decision.fulltext).toContain("Krajowa Izba Odwoławcza");
    expect(decision.fulltext).toContain("KIO 2846/25");
    expect("blocks" in decision.documentAst).toBe(true);
  });

  test("a court ruling on a complaint is stored under the court that issued it", async () => {
    const decision = built(
      assemblePlKioDecision({
        item: { id: "8247" },
        detailHtml: await fixtureText("pl-kio-detail-8247.html"),
        document: {
          type: "read",
          html: await gzFixtureText("pl-kio-content-8247.html.gz"),
        },
      }),
    );
    expect(decision.caseNumber === "VIII Ga 248/09").toBe(true);
    expect(decision.court === "Sąd Okręgowy w Szczecinie").toBe(true);
    expect(decision.metadata["kind"] === "SO").toBe(true);
    expect(decision.fulltext).toContain("W IMIENIU RZECZYPOSPOLITEJ POLSKIEJ");
    expect(decision.documentUrl).toBe(
      "https://orzeczenia.uzp.gov.pl/Home/ContentHtml/8247?Kind=SO&flection=0",
    );
  });

  test("a ruling listed without a date takes the one its own header states", async () => {
    const decision = built(
      assemblePlKioDecision({
        item: { id: "13694", signature: "KIO 1090/20" },
        detailHtml: await fixtureText("pl-kio-detail-13694.html"),
        document: {
          type: "read",
          html: await gzFixtureText("pl-kio-content-13694.html.gz"),
        },
      }),
    );
    expect(decision.caseNumber === "KIO 1090/20").toBe(true);
    expect(decision.identifiers).toBeUndefined();
    expect(decision.decisionDate).toBe("2020-07-28");
    expect(decision.metadata["decisionDateSource"] === "document").toBe(true);
    // The record prints "-" for the type: no type is stated, none invented.
    expect(decision.decisionType).toBeUndefined();
  });

  test("the header date is read only from the header", () => {
    expect(
      plKioHeaderDate("Sygn. akt KIO 1/07 WYROK z dnia 07.12.2007 r."),
    ).toBe("2007-12-07");
    expect(
      plKioHeaderDate(`WYROK ${"x ".repeat(400)} w dniu 3 marca 2020 r.`),
    ).toBeUndefined();
    expect(plKioHeaderDate("z dnia 31 lutego 2020 r.")).toBeUndefined();
  });

  test("an empty document is no document, and the record still builds", async () => {
    const outcome = assemblePlKioDecision({
      item: { id: "9019" },
      detailHtml: await fixtureText("pl-kio-detail-9019.html"),
      document: { type: "read", html: "" },
    });
    expect(outcome.type).toBe("built");
    const decision = built(outcome);
    expect(decision.fulltext).toBeUndefined();
    expect(decision.isListingOnly).toBeUndefined();
    expect(decision.caseNumber === "V SA/Wa 3975/15").toBe(true);
    expect(
      decision.metadata["challengedAuthority"] ===
        "Prezes Urzędu Zamówień Publicznych",
    ).toBe(true);
  });

  test.each([
    `<p>${"<span>text</span>".repeat(100_000)}</p>`,
    `<svg><script>${"<g></g>".repeat(100_000)}</script></svg>`,
    `<div ${Array.from({ length: 30_000 }, (_, i) => `a${i}`).join(" ")}></div>`,
    "x\n\n".repeat(100_000),
    `<table>${"x<tr><td>y</td></tr>".repeat(30_000)}</table>`,
  ])(
    "excessive DOM or plaintext expansion is typed and preserved for replay (%#)",
    async (documentHtml) => {
      const decision = built(
        assemblePlKioDecision({
          item: { id: "30308", signature: "KIO 2845/25" },
          detailHtml: await fixtureText("pl-kio-detail-30308.html"),
          document: { type: "read", html: documentHtml },
        }),
      );
      expect(decision.fulltext).toBeUndefined();
      expect(
        decision.metadata["documentStatus"] ===
          PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
      ).toBe(true);
      expect(
        Object.values(decodeSourceRawEnvelope(decision.sourceRaw ?? "") ?? {}),
      ).toContain(documentHtml);
      expect(plKioAdapter.reconciliation.heldWithoutDocument.reasons).toContain(
        PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
      );
    },
  );

  test("near-cap plaintext expansion is rejected as oversized parser input", async () => {
    const documentHtml = "x\n\n".repeat(
      Math.floor((PL_KIO_RESPONSE_BYTE_CAP.document - 1) / 3),
    );
    expect(Buffer.byteLength(documentHtml)).toBeLessThan(
      PL_KIO_RESPONSE_BYTE_CAP.document,
    );

    const decision = built(
      assemblePlKioDecision({
        item: { id: "30308", signature: "KIO 2845/25" },
        detailHtml: await fixtureText("pl-kio-detail-30308.html"),
        document: { type: "read", html: documentHtml },
      }),
    );

    expect(decision.fulltext).toBeUndefined();
    expect(
      decision.metadata["documentStatus"] ===
        PL_KIO_DOCUMENT_REJECTION.MARKUP_BUDGET_EXCEEDED,
    ).toBe(true);
  });

  test("listing and detail readers reject excessive markup before building their DOM", async () => {
    const markup = "<span></span>".repeat(PL_KIO_HTML_BUDGET.maxDomAllocations);
    const listing = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    const detail = await fixtureText("pl-kio-detail-30308.html");
    expect(readPlKioListing(listing)).not.toBeNull();
    expect(readPlKioDetail(detail)).not.toBeNull();
    expect(readPlKioListing(`${listing}${markup}`)).toBeNull();
    expect(readPlKioDetail(`${detail}${markup}`)).toBeNull();
  });

  test("issuing bodies at the storage boundary retain exact text or the listing-only row", async () => {
    const page = await fixtureText("pl-kio-detail-30308.html");
    const width = CITATION_STORAGE_WIDTHS.court;
    for (const token of ["x", "é", "😀"]) {
      for (const length of [width - 1, width, width + 1]) {
        const court = token.repeat(length);
        for (const detailHtml of [
          undefined,
          page.replace(
            /(<label aria-label="Organ wydający">[\s\S]*?<br[^>]*>)[\s\S]*?(<\/p>)/u,
            (_match, start: string, end: string) => `${start}${court}${end}`,
          ),
        ]) {
          const outcome = assemblePlKioDecision({
            item: { id: "30308", signature: "KIO 2845/25", court },
            detailHtml,
            document: { type: "unavailable" },
          });
          const decision = built(outcome);
          const refused =
            length > width ||
            !fitsDecisionSearchCandidateRow({ ...decision, court });
          expect(decision.sourceDocumentId).toBe("30308");
          expect(refused ? "" : court).toBe(decision.court);
          expect(decision.isListingOnly === true).toBe(
            detailHtml === undefined || refused,
          );
          expect(
            decision.metadata["quarantineReason"] ===
              (refused ? "court-too-long" : undefined),
          ).toBe(true);
          expect(
            decision.metadata["courtAsStated"] ===
              (refused ? court : undefined),
          ).toBe(true);
          expect(sanitizeResult(decision).unwrap().court).toBe(decision.court);
        }
      }
    }
  });

  test("court byte exhaustion keeps the listing-only identity and publisher court", () => {
    const court = "😀".repeat(512);
    const decision = built(
      assemblePlKioDecision({
        item: { id: "30308", signature: "KIO 2845/25", court },
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
    expect(Array.from(court).length).toBe(CITATION_STORAGE_WIDTHS.court);
    expect(decision.court === "").toBe(true);
    expect(decision.sourceDocumentId === "30308").toBe(true);
    expect(decision.metadata["courtAsStated"] === court).toBe(true);
    expect(decision.metadata["quarantineReason"] === "court-too-long").toBe(
      true,
    );
    expect(decision.isListingOnly).toBe(true);
    expect(sanitizeResult(decision).unwrap().court === "").toBe(true);
  });

  test("an oversized docket does not quarantine the stated court", () => {
    const court = "Krajowa Izba Odwoławcza";
    const decision = built(
      assemblePlKioDecision({
        item: { id: "30308", signature: "😀".repeat(512), court },
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
    expect(decision.court === court).toBe(true);
    expect(decision.metadata["quarantineReason"]).toBeUndefined();
    expect(decision.metadata["courtAsStated"]).toBeUndefined();
    const refused = Result.try({
      try: () => sanitizeResult(decision).unwrap(),
      catch: (error: unknown) => error,
    });
    expect(refused.isErr()).toBe(true);
    if (refused.isOk()) {
      throw new Error("Expected decision number storage refusal");
    }
    expect(refused.error).toMatchObject({
      field: UNPERSISTABLE_DECISION_FIELDS.CASE_NUMBER_LENGTH,
    });
  });

  test("a record the database no longer serves leaves a listing-only row", () => {
    const outcome = assemblePlKioDecision({
      item: {
        id: "30308",
        court: "Krajowa Izba Odwoławcza",
        signature: "KIO 2845/25",
        issueDate: "01-09-2025",
      },
      detailHtml: undefined,
      document: { type: "unavailable" },
    });
    expect(outcome.type).toBe("detail-unavailable");
    expect(built(outcome).isListingOnly).toBe(true);
  });

  test("the stored listing part keeps the row as the page served it", async () => {
    const listing = readPlKioListing(
      await fixtureText("pl-kio-listing-2025-09-01-p1.html"),
    );
    const row = listing?.rows.find((candidate) => candidate.id === "30308");
    expect(row?.html).toContain('href="/Home/Details/30308"');
    const decision = built(
      assemblePlKioDecision({
        item: row ?? {},
        detailHtml: await fixtureText("pl-kio-detail-30308.html"),
        document: { type: "unavailable" },
      }),
    );
    const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    const stored: unknown = JSON.parse(parts?.["listing"] ?? "{}");
    expect(stored).toMatchObject({ html: row?.html });
  });

  test("the stored envelope rebuilds the same ruling without the network", async () => {
    const decision = await joined();
    const outcome = await plKioAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: decision.caseNumber,
      sourceDocumentId: "30308",
      language: "pl",
      court: decision.court,
      ecli: null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata: decision.metadata,
    });
    expect(outcome?.type).toBe("parsed");
    if (outcome?.type === "parsed") {
      expect(outcome.result.rawHash).toBe(decision.rawHash);
      expect(outcome.result.fulltext).toBe(decision.fulltext);
      expect(outcome.result.metadata).toEqual(decision.metadata);
    }
  });

  test("an envelope naming another record is refused rather than re-keyed", async () => {
    const decision = await joined();
    const outcome = await plKioAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: decision.caseNumber,
      sourceDocumentId: "99999",
      language: "pl",
      court: decision.court,
      ecli: null,
      decisionDate: null,
      decisionType: null,
      sourceUrl: null,
      documentUrl: null,
      metadata: {},
    });
    expect(outcome).toMatchObject({
      type: "rejected",
      rejection: "identity-mismatch",
    });
  });
});

// ── The relationship to SAOS rows ────────────────────────

describe("the same ruling in both sources", () => {
  const saosRow = (caseNumbers: string[], judgmentType: string) =>
    buildPlDecision({
      listingItem: {
        id: 113_338,
        courtType: "NATIONAL_APPEAL_CHAMBER",
        courtCases: caseNumbers.map((caseNumber) => ({ caseNumber })),
        judgmentType,
        judgmentDate: "2009-12-22",
      },
      detail: null,
      rawParts: { "listing-dump": "{}" },
    });

  test("the chamber's older spellings of one signature meet as one key", () => {
    expect(normalizeProcurementDocket("KIO/UZP 1817//09")).toBe("KIO 1817/09");
    expect(normalizeProcurementDocket("KIO/UZP 192 / 08")).toBe("KIO 192/08");
    expect(normalizeProcurementDocket("KIO/UZP/1/07")).toBe("KIO 1/07");
    expect(normalizeProcurementDocket("KIO/UZP 1320/8")).toBe("KIO 1320/08");
    expect(normalizeProcurementDocket("KIO 2681/25")).toBe("KIO 2681/25");
    expect(normalizeProcurementDocket("VIII Ga 248/09")).toBe("VIII GA 248/09");
  });

  test("a SAOS row and a UZP row of one ruling share a key; a different type does not", () => {
    const uzp = plProcurementRulingKeys({
      caseNumber: "KIO/UZP 1817//09",
      identifiers: undefined,
      court: "Krajowa Izba Odwoławcza",
      decisionDate: "2009-12-22",
      decisionType: "wyrok",
    });
    const saos = saosRow(["KIO/UZP 1817/09"], "SENTENCE");
    const saosOrder = saosRow(["KIO/UZP 1817/09"], "DECISION");
    if (saos === null || saosOrder === null) {
      throw new TypeError("the SAOS row did not build");
    }
    expect(plProcurementRulingKeys(saos)).toEqual(uzp);
    expect(
      plProcurementRulingKeys(saosOrder).some((key) => uzp.includes(key)),
    ).toBe(false);
  });

  test("joined appeals meet on any signature the other side lists", () => {
    const saos = saosRow(["KIO 2846/25", "KIO 2845/25"], "SENTENCE");
    if (saos === null) {
      throw new TypeError("the SAOS row did not build");
    }
    const uzp = plProcurementRulingKeys({
      caseNumber: "KIO 2845/25",
      identifiers: [{ type: "case-number", value: "KIO 2846/25" }],
      court: "Krajowa Izba Odwoławcza",
      decisionDate: "2009-12-22",
      decisionType: "wyrok",
    });
    expect(new Set(plProcurementRulingKeys(saos))).toEqual(new Set(uzp));
  });

  test("a row without its date or type states no key rather than a loose one", () => {
    expect(
      plProcurementRulingKeys({
        caseNumber: "KIO 1090/20",
        identifiers: undefined,
        court: "Krajowa Izba Odwoławcza",
        decisionDate: "2020-07-28",
        decisionType: undefined,
      }),
    ).toEqual([]);
  });
});

// ── The crawl ────────────────────────────────────────────

type Seen = { url: string; body: string };

type StubOverrides = {
  detailStatus?: number;
  detailHtml?: string;
  detailResponse?: () => Response;
  contentStatus?: number;
  contentHtml?: string;
  contentResponse?: (url: string) => Response;
  /** Serves a document body of this many bytes instead of the fixture. */
  contentBytes?: number;
  listingStatus?: number;
  listingResponse?: (form: URLSearchParams) => Response;
  /** Replaces the captured month listing, keyed by page number. */
  monthPages?: Readonly<Record<string, string>>;
};

/**
 * A publisher holding the captured decision date as the whole of September
 * 2025 and nothing in any other month. Records and documents answer with the
 * captured joined ruling whatever id is asked for.
 */
const stubPublisher = async (
  overrides: StubOverrides = {},
): Promise<Seen[]> => {
  const seen: Seen[] = [];
  const pages = overrides.monthPages ?? {
    "1": await fixtureText("pl-kio-listing-2025-09-01-p1.html"),
    "2": await fixtureText("pl-kio-listing-2025-09-01-p2.html"),
  };
  const detail = await fixtureText("pl-kio-detail-30308.html");
  const content = await gzFixtureText("pl-kio-content-30308.html.gz");
  testFetchState.set(
    asFetchMock(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = typeof init?.body === "string" ? init.body : "";
      seen.push({ url, body });
      if (url.endsWith("/Home/GetResults")) {
        const form = new URLSearchParams(body);
        if (overrides.listingResponse !== undefined) {
          return overrides.listingResponse(form);
        }
        if (overrides.listingStatus !== undefined) {
          return html("", overrides.listingStatus);
        }
        if (form.get("Dt") !== "01-09-2025 - 30-09-2025") {
          return html(listingPage(0, []));
        }
        // Past the last page the listing serves the last page again.
        return html(pages[form.get("Pg") ?? ""] ?? pages["2"] ?? "");
      }
      if (url.includes("/Home/Details/")) {
        if (overrides.detailResponse !== undefined) {
          return overrides.detailResponse();
        }
        if (overrides.detailHtml !== undefined) {
          return html(overrides.detailHtml);
        }
        return overrides.detailStatus === undefined
          ? html(detail)
          : html("<html>Brak strony</html>", overrides.detailStatus);
      }
      if (overrides.contentBytes !== undefined) {
        let remaining = overrides.contentBytes;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (remaining === 0) {
                controller.close();
                return;
              }
              const bytes = Math.min(remaining, 64 * 1024);
              remaining -= bytes;
              controller.enqueue(new Uint8Array(bytes).fill(120));
            },
          }),
          { headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }
      if (overrides.contentHtml !== undefined) {
        return html(overrides.contentHtml);
      }
      if (overrides.contentResponse !== undefined) {
        return overrides.contentResponse(url);
      }
      return overrides.contentStatus === undefined
        ? html(content)
        : html("<html>Brak strony</html>", overrides.contentStatus);
    }),
  );
  return seen;
};

const listingRequests = (seen: readonly Seen[]): URLSearchParams[] =>
  seen
    .filter(({ url }) => url.endsWith("/Home/GetResults"))
    .map(({ body }) => new URLSearchParams(body));

const presentMonth = (): string => new Date().toISOString().slice(0, 7);

describe("the crawl cursor", () => {
  test("round-trips the month, its offset and the tail", () => {
    const cursor = "2025-09:13+7";
    expect(parsePlKioCursor(cursor)).toEqual({
      month: "2025-09",
      offset: 13,
      tail: 7,
    });
    expect(encodePlKioCursor(parsePlKioCursor(cursor))).toBe(cursor);
  });

  test("a cursor nothing wrote starts at the first month the source serves", () => {
    expect(parsePlKioCursor(null)).toEqual({
      month: "2003-04",
      offset: 0,
      tail: 0,
    });
    expect(parsePlKioCursor("2025-13:0+0").month).toBe("2003-04");
  });
});

describe("walking a month", () => {
  test("a full page advances the offset inside the month", async () => {
    const seen = await stubPublisher();
    const page = await plKioAdapter.fetchPage("2025-09:0+4", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isOk(page)) {
      expect(page.value.decisions).toHaveLength(10);
      expect(page.value.nextCursor).toBe("2025-09:10+4");
    }
    const [listing] = listingRequests(seen);
    expect(listing?.get("Srt")).toBe("date_asc");
    expect(listing?.get("Pg")).toBe("1");
  });

  test("a cursor inside a page resumes at the row it reached", async () => {
    const seen = await stubPublisher();
    const page = await plKioAdapter.fetchPage("2025-09:13+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isOk(page)) {
      expect(page.value.decisions).toHaveLength(7);
      expect(page.value.nextCursor).toBe("2025-10:0+0");
    }
    expect(listingRequests(seen)[0]?.get("Pg")).toBe("2");
  });

  test("an offset at the count reads nothing from the page served again", async () => {
    const seen = await stubPublisher();
    const page = await plKioAdapter.fetchPage("2025-09:20+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isOk(page)) {
      expect(page.value.decisions).toEqual([]);
    }
    expect(seen.some(({ url }) => url.includes("/Home/Details/"))).toBe(false);
  });

  test("a refused listing is the page's error and moves no cursor", async () => {
    const seen = await stubPublisher({ listingStatus: 503 });
    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isError(page)).toBe(true);
    expect(listingRequests(seen)).toHaveLength(6);
  });

  test.each([
    ["challenge page", () => html(protectionScript)],
    [
      "challenge header with no body",
      () =>
        new Response(null, {
          headers: { "cf-mitigated": "challenge" },
        }),
    ],
    [
      "challenge header with valid results",
      () =>
        new Response(
          listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
          {
            headers: { "cf-mitigated": "challenge" },
          },
        ),
    ],
  ] as const)(
    "a listing %s stops after the first request",
    async (_, listingResponse) => {
      const seen = await stubPublisher({ listingResponse });
      const result = await plKioAdapter.fetchPage("2025-09:0+0", {});
      expect(result.isErr() ? result.error.stopKind : null).toBe(
        INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
      );
      expect(listingRequests(seen)).toHaveLength(1);
    },
  );

  test("a maintenance page is unavailable and leaves the listing checkpoint untouched", async () => {
    const cursor = "2025-09:0+0";
    const seen = await stubPublisher({
      listingResponse: () =>
        html(
          "<html><head><title>Przerwa techniczna</title></head><body>Prosimy spróbować później.</body></html>",
        ),
    });

    const result = await plKioAdapter.fetchPage(cursor, {});
    expect(result.isErr() ? result.error : null).toMatchObject({
      cursor,
      stopKind: INGESTION_STOP_KIND.SOURCE_UNREACHABLE,
    });
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test.each([
    ["missing count", '<div class="search-list-heading"></div>'],
    ["invalid count", '<input id="resultCounts" value=",0,0,0,0">'],
    ["count contradicting rows", listingPage(1, [])],
    [
      "zero total contradicting a court count",
      '<input id="resultCounts" value="0,1,0,0,0">',
    ],
  ])("a listing skeleton with a %s is unusable", async (_, body) => {
    const cursor = "2025-09:0+0";
    const seen = await stubPublisher({ listingResponse: () => html(body) });

    const result = await plKioAdapter.fetchPage(cursor, {});
    expect(result.isErr() ? result.error : null).toMatchObject({
      cursor,
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    });
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test("a detail challenge records a document refusal and skips the content request", async () => {
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
      detailResponse: () =>
        new Response(null, {
          headers: { "cf-mitigated": "challenge" },
        }),
    });
    const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
    expect(page.unreadItemsHoldCursor).toBe("2025-09:0+0");
    expect(page.orderedDocumentHold?.state.marker).toMatchObject({
      scope: "document",
      stopKind: "publisher_refusal",
    });
    expect(
      seen.filter(({ url }) => url.includes("/Home/Details/")),
    ).toHaveLength(1);
    expect(seen.some(({ url }) => url.includes("/Home/ContentHtml/"))).toBe(
      false,
    );
  });

  test("a short detail carrying the protection script still reaches the document", async () => {
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
      detailHtml: `<div class="details-metrics"><p><label>Przewodniczący</label>A. Testowa</p></div>${protectionScript}`,
    });

    const result = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(result.isOk() ? result.value.decisions : []).toMatchObject([
      { metadata: { presiding: "A. Testowa" } },
    ]);
    expect(seen.some(({ url }) => url.includes("/Home/ContentHtml/"))).toBe(
      true,
    );
  });

  test.each([
    ["no refusal header", "", {}, "unusable"],
    [
      "Retry-After",
      "<label>Przewodniczący</label>",
      { "Retry-After": "30" },
      "refusal",
    ],
  ] as const)(
    "holds an empty detail shell with %s",
    async (_label, metrics, headers, classification) => {
      const seen = await stubPublisher({
        monthPages: {
          "1": listingPage(1, [
            listingRow("30308", "KIO 2845/25", "01-09-2025"),
          ]),
        },
        detailResponse: () =>
          new Response(`<div class="details-metrics">${metrics}</div>`, {
            headers,
          }),
      });

      const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
      expect(page.unreadItemsHoldCursor).toBe("2025-09:0+0");
      expect(page.orderedDocumentHold?.state.marker).toMatchObject({
        scope: "document",
        stopKind:
          classification === "refusal" ? "publisher_refusal" : "adapter_error",
      });
      expect(
        seen.filter(({ url }) => url.includes("/Home/Details/")),
      ).toHaveLength(1);
      expect(seen.some(({ url }) => url.includes("/Home/ContentHtml/"))).toBe(
        false,
      );
    },
  );

  test("a page yielding fewer rows than its count promises fails rather than advancing", async () => {
    const full = await fixtureText("pl-kio-listing-2025-09-01-p1.html");
    // The count still says twenty; one row's markup is gone.
    const short = full.replace(
      /<div class="search-list-item"[\s\S]*?Wyświetl szczegóły<\/a>\s*<\/div>/u,
      "",
    );
    expect(readPlKioListing(short)?.rows).toHaveLength(9);
    await stubPublisher({ monthPages: { "1": short } });
    expect(
      Result.isError(await plKioAdapter.fetchPage("2025-09:0+0", {})),
    ).toBe(true);

    // Markup the reader no longer recognises yields no rows at all.
    await stubPublisher({
      monthPages: { "1": listingPage(3, ["<article>KIO 1/25</article>"]) },
    });
    expect(
      Result.isError(await plKioAdapter.fetchPage("2025-09:0+0", {})),
    ).toBe(true);
  });

  test("a count with missing rows remains a shape failure when the page carries a protection script", async () => {
    const seen = await stubPublisher({
      listingResponse: () => html(`${protectionScript}${listingPage(1, [])}`),
    });

    const result = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(result.isErr() ? result.error.stopKind : null).toBe(
      INGESTION_STOP_KIND.ADAPTER_ERROR,
    );
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test("a record answering 404 is stored listing-only; a refusal holds the row", async () => {
    await stubPublisher({ detailStatus: 404 });
    const gone = await plKioAdapter.fetchPage("2025-09:10+0", {});
    expect(Result.isOk(gone)).toBe(true);
    if (Result.isOk(gone)) {
      expect(gone.value.decisions.every((d) => d.isListingOnly === true)).toBe(
        true,
      );
    }

    await stubPublisher({ detailStatus: 403 });
    const refused = await plKioAdapter.fetchPage("2025-09:10+0", {});
    expect(refused.unwrap().orderedDocumentHold?.state.marker.stopKind).toBe(
      "publisher_refusal",
    );
  });

  test("a document answering 404 keeps the record; a 503 holds it for the unread-item policy", async () => {
    await stubPublisher({ contentStatus: 404 });
    const gone = await plKioAdapter.fetchPage("2025-09:10+0", {});
    expect(Result.isOk(gone)).toBe(true);
    if (Result.isOk(gone)) {
      expect(gone.value.decisions).toHaveLength(10);
      for (const decision of gone.value.decisions) {
        expect(decision.isListingOnly).toBeUndefined();
        expect(decision.fulltext).toBeUndefined();
        expect(decision.metadata["presiding"] === "Ewa Sikorska").toBe(true);
      }
    }

    await stubPublisher({ contentStatus: 503 });
    const unavailable = (
      await plKioAdapter.fetchPage("2025-09:10+0", {})
    ).unwrap();
    expect(unavailable.decisions).toEqual([]);
    expect(unavailable.unreadItemsHoldCursor).toBe("2025-09:10+0");
    expect(unavailable.orderedDocumentHold?.state.marker).toMatchObject({
      status: 503,
      stopKind: "source_unreachable",
      consecutiveCycles: 1,
    });
  });

  test.each([
    {
      label: "a challenge body",
      response: () => html('<script src="/_Incapsula_Resource"></script>'),
      classification: "refusal",
      stopKind: "publisher_refusal",
    },
    {
      label: "a challenge header with no body",
      response: () =>
        new Response(null, { headers: { "cf-mitigated": "challenge" } }),
      classification: "refusal",
      stopKind: "publisher_refusal",
    },
    {
      label: "Retry-After with an empty body",
      response: () => new Response("", { headers: { "Retry-After": "30" } }),
      classification: "refusal",
      stopKind: "publisher_refusal",
    },
  ])(
    "stops at the document on $label",
    async ({ response, stopKind, label }) => {
      const cursor = "2025-09:0+0";
      const seen = await stubPublisher({
        monthPages: {
          "1": listingPage(2, [
            listingRow("30308", "KIO 2845/25", "01-09-2025"),
            listingRow("30309", "KIO 2846/25", "02-09-2025"),
          ]),
        },
        contentResponse: response,
      });
      const now = Temporal.Now.instant().epochMilliseconds;
      const page = (await plKioAdapter.fetchPage(cursor, {})).unwrap();
      expect(page.unreadItemsHoldCursor).toBe(cursor);
      expect(page.orderedDocumentHold?.state.marker).toMatchObject({
        scope: "document",
        stopKind,
      });
      expect(
        seen.filter(({ url }) => url.includes("/Home/ContentHtml/")),
      ).toHaveLength(1);
      expect(
        seen.filter(({ url }) => url.includes("/Home/Details/")),
      ).toHaveLength(1);
      if (label.startsWith("Retry-After")) {
        expect(await readPublisherCooldown("uzp-pl")).toBeGreaterThanOrEqual(
          now + 30_000,
        );
      }
    },
  );

  test("a refusal after one settled decision checkpoints immediately before the refused row", async () => {
    const document = await gzFixtureText("pl-kio-content-30308.html.gz");
    let attachments = 0;
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(3, [
          listingRow("30308", "KIO 2845/25", "01-09-2025"),
          listingRow("30309", "KIO 2846/25", "02-09-2025"),
          listingRow("30310", "KIO 2847/25", "03-09-2025"),
        ]),
      },
      contentResponse: () =>
        ++attachments === 1
          ? html(document)
          : new Response(null, { headers: { "cf-mitigated": "challenge" } }),
    });

    const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
    expect(page.decisions.map((decision) => decision.sourceDocumentId)).toEqual(
      ["30308"],
    );
    expect(page.unreadItems).toBeUndefined();
    expect(page.nextCursor).toBe("2025-09:1+0");
    expect(page.unreadItemsHoldCursor).toBe("2025-09:1+0");
    expect(page.orderedDocumentHold?.state.marker.stopKind).toBe(
      "publisher_refusal",
    );
    expect(
      seen.filter(({ url }) => url.includes("/Home/ContentHtml/")),
    ).toHaveLength(2);
  });

  test.each(["unusable detail", "statusless attachment failure"] as const)(
    "a %s preserves the preceding completed row",
    async (fault) => {
      const detail = await fixtureText("pl-kio-detail-30308.html");
      const document = await gzFixtureText("pl-kio-content-30308.html.gz");
      let detailReads = 0;
      let attachmentReads = 0;
      await stubPublisher({
        monthPages: {
          "1": listingPage(2, [
            listingRow("30308", "KIO 2845/25", "01-09-2025"),
            listingRow("30309", "KIO 2846/25", "02-09-2025"),
          ]),
        },
        detailResponse: () =>
          ++detailReads > 1 && fault === "unusable detail"
            ? html('<div class="details-metrics"></div>')
            : html(detail),
        contentResponse: () => {
          if (
            ++attachmentReads > 1 &&
            fault === "statusless attachment failure"
          ) {
            throw Object.assign(new TypeError("Connection closed"), {
              code: "ECONNRESET",
            });
          }
          return html(document);
        },
      });
      const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
      expect(
        page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
      ).toEqual(["30308"]);
      expect(page.unreadItemsHoldCursor).toBe("2025-09:1+0");
      expect(page.orderedDocumentHold?.state).toMatchObject({
        documentId: "30309",
        marker: {
          stopKind:
            fault === "unusable detail"
              ? "adapter_error"
              : "source_unreachable",
          consecutiveCycles: 1,
        },
      });
      expect(page.orderedDocumentHold?.state.marker.status).toBeUndefined();
    },
  );

  test("a statusless attachment failure retains the recorded detail when the successor releases the row", async () => {
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const document = await gzFixtureText("pl-kio-content-30308.html.gz");
    await stubPublisher({
      monthPages: {
        "1": listingPage(2, [
          listingRow("30308", "KIO 2845/25", "01-09-2025"),
          listingRow("30309", "KIO 2846/25", "02-09-2025"),
        ]),
      },
      detailResponse: () => html(detail),
      contentResponse: (url) => {
        if (url.includes("30308")) {
          throw Object.assign(new TypeError("Connection closed"), {
            code: "ECONNRESET",
          });
        }
        return html(document);
      },
    });
    const cursor = "2025-09:0+0";
    const first = (await plKioAdapter.fetchPage(cursor, {})).unwrap();
    const second = (
      await plKioAdapter.fetchPage(cursor, {
        orderedDocumentHold: first.orderedDocumentHold?.state,
      })
    ).unwrap();
    const third = (
      await plKioAdapter.fetchPage(cursor, {
        orderedDocumentHold: second.orderedDocumentHold?.state,
      })
    ).unwrap();
    const partial = third.orderedDocumentHold?.listing;
    expect(third.orderedDocumentHold?.successor?.sourceDocumentId).toBe(
      "30309",
    );
    expect(partial?.metadata["presiding"]).toBe("Ewa Sikorska");
    expect(
      Object.values(decodeSourceRawEnvelope(partial?.sourceRaw ?? "") ?? {}),
    ).toContain(detail);
  });

  test("a 72-hour attachment refusal remains visible before the next request", async () => {
    const cursor = "2025-09:0+0";
    const now = Temporal.Now.instant().epochMilliseconds;
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
      contentResponse: () =>
        new Response(null, {
          headers: { "cf-mitigated": "challenge", "Retry-After": "259200" },
        }),
    });
    const first = (await plKioAdapter.fetchPage(cursor, {})).unwrap();
    const marker = first.orderedDocumentHold?.state.marker;
    expect(marker?.stopKind).toBe("publisher_refusal");
    expect(marker?.cooldownUntil).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    const deadline = Temporal.Instant.from(
      marker?.cooldownUntil ?? panic("Expected the refusal deadline"),
    );
    expect(deadline.epochMilliseconds).toBeGreaterThanOrEqual(
      now + 259_200_000,
    );
    const requests = seen.length;
    const parked = await plKioAdapter.fetchPage(cursor, {});
    expect(parked.isErr() && parked.error).toMatchObject({
      stopKind: "publisher_refusal",
      cooldownUntil: expect.any(String),
    });
    expect(seen).toHaveLength(requests);
  });

  test("an outage holds two consecutive rows through the threshold", async () => {
    const cursor = "2025-09:0+0";
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(2, [
          listingRow("30308", "KIO 2845/25", "01-09-2025"),
          listingRow("30309", "KIO 2846/25", "02-09-2025"),
        ]),
      },
      contentResponse: () => html("<html><h1>Przerwa techniczna</h1></html>"),
    });
    const config: Record<string, unknown> = {};
    for (const cycle of [1, 2, 3, 4, 5]) {
      const page = (await plKioAdapter.fetchPage(cursor, config)).unwrap();
      expect(page.decisions).toEqual([]);
      expect(page.nextCursor).toBe(cursor);
      expect(page.unreadItemsHoldCursor).toBe(cursor);
      const hold =
        page.orderedDocumentHold ?? panic("Expected the earliest held row");
      expect(hold.state).toMatchObject({
        documentId: "30308",
        marker: {
          stopKind: "source_unreachable",
          consecutiveCycles: Math.min(cycle, 3),
        },
      });
      expect(hold.successor).toBeUndefined();
      config[ORDERED_DOCUMENT_HOLD_KEY] = hold.state;
    }
    expect(
      seen.filter(({ url }) => url.includes("/Home/ContentHtml/")),
    ).toHaveLength(8);
  });

  test("a good successor detail with a missing attachment cannot release the held row", async () => {
    const cursor = "2025-09:0+0";
    let attachments = 0;
    await stubPublisher({
      monthPages: {
        "1": listingPage(2, [
          listingRow("30308", "KIO 2845/25", "01-09-2025"),
          listingRow("30309", "KIO 2846/25", "02-09-2025"),
        ]),
      },
      contentResponse: () =>
        ++attachments === 4
          ? new Response(null, { status: 404 })
          : html("<html><h1>Przerwa techniczna</h1></html>"),
    });
    const config: Record<string, unknown> = {};
    for (const attempt of [1, 2, 3]) {
      const page = (await plKioAdapter.fetchPage(cursor, config)).unwrap();
      const hold =
        page.orderedDocumentHold ?? panic("Expected the earliest held row");
      expect(hold.state.marker.consecutiveCycles).toBe(attempt);
      expect(hold.successor).toBeUndefined();
      expect(page.nextCursor).toBe(cursor);
      config[ORDERED_DOCUMENT_HOLD_KEY] = hold.state;
    }
    expect(attachments).toBe(4);
  });

  test("a held frontier row pairs with the next month's first complete document when it appears", async () => {
    const cursor = "2025-09:0+0";
    const document = await gzFixtureText("pl-kio-content-30308.html.gz");
    let nextMonthHasRow = false;
    let attachment = 0;
    const seen = await stubPublisher({
      listingResponse: (form) => {
        if (form.get("Dt") === "01-09-2025 - 30-09-2025") {
          return html(
            listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
          );
        }
        return nextMonthHasRow
          ? html(
              listingPage(1, [
                listingRow("30309", "KIO 2846/25", "01-10-2025"),
              ]),
            )
          : html(listingPage(0, []));
      },
      contentResponse: () => {
        attachment++;
        return nextMonthHasRow && attachment === 5
          ? html(document)
          : html("<html><h1>Przerwa techniczna</h1></html>");
      },
    });
    const config: Record<string, unknown> = {};
    for (let cycle = 0; cycle < 3; cycle++) {
      const page = (await plKioAdapter.fetchPage(cursor, config)).unwrap();
      expect(page.nextCursor).toBe(cursor);
      const hold =
        page.orderedDocumentHold ?? panic("Expected the held frontier");
      expect(hold.successor).toBeUndefined();
      config[ORDERED_DOCUMENT_HOLD_KEY] = hold.state;
    }
    expect(listingRequests(seen).map((query) => query.get("Dt"))).toEqual([
      "01-09-2025 - 30-09-2025",
      "01-09-2025 - 30-09-2025",
      "01-09-2025 - 30-09-2025",
      "01-10-2025 - 31-10-2025",
    ]);
    nextMonthHasRow = true;
    const before = seen.length;
    const page = (await plKioAdapter.fetchPage(cursor, config)).unwrap();
    expect(page.unreadItemsHoldCursor).toBe(cursor);
    expect(page.nextCursor).toBe("2025-10:1+0");
    const hold = page.orderedDocumentHold ?? panic("Expected the proved pair");
    expect(hold.successor?.sourceDocumentId).toBe("30309");
    expect(
      listingRequests(seen.slice(before)).map((query) => query.get("Dt")),
    ).toEqual(["01-09-2025 - 30-09-2025", "01-10-2025 - 31-10-2025"]);
    const decision = withStoredReadOutcome(hold.listing, hold.state.marker);
    const replay = await plKioAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: decision.caseNumber,
      sourceDocumentId: "30308",
      language: "pl",
      court: decision.court,
      ecli: null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata: {
        ...decision.metadata,
        readOutcome: { ...hold.state.marker, consecutiveCycles: 3 },
      },
    });
    expect(replay).toEqual({ type: "parsed", result: decision });
  });

  test("retains a short ruling attachment carrying a vendor script", async () => {
    const document = `<!DOCTYPE html><html><head><script src="/_Incapsula_Resource"></script></head>
      <body style="max-width: 21cm;"><p>Oddala odwołanie.</p></body></html>`;
    await stubPublisher({
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
      contentHtml: document,
    });

    const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
    const decision = page.decisions.at(0);

    expect(decision?.fulltext).toContain("Oddala odwołanie");
    expect(
      Object.values(decodeSourceRawEnvelope(decision?.sourceRaw ?? "") ?? {}),
    ).toContain(document);
  });

  test.each(CAPTURED_KIO_DOCUMENTS)(
    "retains the unchanged recorded attachment %s",
    async (capture) => {
      const document = await gzFixtureText(capture, INGESTION_DIR);
      await stubPublisher({
        monthPages: {
          "1": listingPage(1, [
            listingRow("30308", "KIO 2845/25", "01-09-2025"),
          ]),
        },
        contentHtml: document,
      });

      const page = (await plKioAdapter.fetchPage("2025-09:0+0", {})).unwrap();
      expect(
        Object.values(
          decodeSourceRawEnvelope(page.decisions[0]?.sourceRaw ?? "") ?? {},
        ),
      ).toContain(document);
    },
  );

  test("a low-markup 12 MiB document retains its text on fetch and replay", async () => {
    const content = await gzFixtureText("pl-kio-content-30308.html.gz");
    const documentBytes = 12 * 1024 * 1024;
    const documentHtml = `<!--${"x".repeat(documentBytes - new TextEncoder().encode(content).byteLength - 7)}-->${content}`;
    expect(new TextEncoder().encode(documentHtml).byteLength).toBe(
      documentBytes,
    );
    await stubPublisher({
      contentHtml: documentHtml,
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
    });
    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isError(page)) {
      return;
    }
    expect(page.value.decisions).toHaveLength(1);
    const decision = page.value.decisions.at(0);
    expect(decision?.fulltext).toContain("KIO");
    expect(decision?.documentAst.blocks.length).toBeGreaterThan(0);
    expect(
      Object.values(decodeSourceRawEnvelope(decision?.sourceRaw ?? "") ?? {}),
    ).toContain(documentHtml);
    const replay = await plKioAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision?.sourceRaw ?? ""),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      sourceDocumentId: "30308",
      caseNumber: decision?.caseNumber ?? "KIO 2845/25",
      language: "pl",
      court: decision?.court ?? "Krajowa Izba Odwoławcza",
      ecli: null,
      decisionDate: decision?.decisionDate ?? null,
      decisionType: decision?.decisionType ?? null,
      sourceUrl: decision?.sourceUrl ?? null,
      documentUrl: decision?.documentUrl ?? null,
      metadata: decision?.metadata ?? {},
    });
    expect(replay?.type).toBe("parsed");
    if (replay?.type === "parsed") {
      expect(replay.result.fulltext).toContain("KIO");
    }
  });

  test("listing and detail responses above 2 MiB retain the record", async () => {
    const detail = await fixtureText("pl-kio-detail-30308.html");
    const padding = `<!--${"x".repeat(2 * 1024 * 1024)}-->`;
    await stubPublisher({
      detailHtml: `${padding}${detail}`,
      monthPages: {
        "1": `${padding}${listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")])}`,
      },
    });
    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isOk(page)) {
      expect(
        page.value.decisions.at(0)?.metadata["presiding"] === "Ewa Sikorska",
      ).toBe(true);
    }
  });

  test("a document past the byte budget keeps a typed oversized record", async () => {
    await stubPublisher({
      contentBytes: PL_KIO_RESPONSE_BYTE_CAP.document + 1,
      monthPages: {
        "1": listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
      },
    });
    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (Result.isOk(page)) {
      expect(page.value.decisions).toHaveLength(1);
      for (const decision of page.value.decisions) {
        expect(decision.isListingOnly).toBeUndefined();
        expect(decision.fulltext).toBeUndefined();
        expect(
          decision.metadata["documentStatus"] ===
            PL_KIO_DOCUMENT_REJECTION.OVERSIZED,
        ).toBe(true);
        const replay = await plKioAdapter.reparseStoredRaw?.({
          raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          sourceDocumentId: "30308",
          caseNumber: decision.caseNumber,
          language: "pl",
          court: decision.court,
          ecli: null,
          decisionDate: decision.decisionDate ?? null,
          decisionType: decision.decisionType ?? null,
          sourceUrl: decision.sourceUrl ?? null,
          documentUrl: decision.documentUrl ?? null,
          metadata: decision.metadata,
        });
        expect(replay?.type).toBe("parsed");
        if (replay?.type === "parsed") {
          expect(
            replay.result.metadata["documentStatus"] ===
              PL_KIO_DOCUMENT_REJECTION.OVERSIZED,
          ).toBe(true);
        }
        expect(decision.metadata["presiding"] === "Ewa Sikorska").toBe(true);
      }
    }
  });

  test("a counted row without a record link is kept under a quarantine identity", async () => {
    const seen = await stubPublisher({
      monthPages: {
        "1": listingPage(2, [
          listingRow("30306", "KIO 2681/25", "01-09-2025").replace(
            'href="/Home/Details/30306"',
            'href="/Home/Details/"',
          ),
          listingRow("30308", "KIO 2845/25", "01-09-2025"),
        ]),
      },
    });
    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (!Result.isOk(page)) {
      return;
    }
    const [quarantined, keyed] = page.value.decisions;
    expect(quarantined?.sourceDocumentId).toStartWith("uzp-quarantine:");
    expect(quarantined?.isListingOnly).toBe(true);
    expect(quarantined?.metadata["quarantineReason"] === "no-record-id").toBe(
      true,
    );
    expect(quarantined?.caseNumber === "KIO 2681/25").toBe(true);
    expect(keyed?.sourceDocumentId).toBe("30308");
    // Only the keyed row is asked for.
    expect(
      seen
        .filter(({ url }) => url.includes("/Home/Details/"))
        .map(({ url }) => url),
    ).toEqual(["https://orzeczenia.uzp.gov.pl/Home/Details/30308"]);
    expect(page.value.nextCursor).toBe("2025-10:0+0");

    // Once the link recovers, the keyed row names the quarantined one to adopt.
    const recovered = built(
      assemblePlKioDecision({
        item: {
          id: "30306",
          court: "Krajowa Izba Odwoławcza",
          documentType: "wyrok",
          signature: "KIO 2681/25",
          issueDate: "01-09-2025",
        },
        detailHtml: await fixtureText("pl-kio-detail-30308.html"),
        document: { type: "unavailable" },
      }),
    );
    expect(recovered.sourceDocumentIdRepairAliases).toHaveLength(1);
    expect(recovered.sourceDocumentIdRepairAliases?.[0]).toBe(
      quarantined?.sourceDocumentId,
    );
  });

  test("a row whose issuing body nobody states is quarantined unpublished and never blocks later rows", async () => {
    const plain = await fixtureText("pl-kio-detail-30308.html");
    const courtless = plain.replace(
      /<label aria-label="Organ wydający">[\s\S]*?<\/p>/u,
      "</p>",
    );
    const courtlessRow = listingRow(
      "30306",
      "KIO 2681/25",
      "01-09-2025",
    ).replace(/<label>Organ wydający:<\/label>[^<]*/u, "");
    testFetchState.set(
      asFetchMock(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.endsWith("/Home/GetResults")) {
          return new URLSearchParams(body).get("Dt") ===
            "01-09-2025 - 30-09-2025"
            ? html(
                listingPage(2, [
                  courtlessRow,
                  listingRow("30308", "KIO 2845/25", "01-09-2025"),
                ]),
              )
            : html(listingPage(0, []));
        }
        if (url.endsWith("/Home/Details/30306")) {
          return html(courtless);
        }
        return url.includes("/Home/Details/")
          ? html(plain)
          : html('<body style="max-width: 21cm;"><p>ok</p></body>');
      }),
    );

    const page = await plKioAdapter.fetchPage("2025-09:0+0", {});
    expect(Result.isOk(page)).toBe(true);
    if (!Result.isOk(page)) {
      return;
    }
    const [held, later] = page.value.decisions;
    expect(held?.sourceDocumentId).toBe("30306");
    expect(held?.isListingOnly).toBe(true);
    expect(held?.court).not.toBe("Krajowa Izba Odwoławcza");
    expect(held?.metadata["quarantineReason"] === "court-not-stated").toBe(
      true,
    );
    expect(later?.sourceDocumentId).toBe("30308");
    expect(later?.court === "Krajowa Izba Odwoławcza").toBe(true);
    expect(later?.isListingOnly).toBeUndefined();
    expect(page.value.nextCursor).toBe("2025-10:0+0");

    // Reconciliation re-reads it and writes nothing until the body is stated.
    expect(
      await plKioAdapter.reconciliation.buildDecision({
        id: "30306",
        signature: "KIO 2681/25",
        issueDate: "01-09-2025",
      }),
    ).toEqual({ type: "detail-unavailable" });
  });
});

describe("walking the tail past the present month", () => {
  /**
   * A publisher whose months list nothing, with `dated` rows up to the
   * present month's end and `tail` rows after them: undated ones, in id order.
   */
  const stubTail = (dated: number, tail: readonly string[]): Seen[] => {
    const seen: Seen[] = [];
    const datedRows = Array.from({ length: dated }, (_, index) =>
      listingRow(String(100 + index), `KIO ${index + 1}/25`, "01-09-2025"),
    );
    const all = [...datedRows, ...tail];
    testFetchState.set(
      asFetchMock(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        seen.push({ url, body });
        if (url.endsWith("/Home/GetResults")) {
          const form = new URLSearchParams(body);
          const range = form.get("Dt");
          // Unfiltered: everything; from 1900: the dated rows; a month: none.
          let rows: readonly string[] = [];
          if (range === null) {
            rows = all;
          } else if (range.startsWith("01-01-1900")) {
            rows = datedRows;
          }
          const pageNumber = Number(form.get("Pg"));
          const last = Math.max(1, Math.ceil(rows.length / 10));
          const served = Math.min(pageNumber, last);
          return html(
            listingPage(
              rows.length,
              rows.slice((served - 1) * 10, served * 10),
            ),
          );
        }
        return url.includes("/Home/Details/")
          ? html(await fixtureText("pl-kio-detail-13694.html"))
          : html('<body style="max-width: 21cm;"><p>ok</p></body>');
      }),
    );
    return seen;
  };

  test("once the months are caught up, each parked cycle reads the tail and keeps its place", async () => {
    const parked = `${presentMonth()}:0+0`;
    stubTail(5, [
      listingRow("13694", "KIO 1090/20", "-"),
      listingRow("20846", "KIO 3766/24", "-"),
    ]);
    const first = await plKioAdapter.fetchPage(parked, {});
    expect(Result.isOk(first)).toBe(true);
    if (!Result.isOk(first)) {
      return;
    }
    expect(first.value.decisions.map((d) => d.sourceDocumentId)).toEqual([
      "13694",
      "20846",
    ]);
    expect(first.value.nextCursor).toBe(`${presentMonth()}:0+2`);

    // Nothing new: the cursor stands still and asks for no record.
    const quiet = stubTail(5, [
      listingRow("13694", "KIO 1090/20", "-"),
      listingRow("20846", "KIO 3766/24", "-"),
    ]);
    const idle = await plKioAdapter.fetchPage(`${presentMonth()}:0+2`, {});
    expect(Result.isOk(idle) && idle.value.nextCursor).toBe(
      `${presentMonth()}:0+2`,
    );
    expect(quiet.some(({ url }) => url.includes("/Home/Details/"))).toBe(false);

    // A dated arrival moves where the tail starts, not the place inside it;
    // an undated arrival appends and is read.
    stubTail(6, [
      listingRow("13694", "KIO 1090/20", "-"),
      listingRow("20846", "KIO 3766/24", "-"),
      listingRow("36100", "KIO 4001/26", "-"),
    ]);
    const next = await plKioAdapter.fetchPage(`${presentMonth()}:0+2`, {});
    expect(Result.isOk(next)).toBe(true);
    if (Result.isOk(next)) {
      expect(next.value.decisions.map((d) => d.sourceDocumentId)).toEqual([
        "36100",
      ]);
      expect(next.value.nextCursor).toBe(`${presentMonth()}:0+3`);
    }
  });
});

// ── Reconciliation and counts ────────────────────────────

describe("listing one issue date for reconciliation", () => {
  test.each([
    ["a protection script", protectionScript, {}],
    ["a login field", '<form><input type="password"></form>', {}],
    ["a refresh element", '<meta http-equiv="refresh" content="30">', {}],
  ] as const)(
    "a zero-result listing can carry %s",
    async (_, markup, headers) => {
      const seen = await stubPublisher({
        listingResponse: () =>
          new Response(`${markup}${listingPage(0, [])}`, {
            headers: { "Content-Type": "text/html", ...headers },
          }),
      });
      const page = await plKioAdapter.reconciliation.listSlicePage({
        slice: "2025-09-01",
        page: 0,
      });
      expect(page).toEqual({ items: [], totalPages: 0, publisherCount: 0 });
      expect(listingRequests(seen)).toHaveLength(1);
    },
  );

  test("a Retry-After header vetoes a zero so reconciliation records no count", async () => {
    const seen = await stubPublisher({
      listingResponse: () =>
        new Response(listingPage(0, []), { headers: { "Retry-After": "30" } }),
    });

    const error = await rejectionOf(
      plKioAdapter.reconciliation.listSlicePage({
        slice: "2025-09-01",
        page: 0,
      }),
    );
    expect(error).toMatchObject({
      stopKind: INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
      retryAfter: "30",
    });
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test("reconciliation refuses a zero total that contradicts a court count", async () => {
    const seen = await stubPublisher({
      listingResponse: () =>
        html('<input id="resultCounts" value="0,1,0,0,0">'),
    });

    const error = await rejectionOf(
      plKioAdapter.reconciliation.listSlicePage({
        slice: "2025-09-01",
        page: 0,
      }),
    );
    expect(error).toMatchObject({
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    });
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test("a Retry-After header accepts validated nonempty results", async () => {
    const seen = await stubPublisher({
      listingResponse: () =>
        new Response(
          listingPage(1, [listingRow("30308", "KIO 2845/25", "01-09-2025")]),
          {
            headers: { "Retry-After": "30" },
          },
        ),
    });

    const page = await plKioAdapter.reconciliation.listSlicePage({
      slice: "2025-09-01",
      page: 0,
    });
    expect(page.publisherCount).toBe(1);
    expect(page.items).toHaveLength(1);
    expect(listingRequests(seen)).toHaveLength(1);
  });

  test("pages come from the stated count, and a page past it lists nothing", async () => {
    const seen = await stubPublisher();
    // The stub keys its answer on the month; a day slice asks for one day.
    testFetchState.set(
      asFetchMock(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === "string" ? init.body : "";
        seen.push({ url, body });
        const pageNumber = new URLSearchParams(body).get("Pg");
        return html(
          await fixtureText(
            pageNumber === "1"
              ? "pl-kio-listing-2025-09-01-p1.html"
              : "pl-kio-listing-2025-09-01-p2.html",
          ),
        );
      }),
    );

    const walk = plKioAdapter.reconciliation;
    const first = await walk.listSlicePage({ slice: "2025-09-01", page: 0 });
    const past = await walk.listSlicePage({ slice: "2025-09-01", page: 2 });
    expect(first.totalPages).toBe(2);
    expect(first.items).toHaveLength(10);
    expect(first.items[0]?.identity).toEqual({
      type: "document",
      sourceDocumentId: "30306",
    });
    expect(past.items).toEqual([]);
    expect(listingRequests(seen).at(-2)?.get("Dt")).toBe(
      "01-09-2025 - 01-09-2025",
    );
  });

  test("the whole corpus's count is the listing's own", async () => {
    testFetchState.set(
      asFetchMock(async () =>
        html(await fixtureText("pl-kio-listing-undated-p1.html")),
      ),
    );
    expect(await plKioAdapter.getTotalCount(AbortSignal.timeout(5000))).toEqual(
      {
        type: "count",
        total: 35_720,
        basis: "publisher-stated",
      },
    );
  });
});

test("procurement metadata ignores excluded HTML in every label and value", async () => {
  const pageHtml = await fixtureText("pl-kio-detail-8247.html");
  const contaminated = pageHtml.replaceAll(
    "</label>",
    "<script>hidden-script</script><style>hidden-style</style></label>",
  );
  expect(contaminated).not.toBe(pageHtml);
  const expected = readPlKioDetail(pageHtml);
  expect(expected).not.toBeNull();
  expect(readPlKioDetail(contaminated)).toEqual(expected);
});

test.each(["script", "style"])(
  "procurement recovery retains the stored raw-text quarantine fingerprint for %s content",
  (tag) => {
    const cleanHtml = listingRow("30306", "KIO 2681/25", "01-09-2025");
    const contaminated = cleanHtml.replace(
      "KIO 2681/25",
      () => `KIO 2681/25<${tag}>hidden-content</${tag}>`,
    );
    expect(contaminated).not.toBe(cleanHtml);
    const item = readPlKioListing(listingPage(1, [contaminated]))?.rows.at(0);
    const cleanItem = readPlKioListing(listingPage(1, [cleanHtml]))?.rows.at(0);
    expect(item).toBeDefined();
    expect(cleanItem).toBeDefined();
    if (item === undefined || cleanItem === undefined) {
      return;
    }
    const canonical = plKioListingIdentity({ ...item, id: undefined });
    expect(canonical).toEqual(
      plKioListingIdentity({ ...cleanItem, id: undefined }),
    );
    const storedLegacyId = `uzp-quarantine:${hashContent(
      JSON.stringify({
        court: "Krajowa Izba Odwoławcza",
        documentType: "wyrok",
        signature: "KIO 2681/25hidden-content",
        issueDate: "01-09-2025",
      }),
    )}`;
    expect(canonical.type).toBe("document");
    if (canonical.type !== "document") {
      return;
    }
    expect(canonical).not.toEqual({
      type: "document",
      sourceDocumentId: storedLegacyId,
    });
    const recovered = built(
      assemblePlKioDecision({
        item,
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
    expect(recovered.sourceDocumentId).toBe("30306");
    expect(recovered.sourceDocumentIdRepairAliases).toContain(storedLegacyId);
    expect(recovered.sourceDocumentIdRepairAliases).toContain(
      canonical.sourceDocumentId,
    );
    const held = built(
      assemblePlKioDecision({
        item: { ...item, id: undefined },
        detailHtml: undefined,
        document: { type: "unavailable" },
      }),
    );
    expect(held.sourceDocumentId).not.toBe(storedLegacyId);
    expect(held.sourceDocumentIdRepairAliases).toBeUndefined();
  },
);
