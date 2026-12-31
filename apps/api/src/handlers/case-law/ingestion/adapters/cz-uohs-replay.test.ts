import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  READER_MISS_STATUS,
  type ReaderMiss,
} from "@stll/api-contract/case-law-text-field";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { READ_OUTCOME_METADATA_KEY } from "@stll/case-law-ingestion-core/read-outcome";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  CZ_UOHS_SYNTHETIC_LISTING,
  czUohsSyntheticPdf,
} from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import {
  buildCzUohsDecision as uncheckedBuildCzUohsDecision,
  czUohsAdapter,
  parseCzUohsListing,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const buildCzUohsAssembly = guardParser(uncheckedBuildCzUohsDecision);
/** A record whose every document read completed. */
const buildCzUohsDecision = async (
  ...args: Parameters<typeof uncheckedBuildCzUohsDecision>
) => (await buildCzUohsAssembly(...args)).unwrap();
const testFetchState = createTestFetch();
const reparse = czUohsAdapter.reparseStoredRaw ?? panic("ÚOHS replay required");

const replayInput = (decision: IngestionResult) => {
  const objects = decision.sourceRawObjects ?? {};
  const refs = Object.fromEntries(
    Object.entries(objects).map(([part, object]) => [
      part,
      {
        location: part,
        sha256: sha256Hex(object.bytes),
        byteLength: object.bytes.byteLength,
        contentType: object.contentType,
      },
    ]),
  );
  return {
    raw: new TextEncoder().encode(
      encodeSourceRawEnvelope(
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
          panic("Missing test source envelope"),
        refs,
      ),
    ),
    contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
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
    readObject: async (key: string) => Result.ok(objects[key]?.bytes ?? null),
  } as const satisfies StoredRawReparseInput;
};

const rejectPublisherReads = () => {
  testFetchState.set(
    asFetchMock(async () => panic("Replay must not request the publisher")),
  );
};

describe("ÚOHS stored document replay", () => {
  // Reading a real decision checks every letter on its pages. Each step below
  // reads the document once, so one test's limit covers one read.
  describe.each([
    {
      docket: "R0143/2022/VZ",
      reference: "40576/2022/162",
      fixture: "cz-uohs-2022-R0143.pdf",
      link: "2022_R0143.pdf",
      detail: "verejne-zakazky/sbirky-rozhodnuti/detail-18552.html",
      issued: "2022-12-20",
      legalForce: "2022-12-21",
    },
    {
      docket: "R17/2005",
      reference: "R17/2005-1984/2012/320/ADr",
      fixture: "cz-uohs-2012-R17.pdf",
      link: "2005_R17_1984.pdf",
      detail: "hospodarska-soutez/sbirky-rozhodnuti/detail-12765.html",
      issued: "2012-06-29",
      legalForce: "2012-07-06",
    },
  ])(
    "$docket without an issue date in its row",
    ({ docket, reference, fixture, link, detail, issued, legalForce }) => {
      let ingested: IngestionResult | undefined;
      const ingestedDecision = () =>
        ingested ?? panic("The decision was not ingested");

      testFetchState.beforeAll(async () => {
        const listed =
          parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
          panic("Missing test record");
        const documentUrl = `https://uohs.gov.cz/download/sbirky_rozhodnuti/dokumenty/${link}`;
        const bytes = await Bun.file(
          new URL(`__fixtures__/${fixture}`, import.meta.url),
        ).arrayBuffer();
        testFetchState.set(
          asFetchMock(async (input: string | URL | Request) => {
            const requested =
              input instanceof Request ? input.url : input.toString();
            return requested === documentUrl
              ? new Response(bytes)
              : panic(`Ingest requested ${requested}`);
          }),
        );
        ingested = await buildCzUohsDecision({
          ...listed,
          iri: `https://uohs.gov.cz/cs/${detail}`,
          číslo_jednací: reference,
          spisová_značka: docket,
          datum_právní_moci: { typ: "Časový okamžik", datum: legalForce },
          dokument: [{ typ: "Digitální objekt", url: documentUrl }],
        });
      });

      test("ingest reads the date from the document", () => {
        const decision = ingestedDecision();
        expect(decision.decisionDate).toBe(issued);
        expect(decision.metadata).toHaveProperty(
          "decisionDateSource",
          "document",
        );
      });

      test.each([
        { status: "not-published-by-source" },
        {
          status: READER_MISS_STATUS,
          parserVersion: 22,
          headersRead: true,
        } satisfies ReaderMiss,
      ])(
        "replay of a row marked $status reproduces the ingest",
        async (decisionDateAvailability) => {
          const decision = ingestedDecision();
          rejectPublisherReads();
          const replay = await reparse({
            ...replayInput(decision),
            decisionDate: null,
            metadata: { decisionDateAvailability },
          });
          expect(replay).toEqual({ type: "parsed", result: decision });
        },
      );
    },
  );

  test("stored envelope and documents reproduce ingestion including canonical document selection", async () => {
    const first =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    const record = {
      ...first,
      dokument: [
        { typ: "Digitální objekt", url: "https://example.test/untrusted.pdf" },
        { typ: "Digitální objekt", url: "https://uohs.gov.cz/first.pdf" },
        { typ: "Digitální objekt", url: "https://uohs.gov.cz/second.pdf" },
      ],
    };
    const invalid = new TextEncoder().encode("%PDF-unreadable-fixture");
    const valid = czUohsSyntheticPdf();
    testFetchState.set(
      asFetchMock(
        async (input: string | URL | Request) =>
          new Response(
            (input instanceof Request ? input.url : input.toString()).endsWith(
              "/first.pdf",
            )
              ? invalid
              : valid,
          ),
      ),
    );
    const decision = await buildCzUohsDecision(record);
    expect(decision.documentUrl).toBe("https://uohs.gov.cz/second.pdf");
    expect(Object.keys(decision.sourceRawObjects ?? {})).toEqual([
      "document-1",
      "document-2",
    ]);
    const input = replayInput(decision);
    rejectPublisherReads();
    const replay = await reparse(input);
    expect(replay.type).toBe("parsed");
    if (replay.type !== "parsed") {
      return;
    }
    expect(replay.result).toEqual(decision);
    const again = await reparse(replayInput(replay.result));
    expect(again).toEqual(replay);
  });

  test("a row stored under its lowercased lookup key is re-read as the printed file number of the same document", async () => {
    const record =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    testFetchState.set(
      asFetchMock(async () => new Response(czUohsSyntheticPdf())),
    );
    const decision = await buildCzUohsDecision(record);
    const legacyCaseNumber = decision.caseNumber.toLocaleLowerCase("cs");
    expect(legacyCaseNumber).not.toBe(decision.caseNumber);
    rejectPublisherReads();
    const replay = await reparse({
      ...replayInput(decision),
      caseNumber: legacyCaseNumber,
    });
    expect(replay).toMatchObject({
      type: "parsed",
      legacyCaseNumber,
      result: {
        caseNumber: decision.caseNumber,
        sourceDocumentId: decision.sourceDocumentId,
      },
    });
    // A row already under the printed number vouches for nothing.
    const current = await reparse(replayInput(decision));
    expect(current).not.toHaveProperty("legacyCaseNumber");
  });

  test("a record whose listing names no document rebuilds from its listing alone, without a request", async () => {
    const listed =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    const record = { ...listed, dokument: [] };
    rejectPublisherReads();
    const decision = await buildCzUohsDecision(record);
    expect(JSON.stringify(decision.metadata["documentAbsence"])).toBe(
      JSON.stringify("no-document-published"),
    );
    const replay = await reparse(replayInput(decision));
    if (replay.type !== "parsed") {
      throw new Error(
        `expected a rebuilt record, got ${JSON.stringify(replay)}`,
      );
    }
    expect(JSON.stringify(replay.result)).toBe(JSON.stringify(decision));
  });

  test("an envelope without document objects is metadata-only and never refetches", async () => {
    const record =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    testFetchState.set(
      asFetchMock(async () => new Response(czUohsSyntheticPdf())),
    );
    const decision = await buildCzUohsDecision(record);
    const input = replayInput(decision);
    rejectPublisherReads();
    for (const raw of [
      input.raw,
      new TextEncoder().encode(decision.sourceRaw ?? ""),
    ]) {
      const replay = await reparse({
        ...input,
        raw,
        readObject: async () => Result.ok(null),
      });
      expect(replay).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
        status: "metadata-only",
      });
    }
  });

  test("a record with one stored and one refused document is metadata-only and never refetches", async () => {
    const listed =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    const [stored, refused] = ["stored.pdf", "refused.pdf"].map(
      (name) =>
        `https://uohs.gov.cz/download/sbirky_rozhodnuti/dokumenty/${name}`,
    );
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) =>
        (input instanceof Request ? input.url : input.toString()) === refused
          ? new Response("refused", { status: 403 })
          : new Response(czUohsSyntheticPdf()),
      ),
    );
    const decision = await buildCzUohsDecision({
      ...listed,
      dokument: [
        { typ: "Digitální objekt", url: stored ?? panic("A stored address") },
        { typ: "Digitální objekt", url: refused ?? panic("A refused address") },
      ],
    });
    expect(decision.fulltext).toBeString();
    expect(decision.metadata).toMatchObject({
      [READ_OUTCOME_METADATA_KEY]: { type: "refused" },
    });
    expect(Object.keys(decision.sourceRawObjects ?? {})).toEqual(["document"]);

    rejectPublisherReads();
    expect(await reparse(replayInput(decision))).toMatchObject({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      status: "metadata-only",
      detail: "the stored record has no document object for document-1",
    });
  });
});

test("stored read failures retain their typed rejection across the adapter callback boundary", async () => {
  const record =
    parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
    panic("Missing test record");
  testFetchState.set(
    asFetchMock(async () => new Response(czUohsSyntheticPdf())),
  );
  const decision = await buildCzUohsDecision(record);
  const error = new StoredRawReadError({
    message: "Object store unavailable",
    key: "fixture",
    cause: "fixture",
    permanent: false,
  });
  rejectPublisherReads();
  expect(
    await rejectionOf(
      (async () =>
        await reparse({
          ...replayInput(decision),
          readObject: async () => Result.err(error),
        }))(),
    ),
  ).toBe(error);
});
