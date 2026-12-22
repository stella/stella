import { panic, Result } from "better-result";
/**
 * What this adapter makes of the payloads rozhodnuti.justice.cz actually
 * serves.
 *
 * Driven from recorded captures rather than from objects written here: the
 * questions are what the publisher states and what the row keeps, and a
 * hand-built payload only ever states what its author already knew to look
 * for. The synthetic fixture in `case-law-enrolled-fixtures.ts` is the
 * complement — it fills every field so the conformance suites can exercise
 * every disposition, which no single real decision does.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { InvalidNumericTokenError } from "@stll/agent-input/numeric-token";
import {
  PUBLISHER_METADATA_CONFLICTS_KEY,
  publisherMetadataConflictsSchema,
} from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import { CZ_ECLI_COURTS } from "@stll/case-law-ingestion-core/ecli-court-codes";
import {
  decodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  assembleCzRegionalDecision,
  buildCzRegionalDecision,
  czRegionalAdapter,
  czRegionalCaseNumberOf,
  czRegionalEnvelopeWithChain,
  czRegionalListingIdentity,
  fetchCzRegionalAffectingDocs,
  inspectCzRegionalPublisherMetadata,
  isCzRegionalApiItem,
  listCzRegionalDayPage,
  readCzRegionalChain,
  readCzRegionalDocument,
} from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import type {
  CzRegionalApiItem,
  CzRegionalBuildResult,
} from "@/api/handlers/case-law/ingestion/adapters/cz-regional";
import { errorTag } from "@/api/lib/errors/error-tag";
import {
  isReadRefusal,
  isStoredReadUnavailable,
  READ_OUTCOME_METADATA_KEY,
} from "@/api/lib/errors/read-outcome";
import {
  AdapterFetchError,
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import type { UnpersistableDecisionField } from "@/api/lib/errors/tagged-errors";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import {
  faultedResponse,
  READ_FAULTS,
  READ_REFUSALS,
  type ReadFault,
  type ReadRefusalFault,
} from "@/api/tests/helpers/read-fault-drivers";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetchState = createTestFetch();

const FIXTURES = new URL("__fixtures__/", import.meta.url);

const readFixture = async (name: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(name, FIXTURES)).bytes()),
  );

/** The listing rows of a recorded day page. */
const listingItems = async (name: string): Promise<CzRegionalApiItem[]> => {
  const page = JSON.parse(await readFixture(name));
  const items = isRecord(page) ? page["items"] : undefined;
  return isUnknownArray(items)
    ? items.filter(isCzRegionalApiItem)
    : panic(`${name} holds no listing items`);
};

const itemByDocket = async (
  name: string,
  docket: string,
): Promise<CzRegionalApiItem> =>
  (await listingItems(name)).find(
    (candidate) => candidate.jednaciCislo === docket,
  ) ?? panic(`${name} lists no ${docket}`);

const LISTING = "cz-regional-listing.json.gz";
const MINISTRY_LISTING = "cz-regional-ministry-listing.json.gz";
const DISTRICT_DOCUMENT = "cz-regional-finaldoc-district.json.gz";
const APPELLATE_DOCUMENT = "cz-regional-finaldoc-appellate.json.gz";
const CHAIN = "cz-regional-chain.json.gz";

const DISTRICT_DOCKET = "18 C 130/2024-27";
const APPELLATE_DOCKET = "26 Co 43/2025-49";
/** The ministry's own administrative record, listed in the court feed. */
const MINISTRY_DOCKET = "0 OINS 9/2018";

/**
 * A recorded document with one metadata key replaced, for the two cases the
 * captures do not contain: this publisher's criminal order, and the ministry
 * record's court code on a payload the day page links.
 */
const documentWithMetadata = async (
  name: string,
  overrides: Record<string, unknown>,
): Promise<string> => {
  const payload = JSON.parse(await readFixture(name));
  const metadata = isRecord(payload) ? payload["metadata"] : undefined;
  return JSON.stringify({
    ...(isRecord(payload) ? payload : {}),
    metadata: { ...(isRecord(metadata) ? metadata : {}), ...overrides },
  });
};

/**
 * A document as the publisher serves it for a record no court decided: built
 * on a court's document, so it states no ECLI either.
 */
const ministryDocumentWith = async (
  overrides: Record<string, unknown>,
): Promise<string> =>
  JSON.stringify({
    ...JSON.parse(
      await documentWithMetadata(APPELLATE_DOCUMENT, {
        ecli: null,
        ...overrides,
      }),
    ),
    uuid: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
  });

type BuiltFrom = {
  listing: string;
  docket: string;
  document?: string | undefined;
  chain?: string | undefined;
};

/** The decision the adapter builds from recorded payloads, without I/O. */
const build = async ({
  listing,
  docket,
  document,
  chain,
}: BuiltFrom): Promise<IngestionResult> => {
  const built = assembleCzRegionalDecision({
    item: await itemByDocket(listing, docket),
    document:
      document === undefined
        ? null
        : readCzRegionalDocument(await readFixture(document)),
    chain:
      chain === undefined
        ? null
        : readCzRegionalChain(await readFixture(chain)),
  });
  return built.type === "built"
    ? built.decision
    : panic(`${docket} did not build: ${built.type}`);
};

describe("the stored payload is an envelope of every response read", () => {
  test("a crawled row keeps the listing row beside the document", async () => {
    const decision = await build({
      listing: LISTING,
      docket: APPELLATE_DOCKET,
      document: APPELLATE_DOCUMENT,
    });

    expect(decision.sourceRawContentType).toBe(
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    expect(Object.keys(parts ?? {}).toSorted()).toEqual([
      "document",
      "listing",
    ]);
    // The listing row is the only surface stating these in words, so the part
    // has to carry them verbatim rather than only in the fields read off it.
    expect(JSON.parse(parts?.["listing"] ?? "null")).toMatchObject({
      autor: "JUDr. Dana Mazáková",
      klicovaSlova: ["společné jmění manželů"],
      zminenaUstanoveni: ["§ 741 z. č. 89/2012 Sb."],
    });
  });

  test("a row without its document keeps the listing row alone", async () => {
    const decision = await build({
      listing: LISTING,
      docket: APPELLATE_DOCKET,
    });

    expect(
      Object.keys(decodeSourceRawEnvelope(decision.sourceRaw ?? "") ?? {}),
    ).toEqual(["listing"]);
    expect(decision.isListingOnly).toBe(true);
  });

  test("the chain pass adds its part to what is already stored", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });
    const parts = decodeSourceRawEnvelope(crawled.sourceRaw ?? "") ?? {};

    const reparsed = await czRegionalAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(
        czRegionalEnvelopeWithChain(parts, await readFixture(CHAIN)),
      ),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: crawled.caseNumber,
      sourceDocumentId: crawled.sourceDocumentId ?? null,
      language: crawled.language,
      court: crawled.court,
      ecli: crawled.ecli ?? null,
      decisionDate: crawled.decisionDate ?? null,
      decisionType: crawled.decisionType ?? null,
      sourceUrl: crawled.sourceUrl ?? null,
      documentUrl: crawled.documentUrl ?? null,
      metadata: crawled.metadata,
    });

    expect(reparsed?.type).toBe("parsed");
    const decision = reparsed?.type === "parsed" ? reparsed.result : crawled;
    expect(
      Object.keys(
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ?? {},
      ).toSorted(),
    ).toEqual(["chain", "document", "listing"]);
    // The affecting document's own id is the one thing the forward edge in
    // the other decision's payload never states.
    expect(
      Bun.deepEquals(decision.metadata["affectingDocs"], [
        {
          uuid: "e53d0e6b-949a-44b1-8224-5a3d63a27571",
          caseNumber: {
            senate: 26,
            registry: "Co",
            index: 43,
            year: 2025,
            pageNumber: 49,
          },
          courtCode: "KSHK",
          affectedDate: "2025-03-11",
          affectedTypes: ["CONFIRM"],
        },
      ]),
    ).toBe(true);
  });

  test("exact recovery preserves retained chain metadata with fresh document bytes", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
      chain: CHAIN,
    });
    const recover = czRegionalAdapter.buildStoredDocument;
    if (recover === undefined) {
      panic("Regional stored-document constructor required");
    }
    testFetchState.set(
      asFetchMock(
        async () =>
          new Response(await readFixture(DISTRICT_DOCUMENT), {
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    try {
      const recovered = await recover({
        reference: DISTRICT_DOCKET,
        signal: AbortSignal.timeout(5000),
        stored: {
          raw: new TextEncoder().encode(crawled.sourceRaw),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          caseNumber: crawled.caseNumber,
          sourceDocumentId: crawled.sourceDocumentId ?? null,
          language: crawled.language,
          court: crawled.court,
          ecli: crawled.ecli ?? null,
          decisionDate: crawled.decisionDate ?? null,
          decisionType: crawled.decisionType ?? null,
          sourceUrl: crawled.sourceUrl ?? null,
          documentUrl: crawled.documentUrl ?? null,
          metadata: crawled.metadata,
        },
      });
      expect(recovered.type).toBe("built");
      if (recovered.type === "built") {
        expect(recovered.decision.metadata["affectingDocs"]).toEqual(
          crawled.metadata["affectingDocs"],
        );
        expect(
          decodeSourceRawEnvelope(recovered.decision.sourceRaw ?? "")?.[
            "chain"
          ],
        ).toBe(decodeSourceRawEnvelope(crawled.sourceRaw ?? "")?.["chain"]);
      }
    } finally {
      testFetchState.restore();
    }
  });

  test("a payload stored before the envelope is reported, not guessed at", async () => {
    // What every row written by the previous adapter holds: the document
    // payload alone, under the publisher's own media type. The listing row
    // that keyed it was never kept, so it cannot be rebuilt.
    const rejected = await czRegionalAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(await readFixture(DISTRICT_DOCUMENT)),
      contentType: "application/json",
      caseNumber: "18 C 130/2024",
      sourceDocumentId: "e21716f9-8855-4a85-a7e6-9af23622661b",
      language: "cs",
      court: "Okresní soud v Hradci Králové",
      ecli: null,
      decisionDate: null,
      decisionType: null,
      sourceUrl: null,
      documentUrl: null,
      metadata: {},
    });

    expect(rejected).toMatchObject({
      type: "rejected",
      rejection: "unsupported-content",
    });
  });
});

/** A row written by the previous adapter: the document payload alone. */
const documentOnlyRow = (
  decision: IngestionResult,
  documentRaw: string,
): StoredRawReparseInput => ({
  raw: new TextEncoder().encode(documentRaw),
  contentType: "application/json",
  caseNumber: decision.caseNumber,
  sourceDocumentId: decision.sourceDocumentId ?? null,
  language: decision.language,
  court: decision.court,
  ecli: decision.ecli ?? null,
  decisionDate: decision.decisionDate ?? null,
  decisionType: decision.decisionType ?? null,
  sourceUrl: decision.sourceUrl ?? null,
  documentUrl: decision.documentUrl ?? null,
  metadata: {},
});

const recapture = czRegionalAdapter.reconciliation.recapture;

describe("a document-only row is recaptured from its day listing", () => {
  test("the recaptured row is the row a crawl stores, and replays to it", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });
    const stored = documentOnlyRow(
      crawled,
      await readFixture(DISTRICT_DOCUMENT),
    );

    const recaptured = recapture.recaptureStoredRaw({
      listingPayload: await itemByDocket(LISTING, DISTRICT_DOCKET),
      stored,
    });

    expect(recaptured).toEqual({
      type: "recaptured",
      raw: crawled.sourceRaw ?? panic("crawl stored no envelope"),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
    const raw =
      recaptured.type === "recaptured" ? recaptured.raw : panic("unreachable");
    const replayed = await czRegionalAdapter.reparseStoredRaw?.({
      ...stored,
      raw: new TextEncoder().encode(raw),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
    expect(replayed).toEqual({ type: "parsed", result: crawled });
  });

  test("the row is looked up on its publication day", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });

    expect(
      recapture.lookupOf(
        documentOnlyRow(crawled, await readFixture(DISTRICT_DOCUMENT)),
      ),
    ).toBe("2025-06-11");
    expect(
      recapture.lookupOf({
        ...documentOnlyRow(crawled, await readFixture(DISTRICT_DOCUMENT)),
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      }),
    ).toBeNull();
  });

  test("a listing row for another decision is reported, not merged", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });
    const stored = documentOnlyRow(
      crawled,
      await readFixture(DISTRICT_DOCUMENT),
    );

    expect(
      recapture.recaptureStoredRaw({
        listingPayload: await itemByDocket(LISTING, APPELLATE_DOCKET),
        stored,
      }),
    ).toMatchObject({ type: "identity-mismatch" });
    // The listing names the row, but the held document is another decision.
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: await itemByDocket(LISTING, DISTRICT_DOCKET),
        stored: {
          ...stored,
          raw: new TextEncoder().encode(await readFixture(APPELLATE_DOCUMENT)),
        },
      }),
    ).toMatchObject({ type: "identity-mismatch" });
  });

  test("a row stored without its id is found and recaptured by the held document's id", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });
    const stored = {
      ...documentOnlyRow(crawled, await readFixture(DISTRICT_DOCUMENT)),
      sourceDocumentId: null,
    };
    const listed = await itemByDocket(LISTING, DISTRICT_DOCKET);

    expect(
      recapture.matchesStored(
        { identity: czRegionalListingIdentity(listed), payload: listed },
        stored,
      ),
    ).toBe(true);
    expect(
      recapture.recaptureStoredRaw({ listingPayload: listed, stored }),
    ).toEqual({
      type: "recaptured",
      raw: crawled.sourceRaw ?? panic("crawl stored no envelope"),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
  });

  test("nothing short of the held document's own id proves the listed item is it", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });
    const documentRaw = await readFixture(DISTRICT_DOCUMENT);
    const heldId = '"uuid":"e21716f9-8855-4a85-a7e6-9af23622661b"';
    expect(documentRaw).toContain(heldId);
    const listed = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const stored = documentOnlyRow(crawled, documentRaw);
    const unidentified = documentOnlyRow(
      crawled,
      documentRaw.replace(heldId, '"uuid":null'),
    );

    // The row's id and the docket agree, but the bytes state no id.
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: listed,
        stored: unidentified,
      }),
    ).toMatchObject({ type: "not-recapturable" });
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: listed,
        stored: { ...unidentified, sourceDocumentId: null },
      }),
    ).toMatchObject({ type: "not-recapturable" });
    // The docket agrees, but the listed item links no document.
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: { ...listed, odkaz: null },
        stored,
      }),
    ).toMatchObject({ type: "not-recapturable" });
    // The row's own id names another document than the one it holds.
    expect(
      recapture.recaptureStoredRaw({
        listingPayload: listed,
        stored: {
          ...stored,
          sourceDocumentId: "00000000-0000-4000-8000-000000000000",
        },
      }),
    ).toMatchObject({ type: "identity-mismatch" });
  });

  test("a row that already keeps its listing row is not recaptured", async () => {
    const crawled = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });

    expect(
      recapture.recaptureStoredRaw({
        listingPayload: await itemByDocket(LISTING, DISTRICT_DOCKET),
        stored: {
          ...documentOnlyRow(crawled, crawled.sourceRaw ?? ""),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        },
      }),
    ).toMatchObject({ type: "not-recapturable" });
  });
});

describe("the docket keeps the court's registry spelling", () => {
  test("the registry is spelled as the row's own ECLI spells it", () => {
    // The listing prints "14 CO 25/2022-60"; the court's ECLI "14.Co.25.2022".
    expect(
      czRegionalCaseNumberOf({
        jednaciCislo: "14 CO 25/2022-60",
        ecli: "ECLI:CZ:KSBR:2023:14.Co.25.2022.1",
      }),
    ).toEqual({ caseNumber: "14 Co 25/2022", sheetNumber: "60" });
    expect(
      czRegionalCaseNumberOf({
        jednaciCislo: "16 CO 179/2022-123",
        ecli: "ECLI:CZ:KSOS:2022:16.Co.179.2022.1",
      }).caseNumber,
    ).toBe("16 Co 179/2022");
  });

  test("an ECLI of another docket, or none, leaves the docket as printed", () => {
    expect(
      czRegionalCaseNumberOf({
        jednaciCislo: "14 CO 25/2022-60",
        ecli: "ECLI:CZ:KSBR:2023:14.Co.26.2022.1",
      }).caseNumber,
    ).toBe("14 CO 25/2022");
    expect(
      czRegionalCaseNumberOf({ jednaciCislo: "12 C 157/2022-45", ecli: null })
        .caseNumber,
    ).toBe("12 C 157/2022");
  });

  test("the listing identity keys the row by the docket it is stored under", () => {
    const raw = {
      jednaciCislo: "14 CO 25/2022-60",
      soud: "Krajský soud v Brně",
      ecli: "ECLI:CZ:KSBR:2023:14.Co.25.2022.1",
    };
    expect(czRegionalListingIdentity(raw)).toMatchObject({
      type: "case-number",
      caseNumber: "14 Co 25/2022",
    });
  });
});

describe("what the publisher states reaches the row", () => {
  test("the document's structured metadata is stored beside the listing's", async () => {
    const decision = await build({
      listing: LISTING,
      docket: APPELLATE_DOCKET,
      document: APPELLATE_DOCUMENT,
    });

    expect(decision.caseNumber === "26 Co 43/2025").toBe(true);
    expect(decision.sheetNumber === "49").toBe(true);
    expect(decision.ecli === "ECLI:CZ:KSHK:2025:26.Co.43.2025.1").toBe(true);
    expect(decision.decisionDate).toBe("2025-03-11");
    expect(decision.sourceDocumentId).toBe(
      "e53d0e6b-949a-44b1-8224-5a3d63a27571",
    );
    expect(decision.metadata).toMatchObject({
      courtCode: "KSHK",
      caseNumberParts: {
        senate: 26,
        registry: "Co",
        index: 43,
        year: 2025,
        pageNumber: 49,
      },
      caseResultType: ["POTVRZENI"],
      publishedDate: "2025-06-11",
      decisionTypeRaw: "JUDGEMENT",
    });
  });

  test("the judge the document names is the row's rapporteur", async () => {
    const decision = await build({
      listing: LISTING,
      docket: APPELLATE_DOCKET,
      document: APPELLATE_DOCUMENT,
    });

    expect(
      Bun.deepEquals(decision.judges, [
        { role: "rapporteur", nameAsPrinted: "Dana Mazáková" },
      ]),
    ).toBe(true);
    // How that one judge sat is the court's own word for it and stays on the
    // verbatim blob rather than becoming a role of its own.
    expect(decision.metadata["solver"]).toMatchObject({
      function: "předsedkyně senátu",
    });
  });

  test("the listing's judge stands in where no document was read", async () => {
    const decision = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
    });

    expect(
      Bun.deepEquals(decision.judges, [
        { role: "rapporteur", nameAsPrinted: "Eva Tabetová" },
      ]),
    ).toBe(true);
  });

  test("the publisher's procedural edges retain their dockets outside citation recall", async () => {
    const decision = await build({
      listing: LISTING,
      docket: APPELLATE_DOCKET,
      document: APPELLATE_DOCUMENT,
    });

    expect(
      Bun.deepEquals(decision.metadata["relatedCaseNumbers"], [
        "18 C 130/2024",
      ]),
    ).toBe(true);
    expect(decision.publisherCitedCases).toBeUndefined();
    expect(decision.metadata["affectedDocs"]).toMatchObject([
      { courtCode: "OSHK", affectedTypes: ["CONFIRM"] },
    ]);
  });

  test("the document's anonymization spans survive into the AST", async () => {
    const decision = await build({
      listing: LISTING,
      docket: DISTRICT_DOCKET,
      document: DISTRICT_DOCUMENT,
    });

    const flattened = JSON.stringify(decision.documentAst);
    expect(flattened).toContain('"anonymized":true');
  });
});

describe("a text run with deeply nested markup", () => {
  // Deeper than any recursive tree walk reaches: the validator reads the
  // reference text iteratively, so the structured parse holds.
  const NESTING = 20_000;
  const nestedText = `${"<span>".repeat(NESTING)}Soud rozhodl${"</span>".repeat(NESTING)}`;

  test("keeps the structured document and reports no parse failure", async () => {
    const verdict = [
      {
        texts: [{ text: nestedText, anonStyle: "NONE" }],
        styleLocalId: 1,
        tableCellInfo: null,
      },
    ];
    const payload: unknown = JSON.parse(await readFixture(DISTRICT_DOCUMENT));
    const document = readCzRegionalDocument(
      JSON.stringify({ ...(isRecord(payload) ? payload : {}), verdict }),
    );
    expect(document.parsed).not.toBeNull();

    const logs = installRecordingLogger();
    try {
      const built = assembleCzRegionalDecision({
        item: await itemByDocket(LISTING, DISTRICT_DOCKET),
        document,
        chain: null,
      });

      expect(built.type).toBe("built");
      // The verdict heading is synthesized by the structured parse only; the
      // plain-text fallback carries no headings.
      expect(
        JSON.stringify(
          built.type === "built" ? built.decision.documentAst : null,
        ),
      ).toContain("takto:");
      expect(
        logs
          .at("ERROR")
          .filter(
            (record) =>
              record.message === "case_law.ingestion.document_parse_failed",
          ),
      ).toEqual([]);
    } finally {
      logs.restore();
    }
  });
});

describe("Word's non-breaking hyphen in the document text", () => {
  test("is read as a hyphen and the decision text is accepted", async () => {
    const payload: unknown = JSON.parse(await readFixture(DISTRICT_DOCUMENT));
    const record = isRecord(payload) ? payload : {};
    const hyphenated = `není${String.fromCodePoint(0x1e)}li`;
    const document = readCzRegionalDocument(
      JSON.stringify({
        ...record,
        justification: [
          {
            texts: [
              { text: `Návrh, ${hyphenated} doložen.`, anonStyle: "NONE" },
            ],
            styleLocalId: 1,
            tableCellInfo: null,
          },
        ],
        justificationText: `Návrh, ${hyphenated} doložen.`,
      }),
    );

    const built = assembleCzRegionalDecision({
      item: await itemByDocket(LISTING, DISTRICT_DOCKET),
      document,
      chain: null,
    });
    const decision =
      built.type === "built" ? built.decision : panic(built.type);

    expect(decision.plainTextOutcome.type).toBe("accepted");
    expect(decision.fulltext).toContain("není\u2011li");
  });
});

describe("records no court decided are excluded on their document's word", () => {
  const ministryDocument = async (courtCode: unknown) =>
    readCzRegionalDocument(await ministryDocumentWith({ courtCode }));

  test("the listing row is keyed on its document, which alone decides", async () => {
    const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);

    // The publisher states the court as "not entered" and the identifier as
    // its own ministry reference, which is not an ECLI.
    expect(item.soud).toBe("(nezadán)");
    expect(item.ecli).not.toMatch(/^ECLI:/u);

    expect(czRegionalListingIdentity(item)).toEqual({
      type: "document",
      sourceDocumentId: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
    });
    // Nothing is guessed before the document is read.
    expect(
      assembleCzRegionalDecision({ item, document: null, chain: null }),
    ).toEqual({ type: "court-unread", httpStatus: null });
    for (const [courtCode, evidence] of [
      ["NONE", "court_code_none"],
      [" NONE ", "court_code_none"],
      [null, "court_code_absent"],
      [undefined, "court_code_absent"],
      ["", "court_code_absent"],
    ] as const) {
      expect(
        assembleCzRegionalDecision({
          item,
          document: await ministryDocument(courtCode),
          chain: null,
        }),
      ).toEqual({
        type: "excluded",
        identityKey: "document:71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
        reason: "non_court_listing",
        evidence,
      });
    }
  });

  test("a row whose document names a court is that court's decision", async () => {
    const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    const built = assembleCzRegionalDecision({
      item,
      document: await ministryDocument("KSHK"),
      chain: null,
    });
    expect(built.type).toBe("built");
    expect(built.type === "built" && String(built.decision.court)).toBe(
      "Krajský soud v Hradci Králové",
    );
    expect(
      built.type === "built" ? built.decision.metadata : undefined,
    ).toMatchObject({ court: "Krajský soud v Hradci Králové" });
  });

  test("a court code the list does not know is quarantined with that code, never stored as a court", async () => {
    const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    const logs = installRecordingLogger();
    try {
      const built = assembleCzRegionalDecision({
        item,
        document: await ministryDocument("ZZZZ"),
        chain: null,
      });
      expect(built).toEqual({
        type: "unkeyable",
        evidence: { kind: "court_code_unknown", courtCode: "ZZZZ" },
      });
      expect(
        logs
          .at("ERROR")
          .filter(
            (record) =>
              record.message ===
              "case_law.ingestion.cz_ecli_court_code_unknown",
          )
          .map((record) => record.attributes?.["code"]),
      ).toEqual(["ZZZZ"]);
    } finally {
      logs.restore();
    }
  });

  test.each([7, "KS HK", "K".repeat(17)])(
    "a court code that is no short token (%p) is refused, never excluded or recorded",
    async (courtCode) => {
      const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
      const document = await ministryDocument(courtCode);
      expect(() =>
        assembleCzRegionalDecision({ item, document, chain: null }),
      ).toThrow(UnpersistableDecisionFieldError);
    },
  );

  test("a row with an ECLI but no court is a court decision, never excluded", async () => {
    const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    expect(
      czRegionalListingIdentity({
        ...item,
        ecli: "ECLI:CZ:KSPH:2025:31.CM.8.2024.1",
      }),
    ).toEqual({ type: "unidentifiable" });
  });

  /** A day listing the ministry row beside a court's, and what its document answers. */
  const crawlMinistryDay = async (answer: () => Response) => {
    const ministry = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    const court = await itemByDocket(LISTING, APPELLATE_DOCKET);
    const requested: string[] = [];
    const document = await readFixture(APPELLATE_DOCUMENT);
    testFetchState.set(
      asFetchMock(async (input: string) => {
        requested.push(input);
        if (input === ministry.odkaz) {
          return answer();
        }
        return new Response(
          input === court.odkaz
            ? document
            : JSON.stringify({ items: [ministry, court], totalPages: 1 }),
        );
      }),
    );
    try {
      const page = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {})
      ).unwrap();
      return { page, ministry, requested };
    } finally {
      testFetchState.restore();
    }
  };

  test("the crawl excludes it after one document read, with what it stated", async () => {
    const none = await ministryDocumentWith({ courtCode: "NONE" });
    const { page, ministry, requested } = await crawlMinistryDay(
      () => new Response(none),
    );

    expect(page.excludedItems).toEqual([
      {
        identityKey: "document:71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
        slice: "2025-06-11",
        payload: ministry,
        reason: "non_court_listing",
        evidence: "court_code_none",
      },
    ]);
    expect(page.itemBuildFailures).toEqual([]);
    expect(page.decisions.map(({ caseNumber }) => String(caseNumber))).toEqual([
      "26 Co 43/2025",
    ]);
    expect(requested.filter((input) => input === ministry.odkaz)).toHaveLength(
      1,
    );
  });

  test("the crawl stores it as the court's decision its document names", async () => {
    // Its own document: the stored row is keyed on the document's id.
    const named = JSON.stringify({
      ...JSON.parse(
        await documentWithMetadata(APPELLATE_DOCUMENT, { courtCode: "KSHK" }),
      ),
      uuid: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
    });
    const { page } = await crawlMinistryDay(() => new Response(named));

    expect(page.excludedItems).toBeUndefined();
    expect(page.itemBuildFailures).toEqual([]);
    expect(
      page.decisions.map(({ court, sourceDocumentId }) => [
        String(court),
        sourceDocumentId,
      ]),
    ).toContainEqual([
      "Krajský soud v Hradci Králové",
      "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
    ]);
  });

  test.each([
    { metadata: {} },
    { uuid: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4", metadata: {} },
    {
      uuid: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
      metadata: {},
      verdictText: "Decision",
    },
    { uuid: "another-document", metadata: { courtCode: "NONE" } },
  ])("an inconclusive 200 response %j leaves the day owed", async (body) => {
    const { page } = await crawlMinistryDay(() => Response.json(body));
    expect(page.excludedItems).toBeUndefined();
    expect(page.itemBuildFailures).toEqual([
      {
        kind: "read_failed",
        reference: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
        httpStatus: null,
        rewalk: { fromSlice: "2025-06-11", toSlice: "2025-06-11" },
      },
    ]);
  });

  test("a document read that fails holds the row, and never excludes it", async () => {
    const { page } = await crawlMinistryDay(
      () => new Response("unavailable", { status: 503 }),
    );

    expect(page.excludedItems).toBeUndefined();
    expect(page.unreadItems).toBeUndefined();
    // No row is stored with a court nothing named: the page holds for it,
    // then its day is owed to the walk.
    expect(page.itemBuildFailures).toEqual([
      {
        kind: "read_failed",
        reference: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
        httpStatus: 503,
        rewalk: { fromSlice: "2025-06-11", toSlice: "2025-06-11" },
      },
    ]);
    expect(page.decisions.map(({ caseNumber }) => String(caseNumber))).toEqual([
      "26 Co 43/2025",
    ]);
  });

  test("a document read and refused is reported as that refusal", async () => {
    const refused = await documentWithMetadata(APPELLATE_DOCUMENT, {
      courtCode: 7,
    });
    const { page } = await crawlMinistryDay(() => new Response(refused));

    expect(page.excludedItems).toBeUndefined();
    expect(page.itemBuildFailures).toEqual([
      {
        kind: "build_failed",
        reference: "71b92d91-2b8f-4011-aeb3-2757f9cad2a4",
      },
    ]);
  });

  test("a walk lists it by its document unread; its build reads it once and decides", async () => {
    const ministry = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    const sourceDocumentId = "71b92d91-2b8f-4011-aeb3-2757f9cad2a4";
    const requested: string[] = [];
    const serving = (answer: () => Response) => {
      requested.length = 0;
      testFetchState.set(
        asFetchMock(async (input: string) => {
          requested.push(input);
          return input === ministry.odkaz
            ? answer()
            : new Response(
                JSON.stringify({ items: [ministry], totalPages: 1 }),
              );
        }),
      );
    };
    const answering = async (
      courtCode: unknown,
      ecli: string | null = null,
    ) => {
      const body = await ministryDocumentWith({ courtCode, ecli });
      return () => new Response(body);
    };
    const buildAnswering = async (answer: () => Response) => {
      serving(answer);
      try {
        return await czRegionalAdapter.reconciliation.buildDecision(ministry);
      } finally {
        testFetchState.restore();
      }
    };

    serving(await answering("NONE"));
    try {
      const page = await czRegionalAdapter.reconciliation.listSlicePage({
        slice: "2025-06-11",
        page: 0,
      });
      expect(page.items.map(({ identity }) => identity)).toEqual([
        { type: "document", sourceDocumentId },
      ]);
      expect(requested).not.toContain(ministry.odkaz);
    } finally {
      testFetchState.restore();
    }

    expect(await buildAnswering(await answering("NONE"))).toEqual({
      type: "excluded",
      reason: "non_court_listing",
      evidence: "court_code_none",
    });
    expect(requested.filter((input) => input === ministry.odkaz)).toHaveLength(
      1,
    );
    expect(await buildAnswering(await answering(null))).toEqual({
      type: "excluded",
      reason: "non_court_listing",
      evidence: "court_code_absent",
    });
    expect(await buildAnswering(await answering("ZZZZ"))).toEqual({
      type: "unkeyable",
      evidence: { kind: "court_code_unknown", courtCode: "ZZZZ" },
    });
    // A document that states an ECLI is a court's decision, whatever its
    // code says: decided by the court the ECLI names, never excluded.
    for (const code of ["NONE", null, "KSPH"]) {
      const named = await buildAnswering(
        await answering(code, "ECLI:CZ:KSHK:2025:26.Co.43.2025.1"),
      );
      expect(named).toMatchObject({
        type: "built",
        decision: { court: CZ_ECLI_COURTS.KSHK },
      });
      expect(
        await buildAnswering(
          await answering(code, "ECLI:CZ:ZZZZ:2025:26.Co.43.2025.1"),
        ),
      ).toEqual({
        type: "unkeyable",
        evidence: { kind: "court_code_unknown", courtCode: "ZZZZ" },
      });
    }
    // A read that did not answer is parked for the retry schedule.
    expect(
      await buildAnswering(() => new Response("unavailable", { status: 503 })),
    ).toEqual({ type: "detail-unavailable" });
  });

  test("a row with no decision identity is no upstream outage", async () => {
    const court = await itemByDocket(LISTING, APPELLATE_DOCKET);
    const unkeyable = { ...court, soud: "" };
    testFetchState.set(
      asFetchMock(
        async () =>
          new Response(JSON.stringify({ items: [unkeyable], totalPages: 1 })),
      ),
    );
    const logs = installRecordingLogger();
    try {
      const page = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {})
      ).unwrap();

      expect(page.itemBuildFailures).toEqual([
        {
          kind: "unkeyable",
          reference: "e53d0e6b-949a-44b1-8224-5a3d63a27571",
        },
      ]);
      expect(
        logs
          .at("WARN")
          .filter(
            (record) =>
              record.message === "case_law.ingestion.item_build_failed",
          )
          .map((record) => ({
            errorType: record.attributes?.["error.type"],
            reason: record.attributes?.["failure.reason"],
            grade: record.attributes?.["failure.grade"],
          })),
      ).toEqual([
        {
          errorType: "ListingItemError",
          reason: "publisher_record_unusable",
          grade: "anticipated",
        },
      ]);
    } finally {
      logs.restore();
      testFetchState.restore();
    }
  });

  test("a document stating no court code is refused too", async () => {
    const built = assembleCzRegionalDecision({
      item: await itemByDocket(LISTING, APPELLATE_DOCKET),
      document: readCzRegionalDocument(
        await documentWithMetadata(APPELLATE_DOCUMENT, { courtCode: "NONE" }),
      ),
      chain: null,
    });

    expect(built.type).toBe("unkeyable");
  });
});

describe("the decision type is the publisher's enum in the local language", () => {
  test("the criminal order the API answers to is mapped", async () => {
    const built = assembleCzRegionalDecision({
      item: await itemByDocket(LISTING, APPELLATE_DOCKET),
      document: readCzRegionalDocument(
        await documentWithMetadata(APPELLATE_DOCUMENT, { type: "ORDER_T" }),
      ),
      chain: null,
    });

    expect(
      built.type === "built" && built.decision.decisionType?.toString(),
    ).toBe("trestní příkaz");
    // The synthesized heading is keyed on the same local word, so a type the
    // map missed would leave the document without its own title.
    expect(
      JSON.stringify(
        built.type === "built" ? built.decision.documentAst : null,
      ),
    ).toContain("TRESTNÍ PŘÍKAZ");
  });

  const storedType = async (type: string) => {
    const built = assembleCzRegionalDecision({
      item: await itemByDocket(LISTING, APPELLATE_DOCKET),
      document: readCzRegionalDocument(
        await documentWithMetadata(APPELLATE_DOCUMENT, { type }),
      ),
      chain: null,
    });
    return built.type === "built" ? built.decision.decisionType : "unbuilt";
  };

  // The API spells the ministry's members both ways; production holds
  // `ministery_of_justice_order` and `ministry_of_justice_resolution` alike.
  test("every Ministry of Justice member, in either spelling, is stored in Czech", async () => {
    for (const [instrument, czech] of [
      ["DECISION", "rozhodnutí ministerstva spravedlnosti"],
      ["ORDER", "příkaz ministerstva spravedlnosti"],
      ["RESOLUTION", "usnesení ministerstva spravedlnosti"],
    ] as const) {
      for (const spelling of ["MINISTRY", "MINISTERY"]) {
        expect(await storedType(`${spelling}_OF_JUSTICE_${instrument}`)).toBe(
          czech,
        );
      }
    }
  });

  test("the API's not-stated member stores no type rather than the word none", async () => {
    expect(await storedType("NONE")).toBeUndefined();
    expect(await storedType("JUDGEMENT")).toBe("rozsudek");
  });
});

/**
 * The document payload's metadata is validated only as a record, and the
 * publisher sends `null` for a key it leaves empty. The three keys a row is
 * built from are read at the boundary: `null` is no value, and any other shape
 * is refused as the field it is rather than left to a bare `TypeError`.
 */
describe("document metadata the publisher sends null or reshaped", () => {
  const assembleWith = async (
    overrides: Record<string, unknown>,
  ): Promise<CzRegionalBuildResult> =>
    assembleCzRegionalDecision({
      item: await itemByDocket(LISTING, APPELLATE_DOCKET),
      document: readCzRegionalDocument(
        await documentWithMetadata(APPELLATE_DOCUMENT, overrides),
      ),
      chain: null,
    });

  const builtWith = async (
    overrides: Record<string, unknown>,
  ): Promise<IngestionResult> => {
    const built = await assembleWith(overrides);
    return built.type === "built"
      ? built.decision
      : panic(`did not build: ${built.type}`);
  };

  const expectRefusedAs = async (
    overrides: Record<string, unknown>,
    field: UnpersistableDecisionField,
  ): Promise<void> => {
    const thrown = await rejectionOf(assembleWith(overrides));
    expect(thrown).toBeInstanceOf(UnpersistableDecisionFieldError);
    expect(errorTag(thrown)).toBe("UnpersistableDecisionFieldError");
    expect(
      thrown instanceof UnpersistableDecisionFieldError
        ? thrown.field
        : undefined,
    ).toBe(field);
  };

  test.each([
    ["first", { firstName: null, lastName: "Mazáková" }, "Mazáková"],
    ["last", { firstName: "Dana", lastName: null }, "Dana"],
  ])(
    "a solver with a null %s name keeps the part it states",
    async (_part, solver, printed) => {
      const decision = await builtWith({ solver });

      expect(
        Bun.deepEquals(decision.judges, [
          { role: "rapporteur", nameAsPrinted: printed },
        ]),
      ).toBe(true);
    },
  );

  test("a solver with no name part names no judge", async () => {
    const decision = await builtWith({
      solver: { firstName: null, lastName: null },
    });

    expect(decision.judges).toBeUndefined();
  });

  test.each([
    ["a number", 7],
    ["a list", ["Dana", "Mazáková"]],
    ["a record with a non-string name", { firstName: 7, lastName: "M" }],
  ])(
    "a solver sent as %s is refused as a judge name",
    async (_shape, solver) => {
      await expectRefusedAs(
        { solver },
        UNPERSISTABLE_DECISION_FIELDS.JUDGE_NAME,
      );
    },
  );

  test("null affectedDocs states no cited cases", async () => {
    const decision = await builtWith({ affectedDocs: null });

    expect(decision.publisherCitedCases).toBeUndefined();
  });

  test.each([
    ["an object", { caseNumber: { senate: 18 } }],
    ["a list holding null", [null]],
    ["a list holding a string", ["18 C 130/2024"]],
  ])(
    "affectedDocs sent as %s is refused as publisher citations",
    async (_shape, affectedDocs) => {
      await expectRefusedAs(
        { affectedDocs },
        UNPERSISTABLE_DECISION_FIELDS.PUBLISHER_CITATIONS,
      );
    },
  );

  test("a relation with a null case number cites nothing", async () => {
    const decision = await builtWith({
      affectedDocs: [{ caseNumber: null, courtCode: "OSHK" }],
    });

    expect(decision.publisherCitedCases).toBeUndefined();
  });

  test.each([
    ["a partial docket", { senate: 18 }],
    ["a string", "18 C 130/2024"],
  ])(
    "a relation case number sent as %s is refused as publisher citations",
    async (_shape, caseNumber) => {
      await expectRefusedAs(
        { affectedDocs: [{ caseNumber, courtCode: "OSHK" }] },
        UNPERSISTABLE_DECISION_FIELDS.PUBLISHER_CITATIONS,
      );
    },
  );

  test("a null court code is a court's document", async () => {
    const built = await assembleWith({ courtCode: null });

    expect(built.type).toBe("built");
  });

  test.each([
    ["a number", 7],
    ["an object", { code: "NONE" }],
  ])(
    "a court code sent as %s is refused as a court code",
    async (_shape, courtCode) => {
      await expectRefusedAs(
        { courtCode },
        UNPERSISTABLE_DECISION_FIELDS.COURT_CODE,
      );
    },
  );
});

describe("the crawl keeps a refused row as its listing", () => {
  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  for (const fixture of [
    { name: "HTML challenge", body: "<html><form><input></form></html>" },
    { name: "empty JSON", body: "{}" },
    { name: "missing items field", body: '{"totalPages":0}' },
    { name: "truncated JSON", body: '{"items":[' },
    { name: "empty bytes", body: "" },
  ]) {
    test(`rejects a 200 ${fixture.name} listing with its typed page failure`, async () => {
      testFetchState.set(asFetchMock(async () => new Response(fixture.body)));
      const result = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(PublisherPageError);
      }
    });
    test(`isolates a 200 ${fixture.name} document beside a valid item`, async () => {
      const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
      const appellate = await itemByDocket(LISTING, APPELLATE_DOCKET);
      const listing = JSON.stringify({
        items: [district, appellate],
        totalPages: 2,
        pageNumber: 0,
      });
      const validDocument = await readFixture(APPELLATE_DOCUMENT);
      testFetchState.set(
        asFetchMock(async (input: string) => {
          if (input === district.odkaz) {
            return new Response(fixture.body);
          }
          return new Response(
            input === appellate.odkaz ? validDocument : listing,
          );
        }),
      );
      const page = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {})
      ).unwrap();
      // The unread row goes to the pipeline, which holds the page for it.
      expect(page.itemBuildFailures).toEqual([]);
      expect(
        page.unreadItems?.map(({ listing: unread, outcome }) => ({
          caseNumber: String(unread.caseNumber),
          isListingOnly: unread.isListingOnly,
          outcome: outcome.type,
        })),
      ).toEqual([
        {
          caseNumber: "18 C 130/2024",
          isListingOnly: true,
          outcome: "unavailable",
        },
      ]);
      expect(
        Bun.deepEquals(
          page.decisions.map(({ caseNumber, isListingOnly }) => ({
            caseNumber,
            isListingOnly,
          })),
          [{ caseNumber: "26 Co 43/2025", isListingOnly: undefined }],
        ),
      ).toBe(true);
      expect(page.nextCursor).toBe("2025-06-11:1");
    });
  }
  test("accepts a small valid empty listing", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response('{"items":[],"totalPages":0}')),
    );
    const result = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
    expect(result.unwrap().decisions).toEqual([]);
  });
  test("listing pagination requires a stated total page count", async () => {
    testFetchState.set(asFetchMock(async () => new Response('{"items":[]}')));
    const result = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(PublisherPageError);
    }
    const rejection: unknown = await rejectionOf(
      czRegionalAdapter.reconciliation.listSlicePage({
        slice: "2025-06-11",
        page: 0,
      }),
    );
    expect(rejection).toBeInstanceOf(PublisherPageError);
  });

  test.each([
    { autor: 7 },
    { autor: { value: "publisher value" } },
    { autor: [7] },
    { predmetRizeni: { value: "publisher value" } },
    { datumVydani: 7 },
    { klicovaSlova: [7] },
    { zminenaUstanoveni: "publisher value" },
    { odkaz: 7 },
    { odkaz: { value: "publisher value" } },
    { odkaz: [7] },
  ])(
    "a mistyped optional listing field keeps its raw identity and payload (%j)",
    async (drift) => {
      const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
      const raw = { ...item, ...drift };
      expect(isCzRegionalApiItem(raw)).toBe(false);
      const listing = JSON.stringify({ items: [raw], totalPages: 1 });
      const document = await readFixture(DISTRICT_DOCUMENT);
      const documentFetch = mock(async () => new Response(document));
      testFetchState.set(
        asFetchMock(async (input: string) =>
          input === item.odkaz ? await documentFetch() : new Response(listing),
        ),
      );
      const hasValidLink = !("odkaz" in drift);
      const identity =
        "odkaz" in drift
          ? ({
              type: "case-number",
              caseNumber: "18 C 130/2024",
              language: "cs",
            } as const satisfies ReturnType<typeof czRegionalListingIdentity>)
          : ({
              type: "document",
              sourceDocumentId: "e21716f9-8855-4a85-a7e6-9af23622661b",
            } as const satisfies ReturnType<typeof czRegionalListingIdentity>);
      expect(czRegionalListingIdentity(raw)).toEqual(identity);
      const listed = await listCzRegionalDayPage({
        date: "2025-06-11",
        page: 0,
      });
      expect(listed.items).toEqual([raw]);
      const repaired = await buildCzRegionalDecision(raw);
      expect(repaired.type).toBe(hasValidLink ? "built" : "detail-unavailable");
      if (repaired.type === "built" || repaired.type === "detail-unavailable") {
        expect(repaired.decision.isListingOnly).toBe(
          hasValidLink ? undefined : true,
        );
        if (hasValidLink) {
          expect(repaired.decision.fulltext).toBeTruthy();
          expect(
            decodeSourceRawEnvelope(repaired.decision.sourceRaw ?? "")?.[
              "document"
            ],
          ).toBe(document);
        }
        expect(
          JSON.parse(
            decodeSourceRawEnvelope(repaired.decision.sourceRaw ?? "")?.[
              "listing"
            ] ?? "null",
          ),
        ).toEqual(raw);
        expect(
          await czRegionalAdapter.reconciliation.buildDecision(raw),
        ).toEqual(repaired);
      }
      const slice = await czRegionalAdapter.reconciliation.listSlicePage({
        slice: "2025-06-11",
        page: 0,
      });
      expect(slice.items).toEqual([
        {
          identity,
          payload: raw,
          ...(identity.type === "case-number"
            ? {
                censusCourtEvidence: {
                  type: "known",
                  court: raw.soud ?? panic("Fixture court missing"),
                  courtId: null,
                },
              }
            : {}),
        },
      ]);
      const page = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {})
      ).unwrap();
      expect(page.decisions).toHaveLength(1);
      expect(page.decisions.at(0)?.isListingOnly).toBe(
        hasValidLink ? undefined : true,
      );
      expect(documentFetch).toHaveBeenCalledTimes(hasValidLink ? 3 : 0);
      if (hasValidLink) {
        const decision =
          page.decisions.at(0) ?? panic("Crawled decision absent");
        expect(decision.fulltext).toBeTruthy();
        const replayed = await czRegionalAdapter.reparseStoredRaw?.({
          raw: new TextEncoder().encode(decision.sourceRaw),
          contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
          sourceDocumentId: decision.sourceDocumentId ?? null,
          caseNumber: decision.caseNumber,
          language: decision.language,
          court: decision.court,
          ecli: decision.ecli ?? null,
          decisionDate: decision.decisionDate ?? null,
          decisionType: decision.decisionType ?? null,
          sourceUrl: decision.sourceUrl ?? null,
          documentUrl: decision.documentUrl ?? null,
          metadata: decision.metadata,
        });
        expect(replayed?.type).toBe("parsed");
        if (replayed?.type === "parsed") {
          expect(replayed.result.isListingOnly).toBeUndefined();
          expect(replayed.result.sourceRaw).toBe(decision.sourceRaw);
          expect(replayed.result.fulltext).toBe(decision.fulltext);
        }
        const storedRaw =
          decodeSourceRawEnvelope(page.decisions.at(0)?.sourceRaw ?? "")?.[
            "listing"
          ] ?? panic("Stored listing absent");
        const recovered = await buildCzRegionalDecision(JSON.parse(storedRaw));
        expect(recovered.type).toBe("built");
        if (recovered.type === "built") {
          expect(recovered.decision.isListingOnly).toBeUndefined();
          expect(recovered.decision.fulltext).toBe(
            repaired.type === "built" ? repaired.decision.fulltext : undefined,
          );
        }
      }
      expect(
        JSON.parse(
          decodeSourceRawEnvelope(page.decisions.at(0)?.sourceRaw ?? "")?.[
            "listing"
          ] ?? "null",
        ),
      ).toEqual(raw);
      // The row is held, so its drifted shape is reported, not a failure
      // that holds the page.
      expect(page.itemBuildFailures).toEqual([]);
    },
  );
  test("a malformed listing member does not reject its valid sibling", async () => {
    const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const listing = JSON.stringify({
      items: [{ jednaciCislo: 7 }, item],
      totalPages: 2,
    });
    const document = await readFixture(DISTRICT_DOCUMENT);
    testFetchState.set(
      asFetchMock(
        async (input: string) =>
          new Response(input === item.odkaz ? document : listing),
      ),
    );
    const page = (
      await czRegionalAdapter.fetchPage("2025-06-11:0", {})
    ).unwrap();
    expect(page.decisions).toHaveLength(1);
    expect(page.itemBuildFailures).toEqual([
      { kind: "listing_invalid", reference: null },
    ]);
    expect(page.nextCursor).toBe("2025-06-11:1");
  });
  test("accepts a small valid document with its publisher identifier", async () => {
    const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const listing = JSON.stringify({ items: [item], totalPages: 1 });
    let requests = 0;
    testFetchState.set(
      asFetchMock(
        async () =>
          new Response(
            ++requests === 1
              ? listing
              : JSON.stringify({
                  uuid: "499830de-0000-4000-8000-a32aab555555",
                }),
          ),
      ),
    );
    const result = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
    expect(requests).toBe(2);
    expect(result.unwrap().decisions).toHaveLength(1);
  });

  /** Crawl one day page whose district document carries `districtMetadata`. */
  const crawlDay = async ({
    cursor,
    withAppellate,
    districtMetadata,
  }: {
    cursor: string;
    withAppellate: boolean;
    districtMetadata: Record<string, unknown>;
  }): Promise<Awaited<ReturnType<typeof czRegionalAdapter.fetchPage>>> => {
    const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const appellate = await itemByDocket(LISTING, APPELLATE_DOCKET);
    const bodies = new Map([
      [
        district.odkaz ?? panic("the district row links no document"),
        await documentWithMetadata(DISTRICT_DOCUMENT, districtMetadata),
      ],
      [
        appellate.odkaz ?? panic("the appellate row links no document"),
        await readFixture(APPELLATE_DOCUMENT),
      ],
    ]);
    const listing = JSON.stringify({
      items: withAppellate ? [district, appellate] : [district],
      totalPages: 1,
      pageNumber: 0,
    });
    testFetchState.set(
      asFetchMock(
        async (input: string) =>
          await Promise.resolve(
            new Response(bodies.get(input) ?? listing, {
              headers: { "Content-Type": "application/json" },
            }),
          ),
      ),
    );
    return await czRegionalAdapter.fetchPage(cursor, {});
  };

  test("a refused row is stored listing-only beside the rest of the page", async () => {
    const page = await crawlDay({
      cursor: "2025-06-11:0",
      withAppellate: true,
      districtMetadata: { courtCode: 7 },
    });

    const decisions = page.unwrap().decisions;
    expect(page.unwrap().itemBuildFailures).toEqual([
      {
        kind: "build_failed",
        reference: "e21716f9-8855-4a85-a7e6-9af23622661b",
      },
    ]);
    expect(
      Bun.deepEquals(
        decisions.map(({ caseNumber, isListingOnly }) => ({
          caseNumber,
          isListingOnly,
        })),
        [
          { caseNumber: "18 C 130/2024", isListingOnly: true },
          { caseNumber: "26 Co 43/2025", isListingOnly: undefined },
        ],
      ),
    ).toBe(true);
    // The raw listing row is what a later replay or reconciliation rebuilds it
    // from, so the listing-only row carries it and nothing else.
    expect(
      Object.keys(decodeSourceRawEnvelope(decisions[0]?.sourceRaw ?? "") ?? {}),
    ).toEqual(["listing"]);
  });

  test("holds a row whose document read fails and reports the read", async () => {
    const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const appellate = await itemByDocket(LISTING, APPELLATE_DOCKET);
    const listing = JSON.stringify({
      items: [district, appellate],
      totalPages: 1,
      pageNumber: 0,
    });
    testFetchState.set(
      asFetchMock(async (input: string) => {
        // The district document never answers; the appellate one answers with
        // a body that is not JSON.
        if (input === district.odkaz) {
          throw new TypeError("fetch failed");
        }
        return await Promise.resolve(
          new Response(
            input === appellate.odkaz ? "<html>maintenance</html>" : listing,
            {
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
      }),
    );
    const logs = installRecordingLogger();
    try {
      const page = await czRegionalAdapter.fetchPage("2025-06-11:0", {});

      // Neither is stored on this cycle.
      expect(page.unwrap().decisions).toEqual([]);
      expect(
        logs
          .at("WARN")
          .filter(
            (record) =>
              record.message === "case_law.ingestion.detail_fetch_failed",
          )
          .map((record) => ({
            caseNumber: record.attributes?.["documentId"],
            errorType: record.attributes?.["error.type"],
            grade: record.attributes?.["failure.grade"],
          }))
          .toSorted((left, right) =>
            String(left.caseNumber) < String(right.caseNumber) ? -1 : 1,
          ),
      ).toEqual([
        {
          caseNumber: "18 C 130/2024",
          errorType: "TypeError",
          grade: "transient",
        },
      ]);
      // The read that failed and the body that is no document are both unread
      // rows: the pipeline holds the page for them, then stores them
      // listing-only.
      expect(page.unwrap().itemBuildFailures).toEqual([]);
      expect(
        page
          .unwrap()
          .unreadItems?.map(({ listing: unread, outcome }) => [
            String(unread.caseNumber),
            unread.isListingOnly,
            outcome.type,
          ]),
      ).toEqual([
        ["18 C 130/2024", true, "unavailable"],
        ["26 Co 43/2025", true, "unavailable"],
      ]);
      expect(
        logs
          .at("WARN")
          .filter(
            (record) =>
              record.message === "case_law.ingestion.item_build_failed",
          ),
      ).toHaveLength(1);
    } finally {
      logs.restore();
    }
  });

  test("a caller's abort during a document read ends the page as a cancellation", async () => {
    const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const listing = JSON.stringify({
      items: [district],
      totalPages: 1,
      pageNumber: 0,
    });
    const controller = new AbortController();
    testFetchState.set(
      asFetchMock(async (input: string) => {
        if (input === district.odkaz) {
          controller.abort();
          throw new DOMException("Aborted", "AbortError");
        }
        return await Promise.resolve(
          new Response(listing, {
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );

    const [fetched] = await Promise.allSettled([
      czRegionalAdapter.fetchPage("2025-06-11:0", {}, controller.signal),
    ]);
    const cancelled =
      fetched.status === "fulfilled" &&
      fetched.value.isErr() &&
      fetched.value.error.cause instanceof DOMException
        ? fetched.value.error.cause.name
        : undefined;
    const outcome =
      cancelled ?? (fetched.status === "rejected" ? "rejected" : "completed");

    // The page reports the caller's cancellation, as a cancelled listing
    // request does, and stores no row.
    expect(outcome).toBe("AbortError");
  });

  test("a page whose read budget passes mid-batch keeps what it read and advances, page after page", async () => {
    const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const appellate = await itemByDocket(LISTING, APPELLATE_DOCKET);
    const others = (await listingItems(LISTING)).filter(
      ({ jednaciCislo }) =>
        jednaciCislo !== DISTRICT_DOCKET && jednaciCislo !== APPELLATE_DOCKET,
    );
    // The two rows whose documents the publisher serves open the page, so
    // the first batch reads them.
    const items = [district, appellate, ...others];
    expect(items.length).toBeGreaterThan(2 * 15);
    const listing = JSON.stringify({ items, totalPages: 2, pageNumber: 0 });
    const documents = new Map([
      [district.odkaz, await readFixture(DISTRICT_DOCUMENT)],
      [appellate.odkaz, await readFixture(APPELLATE_DOCUMENT)],
    ]);

    // The pipeline's page signal: started before the page, firing after the
    // page's own budget would.
    const pageSignal = AbortSignal.timeout(100_000);
    // The page's own budget, passed by the test where its timer would pass.
    let budget = new AbortController();
    const originalTimeout = AbortSignal.timeout;
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(
      (milliseconds) => {
        if (milliseconds <= 60_000) {
          return originalTimeout(milliseconds);
        }
        budget = new AbortController();
        return budget.signal;
      },
    );

    let listingRequests = 0;
    let documentRequests = 0;
    let budgetPassesAt = 0;
    testFetchState.set(
      asFetchMock(async (input: string) => {
        if (input.includes("/api/finaldoc/")) {
          documentRequests += 1;
          if (documentRequests === budgetPassesAt) {
            const reason = new DOMException("page budget", "TimeoutError");
            budget.abort(reason);
            throw reason;
          }
          const body = documents.get(input);
          return await Promise.resolve(
            body === undefined
              ? new Response("gone", { status: 404 })
              : new Response(body, {
                  headers: { "Content-Type": "application/json" },
                }),
          );
        }
        listingRequests += 1;
        // The first listing request fails and is retried, spending listing time.
        return await Promise.resolve(
          listingRequests === 1
            ? new Response("unavailable", { status: 503 })
            : new Response(listing, {
                headers: { "Content-Type": "application/json" },
              }),
        );
      }),
    );
    try {
      // The budget passes on the fifth read of the second batch.
      budgetPassesAt = 15 + 5;
      const first = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {}, pageSignal)
      ).unwrap();
      const firstRequests = documentRequests;

      expect(listingRequests).toBe(2);
      // No batch starts after the one the budget interrupted.
      expect(firstRequests).toBe(2 * 15);
      expect(first.nextCursor).toBe("2025-06-11:1");
      const [readDistrict, readAppellate, ...rest] = first.decisions;
      expect([
        readDistrict?.isListingOnly,
        readAppellate?.isListingOnly,
      ]).toEqual([undefined, undefined]);
      expect(rest.length).toBeGreaterThan(2 * 15);
      expect(rest.every(({ isListingOnly }) => isListingOnly === true)).toBe(
        true,
      );

      // The next page's budget passes on its very first read.
      budgetPassesAt = firstRequests + 1;
      const second = (
        await czRegionalAdapter.fetchPage(first.nextCursor, {}, pageSignal)
      ).unwrap();

      expect(documentRequests - firstRequests).toBeLessThanOrEqual(15);
      expect(second.nextCursor).toBe("2025-06-12:0");
      expect(second.decisions).toHaveLength(first.decisions.length);
      expect(
        second.decisions
          .slice(15)
          .every(({ isListingOnly }) => isListingOnly === true),
      ).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  }, 60_000);

  test("a page whose read budget passes before its listing arrives holds the cursor", async () => {
    const district = await itemByDocket(LISTING, DISTRICT_DOCKET);
    const listing = JSON.stringify({
      items: [district],
      totalPages: 1,
      pageNumber: 0,
    });
    const pageSignal = AbortSignal.timeout(100_000);
    let budget = new AbortController();
    const originalTimeout = AbortSignal.timeout;
    const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation(
      (milliseconds) => {
        if (milliseconds <= 60_000) {
          return originalTimeout(milliseconds);
        }
        budget = new AbortController();
        return budget.signal;
      },
    );
    let listingRequests = 0;
    testFetchState.set(
      asFetchMock(async (input: string) => {
        if (input.includes("/api/finaldoc/")) {
          return await Promise.resolve(new Response("gone", { status: 404 }));
        }
        listingRequests += 1;
        if (listingRequests === 1) {
          const reason = new DOMException("page budget", "TimeoutError");
          budget.abort(reason);
          throw reason;
        }
        return await Promise.resolve(
          new Response(listing, {
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );
    try {
      const page = await czRegionalAdapter.fetchPage(
        "2025-06-11:0",
        {},
        pageSignal,
      );

      // Nothing was listed, so there is nothing to move past.
      expect(page.isErr()).toBe(true);
      expect(listingRequests).toBe(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  }, 30_000);

  test("a day of refused rows is not an empty day to gap-skip past", async () => {
    // Thirty empty days in a row would make an empty day skip a week ahead.
    const page = await crawlDay({
      cursor: "2025-06-11:0:30",
      withAppellate: false,
      districtMetadata: { courtCode: 7 },
    });

    expect(page.unwrap().nextCursor).toBe("2025-06-12:0");
  });

  test("a day of excluded rows is not an empty day to gap-skip past", async () => {
    const item = await itemByDocket(MINISTRY_LISTING, MINISTRY_DOCKET);
    const none = await ministryDocumentWith({ courtCode: "NONE" });
    testFetchState.set(
      asFetchMock(
        async (input: string) =>
          new Response(
            input === item.odkaz
              ? none
              : JSON.stringify({ items: [item], totalPages: 1 }),
          ),
      ),
    );

    const page = (
      await czRegionalAdapter.fetchPage("2025-06-11:0:30", {})
    ).unwrap();
    expect(page.decisions).toHaveLength(0);
    expect(page.itemBuildFailures).toEqual([]);
    expect(page.excludedItems).toHaveLength(1);
    expect(page.nextCursor).toBe("2025-06-12:0");
  });

  test("a document with no court counts as an item failure on a populated day", async () => {
    const page = (
      await crawlDay({
        cursor: "2025-06-11:0:30",
        withAppellate: false,
        districtMetadata: { courtCode: "NONE" },
      })
    ).unwrap();
    expect(page.decisions).toHaveLength(0);
    expect(page.itemBuildFailures).toEqual([
      { kind: "unkeyable", reference: "e21716f9-8855-4a85-a7e6-9af23622661b" },
    ]);
    expect(page.nextCursor).toBe("2025-06-12:0");
  });

  test("an assembly failure other than a refusal halts the page", async () => {
    // The first serialization of the district listing row fails as a defect
    // would; a listing-only fallback would serialize it again and succeed.
    const stringify = JSON.stringify.bind(JSON);
    let failed = false;
    spyOn(JSON, "stringify").mockImplementation(
      (value: unknown, replacer?: undefined, space?: string | number) => {
        if (
          !failed &&
          isRecord(value) &&
          value["jednaciCislo"] === DISTRICT_DOCKET
        ) {
          failed = true;
          throw new Error("assembly defect");
        }
        return stringify(value, replacer, space);
      },
    );

    const page = await crawlDay({
      cursor: "2025-06-11:0",
      withAppellate: true,
      districtMetadata: {},
    });

    expect(failed).toBe(true);
    expect(page.isErr()).toBe(true);
  });
});

describe("a failed publisher read is never built", () => {
  beforeEach(() => {
    // The document read's one retry backs off; the wait proves nothing here.
    spyOn(Bun, "sleep").mockResolvedValue();
  });

  afterEach(() => {
    testFetchState.restore();
    mock.restore();
  });

  /** Serve `body` everywhere, failing every request `faulted` names. */
  const serveWithFault = ({
    fault,
    faulted,
    body,
  }: {
    fault: ReadFault | ReadRefusalFault;
    faulted: (url: string) => boolean;
    body: string;
  }): void => {
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        const served = async () =>
          await Promise.resolve(
            new Response(body, {
              headers: { "Content-Type": "application/json" },
            }),
          );
        return faulted(url)
          ? await faultedResponse(fault, served)
          : await served();
      }),
    );
  };

  const detailReadReports = (logs: ReturnType<typeof installRecordingLogger>) =>
    logs
      .at("WARN")
      .filter(
        (record) => record.message === "case_law.ingestion.detail_fetch_failed",
      )
      .map((record) => record.attributes?.["documentId"]);

  test("holds a linked decision whose empty document carries Retry-After", async () => {
    const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
    let documentRequests = 0;
    testFetchState.set(
      asFetchMock(async (input: string) => {
        if (input === item.odkaz) {
          documentRequests++;
          return Response.json(
            { verdictText: null },
            { headers: { "Retry-After": "30" } },
          );
        }
        return Response.json({ items: [item], totalPages: 1, pageNumber: 0 });
      }),
    );

    const page = (
      await czRegionalAdapter.fetchPage("2025-06-11:0", {})
    ).unwrap();

    expect(page.itemBuildFailures).toEqual([]);
    expect(page.decisions).toEqual([]);
    expect(page.unreadItems).toHaveLength(1);
    const unread = page.unreadItems?.at(0);
    expect(unread).toMatchObject({
      listing: { isListingOnly: true },
      outcome: { type: "unavailable" },
    });
    expect(
      Object.keys(
        decodeSourceRawEnvelope(unread?.listing.sourceRaw ?? "") ?? {},
      ),
    ).toEqual(["listing"]);
    expect(documentRequests).toBe(1);
  });

  /**
   * What a failed document read does to its row. An error status, a request
   * that did not answer or an empty 204 holds the row listing-only with the
   * typed cause and reports the read; one document never fails the page. An
   * empty 200 body is a typed page error. None of them builds the decision.
   */
  const DOCUMENT_FAULT_DISPOSITION = {
    "status-500": "held-unread",
    timeout: "held-unread",
    "no-content-204": "held-unread",
    "empty-body-200": "page-error",
  } as const satisfies Record<ReadFault, string>;

  test.each(READ_FAULTS)(
    "a document read answered with %s builds no decision",
    async (fault) => {
      const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
      serveWithFault({
        fault,
        faulted: (url) => url === item.odkaz,
        body: await readFixture(DISTRICT_DOCUMENT),
      });
      const logs = installRecordingLogger();
      try {
        const outcome = await Result.tryPromise(
          async () => await buildCzRegionalDecision(item),
        );
        const disposition = DOCUMENT_FAULT_DISPOSITION[fault];
        switch (disposition) {
          case "page-error":
            expect(Result.isError(outcome)).toBe(true);
            if (Result.isError(outcome)) {
              expect(outcome.error.cause).toBeInstanceOf(PublisherPageError);
            }
            break;
          case "held-unread": {
            const held = outcome.unwrap();
            expect(held.type).toBe("detail-unread");
            if (held.type === "detail-unread") {
              expect(held.read.type).toBe("unavailable");
              expect(held.decision.isListingOnly).toBe(true);
              expect(
                isStoredReadUnavailable(
                  held.decision.metadata[READ_OUTCOME_METADATA_KEY],
                ),
              ).toBe(true);
              if (fault === "status-500") {
                // The publisher's answer is kept, so a gone document and an
                // outage stay distinguishable.
                expect(
                  held.decision.metadata[READ_OUTCOME_METADATA_KEY],
                ).toMatchObject({ cause: { kind: "status", status: 500 } });
              }
              expect(held.decision.fulltext).toBeUndefined();
              expect(
                Object.keys(
                  decodeSourceRawEnvelope(held.decision.sourceRaw ?? "") ?? {},
                ),
              ).toEqual(["listing"]);
            }
            expect(detailReadReports(logs)).toEqual(["18 C 130/2024"]);
            break;
          }
          default:
            disposition satisfies never;
        }
      } finally {
        logs.restore();
      }
    },
  );

  test("a document the publisher answers 404 for is held listing-only, not reported", async () => {
    const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
    testFetchState.set(
      asFetchMock(
        async () => await Promise.resolve(new Response("", { status: 404 })),
      ),
    );
    const logs = installRecordingLogger();
    try {
      const built = await buildCzRegionalDecision(item);
      expect(built.type).toBe("detail-unavailable");
      if (built.type === "detail-unavailable") {
        expect(built.decision.isListingOnly).toBe(true);
      }
      expect(detailReadReports(logs)).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test.each(READ_REFUSALS)(
    "a document read answered with %s holds the row listing-only with the typed refusal",
    async (fault) => {
      const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
      serveWithFault({
        fault,
        faulted: (url) => url === item.odkaz,
        body: await readFixture(DISTRICT_DOCUMENT),
      });
      const logs = installRecordingLogger();
      try {
        const built = await buildCzRegionalDecision(item);
        expect(built.type).toBe("detail-unread");
        if (built.type === "detail-unread") {
          expect(built.read.type).toBe("refused");
          const outcome = built.decision.metadata[READ_OUTCOME_METADATA_KEY];
          expect(isReadRefusal(outcome)).toBe(true);
          expect(outcome).toMatchObject({ scope: "document" });
          expect(built.decision.isListingOnly).toBe(true);
          expect(built.decision.fulltext).toBeUndefined();
        }
        expect(detailReadReports(logs)).toEqual(["18 C 130/2024"]);
      } finally {
        logs.restore();
      }
    },
  );

  const UNREAD_PAGE_FAULTS = [
    ...READ_FAULTS.filter(
      (fault) => DOCUMENT_FAULT_DISPOSITION[fault] === "held-unread",
    ).map((fault) => [fault, "unavailable"] as const),
    ...READ_REFUSALS.map((fault) => [fault, "refused"] as const),
  ];

  test.each(UNREAD_PAGE_FAULTS)(
    "a crawl hands a row whose document read answered with %s to the pipeline unread",
    async (fault, outcome) => {
      const item = await itemByDocket(LISTING, DISTRICT_DOCKET);
      serveWithFault({
        fault,
        faulted: (url) => url === item.odkaz,
        body: JSON.stringify({ items: [item], totalPages: 1, pageNumber: 0 }),
      });
      const page = (
        await czRegionalAdapter.fetchPage("2025-06-11:0", {})
      ).unwrap();
      // Not stored on this cycle: the pipeline holds the page for a failed
      // read, as for one that threw, and stores a refusal typed.
      expect(page.decisions).toEqual([]);
      expect(
        page.unreadItems?.map(({ listing, outcome: read }) => ({
          isListingOnly: listing.isListingOnly,
          outcome: read.type,
        })),
      ).toEqual([{ isListingOnly: true, outcome }]);
    },
  );

  test.each(READ_REFUSALS)(
    "a day listing answered with %s stops the source as a publisher refusal",
    async (fault) => {
      serveWithFault({
        fault,
        faulted: () => true,
        body: await readFixture(LISTING),
      });
      const page = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
      expect(
        page.isErr() &&
          page.error instanceof AdapterFetchError &&
          page.error.stopKind,
      ).toBe("publisher_refusal");
    },
  );

  const CHAIN_DOCUMENT_ID = "e21716f9-8855-4a85-a7e6-9af23622661b";

  test.each(READ_FAULTS)(
    "a chain read answered with %s is no chain",
    async (fault) => {
      serveWithFault({
        fault,
        faulted: () => true,
        body: await readFixture(CHAIN),
      });
      expect(
        await Result.tryPromise(
          async () => await fetchCzRegionalAffectingDocs(CHAIN_DOCUMENT_ID),
        ),
      ).toMatchObject({ value: { type: "unavailable" } });
    },
  );

  test.each(READ_REFUSALS)(
    "a chain read answered with %s is a refused part, never an empty chain",
    async (fault) => {
      serveWithFault({
        fault,
        faulted: () => true,
        body: await readFixture(CHAIN),
      });
      expect(
        await fetchCzRegionalAffectingDocs(CHAIN_DOCUMENT_ID),
      ).toMatchObject({
        type: "refused",
        scope: "part",
      });
    },
  );

  test("a chain the publisher answers 404 for is absent, and a non-list or non-JSON body is unread", async () => {
    testFetchState.set(
      asFetchMock(
        async () => await Promise.resolve(new Response("", { status: 404 })),
      ),
    );
    expect(await fetchCzRegionalAffectingDocs(CHAIN_DOCUMENT_ID)).toEqual({
      type: "absent",
      evidence: "http-404",
    });

    testFetchState.set(
      asFetchMock(
        async () => await Promise.resolve(new Response('{"items":[]}')),
      ),
    );
    expect(await fetchCzRegionalAffectingDocs(CHAIN_DOCUMENT_ID)).toMatchObject(
      {
        type: "unavailable",
      },
    );

    testFetchState.set(
      asFetchMock(
        async () => await Promise.resolve(new Response("<html>busy</html>")),
      ),
    );
    expect(await fetchCzRegionalAffectingDocs(CHAIN_DOCUMENT_ID)).toMatchObject(
      {
        type: "unavailable",
      },
    );
  });

  // A 5xx or a timeout is retried on the listing's own backoff (seconds of
  // real timer) and then fails the page through the same rejection.
  test.each(["no-content-204", "empty-body-200"] as const)(
    "a listing read answered with %s fails the page and the slice",
    async (fault) => {
      serveWithFault({
        fault,
        faulted: () => true,
        body: await readFixture(LISTING),
      });
      const page = await czRegionalAdapter.fetchPage("2025-06-11:0", {});
      expect(page.isErr()).toBe(true);
      const rejection: unknown = await rejectionOf(
        czRegionalAdapter.reconciliation.listSlicePage({
          slice: "2025-06-11",
          page: 0,
        }),
      );
      expect(rejection).toBeInstanceOf(AdapterFetchError);
    },
  );

  test("a day the publisher answers 410 for is an empty day, as a 404 is", async () => {
    testFetchState.set(
      asFetchMock(
        async () => await Promise.resolve(new Response("", { status: 410 })),
      ),
    );
    const page = (
      await czRegionalAdapter.fetchPage("2025-06-11:0", {})
    ).unwrap();
    expect(page.decisions).toEqual([]);
    // The empty-day count advances, as it does for a day answered with 404.
    expect(page.nextCursor).toBe("2025-06-12:0:1");
  });

  /** What each failed year-count read reports instead of a total. */
  const COUNT_FAULT_TAG = {
    "status-500": SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
    timeout: "DOMException",
    "no-content-204": SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
    // The bounded body read reports an empty body before anything parses it.
    "empty-body-200": SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
  } as const satisfies Record<ReadFault, string>;

  test.each(READ_FAULTS)(
    "a year count answered with %s is no total",
    async (fault) => {
      serveWithFault({
        fault,
        faulted: (url) => url.endsWith("/opendata/2021"),
        body: '[{"pocet":10}]',
      });
      expect(
        await czRegionalAdapter.getTotalCount(new AbortController().signal),
      ).toMatchObject({
        type: "probe-failed",
        errorTag: COUNT_FAULT_TAG[fault],
      });
    },
  );

  test.each(["complete", "refused"] as const)(
    "sequences annual count probes when the walk is %s",
    async (walk) => {
      setSystemTime(new Date("2023-06-01T12:00:00Z"));
      const years: string[] = [];
      try {
        testFetchState.set(
          asFetchMock(async (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : input);
            years.push(url.pathname.replace(/^\/api/u, ""));
            if (url.pathname.endsWith("/2021")) {
              return await Promise.resolve(
                new Response("[]", {
                  headers: walk === "refused" ? { "Retry-After": "60" } : {},
                }),
              );
            }
            return await Promise.resolve(new Response('[{"pocet":10}]'));
          }),
        );
        const total = await czRegionalAdapter.getTotalCount(
          new AbortController().signal,
        );
        if (walk === "refused") {
          expect(total).toMatchObject({
            type: "probe-failed",
            errorTag: SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
            refusal: { stopKind: "publisher_refusal" },
          });
          expect(years).toEqual(["/opendata/2020", "/opendata/2021"]);
        } else {
          expect(total).toMatchObject({ type: "count", total: 30 });
          expect(years).toEqual([
            "/opendata/2020",
            "/opendata/2021",
            "/opendata/2022",
            "/opendata/2023",
          ]);
        }
      } finally {
        setSystemTime();
      }
    },
  );
});

// Cursor validation must finish before any publisher request or page selection.
describe("regional cursor numeric tokens", () => {
  test.each([
    "2025-06-11:12junk",
    "2025-06-11:12junk:0",
    "2025-06-11:0:12junk",
    "2025-06-11:",
    "2025-06-11:-1",
    "2025-06-11:1e3",
    "2025-06-11:9007199254740992",
  ])("refuses malformed cursor %s before fetching", async (cursor) => {
    const fetchResponse1 = new Response(
      JSON.stringify({ items: [], totalPages: 0 }),
    );
    const fetchSpy = mock(asFetchMock(async () => fetchResponse1));
    testFetchState.set(asFetchMock(fetchSpy));
    try {
      const result = await czRegionalAdapter.fetchPage(cursor, {});
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error.cause).toBeInstanceOf(InvalidNumericTokenError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      testFetchState.restore();
    }
  });
});
describe("publisher metadata conflicts", () => {
  const listing = {
    soud: "Ústavní soud",
    jednaciCislo: "8 TO 164/2022-38",
    datumVydani: "2011-07-26",
    ecli: "ECLI:CZ:US:2011:8.TO.164.2022.1",
  };
  const detail = {
    type: "JUDGEMENT",
    courtCode: "US",
    decisionAt: listing.datumVydani,
    ecli: listing.ecli,
    caseNumber: { senate: 8, registry: "TO", index: 164, year: 2022 },
  };
  const regionalOpening =
    "Krajský soud v Českých Budějovicích – pobočka v Táboře ve veřejném zasedání konaném dne 21. 3. 2023 projednal odvolání proti rozsudku jiného soudu ze dne 2. 4. 2022.";

  const published = ({
    item = listing,
    metadata = detail,
    opening = regionalOpening,
  }: {
    item?: typeof listing;
    metadata?: typeof detail;
    opening?: string | readonly string[];
  } = {}) => {
    const headerLines = typeof opening === "string" ? [opening] : opening;
    const raw = JSON.stringify({
      header: headerLines.map((line) => ({
        texts: [{ text: line, anonStyle: "NONE" }],
        styleLocalId: 1,
        tableCellInfo: null,
      })),
      verdictText: "Odvolání se zamítá.",
      metadata,
    });
    const built = assembleCzRegionalDecision({
      item,
      document: readCzRegionalDocument(raw),
      chain: null,
    });
    return {
      raw,
      decision: built.type === "built" ? built.decision : panic(built.type),
    };
  };

  test("keeps conflicting official fields and labels the opening date as a sitting", () => {
    const { raw, decision } = published();
    expect(decision).toMatchObject({
      caseNumber: "8 TO 164/2022",
      court: listing.soud,
      decisionDate: listing.datumVydani,
      ecli: listing.ecli,
      metadata: { publishedCaseNumber: listing.jednaciCislo },
    });
    expect(decodeSourceRawEnvelope(decision.sourceRaw ?? "")).toMatchObject({
      listing: JSON.stringify(listing),
      document: raw,
    });
    const conflicts = v.parse(
      publisherMetadataConflictsSchema,
      decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY],
    );
    expect(conflicts).toEqual([
      {
        kind: "issuing-court-conflict",
        field: "court",
        evidence: [
          { surface: "listing", value: listing.soud },
          { surface: "detail", value: "US" },
          {
            surface: "body-opening",
            value: "Krajský soud v Českých Budějovicích – pobočka v Táboře",
          },
        ],
        openingDate: {
          kind: "sitting",
          surface: "body-opening",
          value: "2023-03-21",
        },
      },
      {
        kind: "decision-date-precedes-docket-year",
        field: "decisionDate",
        evidence: [
          { surface: "listing", value: listing.datumVydani },
          { surface: "listing", value: listing.jednaciCislo },
          { surface: "detail", value: detail.decisionAt },
          { surface: "detail", value: "8 TO 164/2022" },
        ],
      },
    ]);
    const encoder = new TextEncoder();
    expect(
      inspectCzRegionalPublisherMetadata(encoder.encode(decision.sourceRaw)),
    ).toEqual({
      type: "evaluated",
      conflicts,
    });
    expect(inspectCzRegionalPublisherMetadata(encoder.encode(raw))).toEqual({
      type: "unassessed",
    });
  });

  test("flags structured disagreements and ignores a different court cited in the opening", () => {
    const { decision } = published({
      item: { ...listing, datumVydani: "2023-03-21" },
      metadata: { ...detail, decisionAt: "2023-03-22" },
      opening:
        "Ústavní soud rozhodl o stížnosti proti rozsudku Krajského soudu v Brně ze dne 2. 4. 2022.",
    });
    expect(decision.decisionDate).toBe("2023-03-22");
    expect(
      v.parse(
        publisherMetadataConflictsSchema,
        decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY],
      ),
    ).toEqual([
      {
        kind: "listing-detail-disagreement",
        field: "decisionDate",
        evidence: [
          { surface: "listing", value: "2023-03-21" },
          { surface: "detail", value: "2023-03-22" },
        ],
      },
    ]);
  });

  test("registry casing does not make the publisher's matching docket conflict", () => {
    const caseNumber = { senate: 8, registry: "Co", index: 164, year: 2022 };
    const ecli = "ECLI:CZ:US:2023:8.Co.164.2022.1";
    const { decision } = published({
      item: {
        ...listing,
        jednaciCislo: "8 CO 164/2022-38",
        datumVydani: "2023-03-21",
        ecli,
      },
      metadata: { ...detail, caseNumber, decisionAt: "2023-03-21", ecli },
      opening: "Ústavní soud rozhodl o návrhu.",
    });
    expect(String(decision.caseNumber)).toBe("8 Co 164/2022");
    expect(decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY]).toBeUndefined();
  });

  test("compares district court names and codes from the same directory", () => {
    const ecli = "ECLI:CZ:OSBN:2023:8.C.164.2022.1";
    const { decision } = published({
      item: {
        ...listing,
        soud: "Okresní soud v Benešově",
        jednaciCislo: "8 C 164/2022-38",
        datumVydani: "2023-03-21",
        ecli,
      },
      metadata: {
        ...detail,
        courtCode: "OSBN",
        caseNumber: { senate: 8, registry: "C", index: 164, year: 2022 },
        decisionAt: "2023-03-21",
        ecli,
      },
      opening: "OS Beroun rozhodl o návrhu.",
    });
    expect(
      v.parse(
        publisherMetadataConflictsSchema,
        decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY],
      ),
    ).toEqual([
      {
        kind: "issuing-court-conflict",
        field: "court",
        evidence: [
          { surface: "listing", value: "Okresní soud v Benešově" },
          { surface: "detail", value: "OSBN" },
          { surface: "body-opening", value: "OS Beroun" },
        ],
      },
    ]);
  });

  test("does not substitute an ECLI court for an unrecognized printed name", () => {
    const listingEcli = "ECLI:CZ:OSBN:2023:8.TO.164.2022.1";
    const detailEcli = "ECLI:CZ:US:2023:8.TO.164.2022.1";
    const printed = "Přezkumný soud v Klatovech";
    const { decision } = published({
      item: {
        ...listing,
        soud: printed,
        datumVydani: "2023-03-21",
        ecli: listingEcli,
      },
      metadata: { ...detail, decisionAt: "2023-03-21", ecli: detailEcli },
      opening: "Ústavní soud rozhodl o návrhu.",
    });
    expect(String(decision.court)).toBe(printed);
    expect(
      v.parse(
        publisherMetadataConflictsSchema,
        decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY],
      ),
    ).toEqual([
      {
        kind: "listing-detail-disagreement",
        field: "ecli",
        evidence: [
          { surface: "listing", value: listingEcli },
          { surface: "detail", value: detailEcli },
        ],
      },
    ]);
  });

  test("looks past title paragraphs in header to detect an issuing-court conflict", () => {
    const ecli = "ECLI:CZ:OSBN:2023:8.C.164.2022.1";
    const { decision } = published({
      item: {
        ...listing,
        soud: "Okresní soud v Benešově",
        jednaciCislo: "8 C 164/2022",
        datumVydani: "2023-03-21",
        ecli,
      },
      metadata: {
        ...detail,
        courtCode: "OSBN",
        caseNumber: { senate: 8, registry: "C", index: 164, year: 2022 },
        decisionAt: "2023-03-21",
        ecli,
      },
      opening: [
        "ROZSUDEK",
        "JMÉNEM REPUBLIKY",
        "Okresní soud ve Frýdku-Místku rozhodl o návrhu.",
      ],
    });
    expect(
      v.parse(
        publisherMetadataConflictsSchema,
        decision.metadata[PUBLISHER_METADATA_CONFLICTS_KEY],
      ),
    ).toEqual([
      {
        kind: "issuing-court-conflict",
        field: "court",
        evidence: [
          { surface: "listing", value: "Okresní soud v Benešově" },
          { surface: "detail", value: "OSBN" },
          { surface: "body-opening", value: "Okresní soud ve Frýdku-Místku" },
        ],
      },
    ]);
  });
});
