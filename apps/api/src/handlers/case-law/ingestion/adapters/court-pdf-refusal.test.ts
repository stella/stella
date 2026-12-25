import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  assemblePlKisDecision,
  plKisAdapter,
} from "@stll/case-law-adapters/pl-kis";
import {
  assemblePlSnDecision,
  plSnAdapter,
} from "@stll/case-law-adapters/pl-sn";
import { STORED_RAW_REPARSE_REJECTION } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { READ_OUTCOME_METADATA_KEY } from "@stll/case-law-ingestion-core/read-outcome";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { sha256Hex } from "@stll/sha256/bun";

import { CZ_UOHS_SYNTHETIC_LISTING } from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import { readCzIsirDocumentParagraphs } from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import { czNssAdapter } from "@/api/handlers/case-law/ingestion/adapters/cz-nss";
import {
  buildCzUohsDecision as uncheckedBuildCzUohsDecision,
  czUohsAdapter,
  parseCzUohsListing,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { skCourtsAdapter } from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import { skCourtsFixture } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { nssRecoveryFixture } from "@/api/tests/helpers/cz-nss-recovery";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const buildCzUohsDecision = guardParser(uncheckedBuildCzUohsDecision);
const testFetchState = createTestFetch();

/** A page whose drawing does not settle its five letters. */
const unsettledPdf = () => {
  const fixture = new PdfFixture();
  const page = fixture.addPage();
  page.drawText("WYROK", { x: 72, y: 700, size: 24 });
  page.drawRectangle({ x: 70, y: 707, width: 120, height: 20, gray: 1 });
  return fixture.bytes();
};
const REFUSAL = "The drawing does not settle the text of page 1 (5 letters)";

const rejectPublisherReads = () => {
  testFetchState.set(
    asFetchMock(async () => panic("A replay cannot ask the publisher")),
  );
};

const unsettledReplay = {
  type: "rejected",
  rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
  detail: REFUSAL,
} as const;

const readablePdf = () => {
  const fixture = new PdfFixture();
  fixture.addPage().drawText("Reasoning", { x: 72, y: 700, size: 12 });
  return fixture.bytes();
};

/** The row as stored, its files beside the envelope. */
const storedInput = (
  decision: IngestionResult,
  objects = decision.sourceRawObjects ?? {},
) => {
  const refs = Object.fromEntries(
    Object.entries(objects).map(([part, { bytes, contentType }]) => [
      part,
      {
        location: part,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
        contentType,
      },
    ]),
  );
  const parts =
    decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
    panic("Missing source envelope");
  return {
    raw: new TextEncoder().encode(encodeSourceRawEnvelope(parts, refs)),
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

/**
 * What each source makes of a file whose pages do not settle its text. A new
 * decision is stored without a text and says so on its row; a stored one stays
 * as it is, because the replay is rejected.
 */
describe("a court PDF that needs a person", () => {
  test("cz-nss: the new row states the unread document, the replay is rejected", async () => {
    const decision = await nssRecoveryFixture(
      () => new Response(unsettledPdf()),
    ).buildDecision();
    expect(decision.fulltext).toBeUndefined();
    expect(decision.isListingOnly).toBe(true);
    expect(decision.metadata[READ_OUTCOME_METADATA_KEY]).toMatchObject({
      type: "unavailable",
      scope: "document",
    });

    rejectPublisherReads();
    expect(
      await czNssAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      detail: REFUSAL,
    });
  });

  test("cz-uohs: the new row states the failed file, the replay is rejected", async () => {
    const record =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("Missing test record");
    testFetchState.set(asFetchMock(async () => new Response(unsettledPdf())));
    const decision = (await buildCzUohsDecision(record)).unwrap();
    const failed = {
      type: "failed",
      failures: [
        { type: "parse-failed", reason: expect.stringContaining(REFUSAL) },
      ],
    };
    expect(decision.fulltext).toBeUndefined();
    expect(decision.metadata["documentExtraction"]).toMatchObject(failed);

    rejectPublisherReads();
    expect(
      await czUohsAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual(unsettledReplay);
  });

  test.each([
    { refused: 0, text: undefined },
    { refused: 1, text: "Reasoning" },
  ])(
    "cz-uohs: no other file stands in for file $refused of two",
    async ({ refused, text }) => {
      const listed =
        parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
        panic("Missing test record");
      const file = listed.dokument.at(0) ?? panic("Missing test document");
      const second = file.url.replace(/(?=\.[a-z]+$)/u, "-2");
      const record = {
        ...listed,
        dokument: [file, { ...file, url: second }],
      };
      const refusedUrl = refused === 0 ? file.url : second;
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          return new Response(
            url === refusedUrl ? unsettledPdf() : readablePdf(),
          );
        }),
      );
      const decision = (await buildCzUohsDecision(record)).unwrap();
      expect(decision.fulltext).toBe(text);
      expect(decision.metadata["documentExtraction"]).toMatchObject({
        failures: [{ index: refused, type: "parse-failed" }],
      });

      rejectPublisherReads();
      expect(
        await czUohsAdapter.reparseStoredRaw?.(storedInput(decision)),
      ).toEqual(unsettledReplay);
    },
  );

  test("sk-courts: the replay is rejected", async () => {
    const decision = await skCourtsFixture().buildDecision();
    const objects = {
      "document-pdf": { bytes: unsettledPdf(), contentType: "application/pdf" },
    };
    rejectPublisherReads();
    expect(
      await skCourtsAdapter.reparseStoredRaw?.(storedInput(decision, objects)),
    ).toEqual({
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      detail: REFUSAL,
    });
  });

  test("cz-isir: the build fails by name", async () => {
    const read = await readCzIsirDocumentParagraphs(unsettledPdf());
    expect(Result.isError(read) ? read.error : undefined).toBe("unreadable");
  });

  test("pl-sn: the new row is marked, the replay is rejected", async () => {
    const item = { id: "TEST-1", sygnatura_sprawy: "I CSK 1/24" };
    const raw = Buffer.from(unsettledPdf()).toString("base64");
    const built = await assemblePlSnDecision({
      item,
      detail: null,
      documentBytes: unsettledPdf(),
      rawParts: {
        listing: JSON.stringify(item),
        document: JSON.stringify({ data: [{ data: { raw } }] }),
      },
    });
    if (built.type !== "built") {
      panic("Expected the record to build");
    }
    expect(built.decision.fulltext).toBeUndefined();
    expect(built.decision.metadata["documentStatus"] === "unreadable").toBe(
      true,
    );
    expect(
      await plSnAdapter.reparseStoredRaw?.(storedInput(built.decision)),
    ).toEqual(unsettledReplay);
  });

  test("pl-kis: the new row is marked, the replay is rejected", async () => {
    const row = {
      ID_INFORMACJI: "700050",
      KATEGORIA_INFORMACJI: ["Interpretacja indywidualna"],
      SYG: "0114-KDIP1-2.4012.700050.2024.1.AB",
      DT_WYD: "2010-03-05",
      AUTOR: ["Dyrektor Krajowej Informacji Skarbowej"],
    };
    const { decision } = await assemblePlKisDecision({
      row,
      rawParts: { listing: JSON.stringify(row) },
      pdfBytes: unsettledPdf(),
    });
    expect(decision.fulltext).toBeUndefined();
    expect(decision.metadata["documentStatus"] === "unreadable").toBe(true);
    expect(
      await plKisAdapter.reparseStoredRaw?.(storedInput(decision)),
    ).toEqual(unsettledReplay);
  });
});
