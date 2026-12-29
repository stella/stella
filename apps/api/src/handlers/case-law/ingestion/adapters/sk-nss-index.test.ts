import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  decodeSourceRawEnvelope,
  type IngestionResult,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { NO_SK_OMITTED_LINES } from "@stll/case-law-parsers/sk-courts";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  buildSkNssIndexDecision as uncheckedBuildSkNssIndexDecision,
  skNssIndexImport,
} from "@/api/handlers/case-law/ingestion/adapters/sk-nss-index";
import { skNssSentencesImport } from "@/api/handlers/case-law/ingestion/adapters/sk-nss-sentences";
import { checkSkDocument } from "@/api/handlers/case-law/ingestion/sk-document-check";
import { publisherSummaryOf } from "@/api/lib/case-law/publisher-summary";
import {
  buildSkNssSentences,
  builtSkNssIndexDecision,
  skNssIndexEntry,
  skNssIndexPdf,
  skNssIndexPdfPages,
} from "@/api/tests/helpers/sk-nss-index-fixture";

const buildSkNssIndexDecision = guardParser(uncheckedBuildSkNssIndexDecision);

const SENTENCES = skNssIndexEntry().record.legalSentences.map(
  ({ text }) => text,
);

const stored = (
  result: IngestionResult,
  sourceDocumentId = result.sourceDocumentId ?? null,
): StoredRawReparseInput => {
  const objects = new Map<string, Uint8Array>();
  const parts =
    decodeSourceRawEnvelope(result.sourceRaw ?? "") ??
    panic("The stored payload must be an envelope");
  const references = Object.fromEntries(
    Object.entries(result.sourceRawObjects ?? {}).map(
      ([part, { bytes, contentType }]) => {
        const location = `raw/${part}`;
        objects.set(location, bytes);
        return [
          part,
          {
            location,
            sha256: sha256Hex(bytes),
            byteLength: bytes.byteLength,
            contentType,
          },
        ];
      },
    ),
  );
  return {
    raw: new TextEncoder().encode(encodeSourceRawEnvelope(parts, references)),
    contentType: result.sourceRawContentType ?? null,
    caseNumber: result.caseNumber,
    sourceDocumentId,
    language: result.language,
    court: result.court,
    ecli: result.ecli ?? null,
    decisionDate: result.decisionDate ?? null,
    decisionType: result.decisionType ?? null,
    sourceUrl: result.sourceUrl ?? null,
    documentUrl: result.documentUrl ?? null,
    metadata: result.metadata,
    readObject: async (key) =>
      await Promise.resolve(Result.ok(objects.get(key) ?? null)),
  };
};

describe("court index decisions", () => {
  test("the decision is keyed by the complete ECLI and carries its document", async () => {
    const decision = await builtSkNssIndexDecision();
    expect(decision).toMatchObject({
      ecli: "ECLI:SK:NSSSR:2024:9600000001.1",
      sourceDocumentId: "ECLI:SK:NSSSR:2024:9600000001.1",
      caseNumber: "7Ssk/1/2024",
      court: "Najvyšší správny súd SR",
      country: "SVK",
      decisionDate: "2024-02-29",
    });
    // The sentence the second page goes on with, without that page's header.
    expect(decision.fulltext).toContain(
      "že žalobca nebol účastníkom predmetného konania",
    );
    expect(decision.sourceRawObjects?.["document-pdf"]?.bytes).toEqual(
      skNssIndexPdf(),
    );
  });

  test("the decision states neither the court's sentences nor its keywords", async () => {
    const { sourceRawObjects: _bytes, ...decision } =
      await builtSkNssIndexDecision();
    const everything = JSON.stringify(decision);
    for (const text of [...SENTENCES, "keyword a"]) {
      expect(everything).not.toContain(text);
    }
  });

  test("the document check reports a text that lost part of its PDF", async () => {
    const { documentAst } = await builtSkNssIndexDecision();
    const blocks = "blocks" in documentAst ? documentAst.blocks : [];
    const pageHeader = { pageNumber: 2, text: "2 7Ssk/1/2024" };
    const header = {
      omittedLines: { ...NO_SK_OMITTED_LINES, pageHeaders: [pageHeader] },
      decision: {
        court: "",
        caseNumber: "7Ssk/1/2024",
        ecli: null,
        decisionDate: null,
        identifikacneCislo: null,
        judge: null,
      },
    };
    const pdfBytes = skNssIndexPdf();
    expect(await checkSkDocument({ pdfBytes, blocks, header })).toEqual({
      status: "passed",
    });
    // A page has one header: a second one reported for it is missing text.
    const omittedLines = {
      ...NO_SK_OMITTED_LINES,
      pageHeaders: [pageHeader, pageHeader],
    };
    expect(
      await checkSkDocument({
        pdfBytes,
        blocks,
        header: { ...header, omittedLines },
      }),
    ).toEqual({ status: "failed", codes: ["UNACCOUNTED_PAGE_HEADER"] });
    expect(
      (
        await checkSkDocument({
          pdfBytes,
          blocks: blocks.slice(0, 2),
          header,
        })
      ).status,
    ).toBe("failed");
    expect(
      (
        await checkSkDocument({
          pdfBytes: new TextEncoder().encode("%PDF-1.7 unreadable"),
          blocks,
          header,
        })
      ).status,
    ).toBe("unchecked");
  });

  test("a document whose header names the judge is stored with that name", async () => {
    const entry = skNssIndexEntry();
    const { record } = entry;
    const table = [
      "Súd: Najvyšší správny súd SR",
      `Spisová značka: ${record.docket}`,
      `Identifikačné číslo súdneho spisu: ${record.fileNumber}`,
      "Dátum vydania rozhodnutia: 29. 02. 2024",
      "Meno a priezvisko sudcu, VSÚ: Sudca A",
      `ECLI: ${record.ecli}`,
    ].map((text) => ({ text }));
    const [first = [], ...rest] = skNssIndexPdfPages;
    const headed = skNssIndexPdf([[...table, ...first], ...rest]);
    const decision = await builtSkNssIndexDecision(entry, headed);
    expect(decision.metadata).toMatchObject({ judge: "Sudca A" });
    expect(decision.fulltext).not.toContain("Meno a priezvisko");
    expect(
      await skNssIndexImport.reparseStoredRaw(stored(decision)),
    ).toMatchObject({
      type: "parsed",
      result: { metadata: decision.metadata },
    });
  });

  test("the stored payload rebuilds the same decision", async () => {
    const decision = await builtSkNssIndexDecision();
    const reparsed = await skNssIndexImport.reparseStoredRaw(stored(decision));
    expect(reparsed).toMatchObject({
      type: "parsed",
      result: { fulltext: decision.fulltext, metadata: decision.metadata },
    });
    expect(
      await skNssIndexImport.reparseStoredRaw(
        stored(decision, "ECLI:SK:NSSSR:2024:9600000001.2"),
      ),
    ).toMatchObject({ type: "rejected", rejection: "identity-mismatch" });
  });

  test("a file whose page does not settle its text is refused, new and stored", async () => {
    const covered = new PdfFixture();
    const page = covered.addPage();
    page.drawText("WYROK", { x: 72, y: 700, size: 24 });
    page.drawRectangle({ x: 70, y: 707, width: 120, height: 20, gray: 1 });
    const bytes = covered.bytes();
    const detail = "The drawing does not settle the text of page 1 (5 letters)";

    const built = await buildSkNssIndexDecision(skNssIndexEntry(), bytes);
    expect(Result.isError(built) ? built.error : undefined).toMatchObject({
      reason: "rejected",
      message: detail,
    });

    const decision = await builtSkNssIndexDecision();
    const file =
      decision.sourceRawObjects?.["document-pdf"] ?? panic("no stored file");
    expect(
      await skNssIndexImport.reparseStoredRaw(
        stored({
          ...decision,
          sourceRawObjects: { "document-pdf": { ...file, bytes } },
        }),
      ),
    ).toEqual({ type: "rejected", rejection: "unsettled-document", detail });
  });
});

describe("court legal sentences", () => {
  test("the record holds them under its own key, never as decision text", () => {
    const sentences = buildSkNssSentences(skNssIndexEntry());
    const metadata: Record<string, unknown> = sentences.metadata;
    expect(metadata).toEqual({
      documentUrlStatus: "not-published-by-source",
      courtSentences: {
        ecli: "ECLI:SK:NSSSR:2024:9600000001.1",
        keywords: skNssIndexEntry().record.keywords,
        legalSentences: skNssIndexEntry().record.legalSentences,
      },
    });
    expect(sentences.fulltext).toBeUndefined();
    expect(JSON.stringify(sentences.textFields)).not.toContain(
      SENTENCES[0] ?? panic("The record must state a sentence"),
    );
    // Even read as a decision's metadata, no headnote comes out of it.
    expect(
      publisherSummaryOf({
        documentAst: null,
        metadata: sentences.metadata,
      }),
    ).toBeNull();
  });

  test("the stored payload rebuilds the same record", () => {
    const sentences = buildSkNssSentences(skNssIndexEntry());
    expect(skNssSentencesImport.reparseStoredRaw(stored(sentences))).toEqual(
      expect.objectContaining({ type: "parsed", result: sentences }),
    );
  });
});

/** Rows as the index may state them, with a field nobody has seen yet. */
const statedRow = fc
  .record({
    index: fc.integer({ min: 1, max: 9999 }),
    unknown: fc.jsonValue({ maxDepth: 2 }),
    votum: fc.option(fc.string()),
    origin: fc.option(fc.string()),
    keywords: fc.array(fc.constantFrom("keyword a", " keyword b ")),
    own: fc.option(fc.constantFrom("Own sentence A.", " Own sentence B. ", "")),
    collection: fc.option(fc.constantFrom("Collection sentence A.", "")),
    number: fc.option(fc.constantFrom("7/2024", "12/2023")),
    review: fc.option(fc.constantFrom("I. ÚS 1/2024")),
    special: fc.boolean(),
  })
  .map((stated) => {
    const texts = [stated.own, stated.collection];
    return skNssIndexEntry(stated.index, {
      nove_pole: stated.unknown,
      votum_anonymizovane: stated.votum,
      sud1stupna: stated.origin,
      hesla_pre_evidenciu: stated.keywords,
      pravna_veta: stated.own,
      ZR_pravna_veta: stated.collection,
      has_pravna_veta: texts.some((text) => text !== null && text !== ""),
      ZR_znacka: stated.number,
      is_zbierkove: stated.number !== null,
      us_spis: stated.review,
      is_preskumane_us: stated.review !== null,
      is_special_senat: stated.special,
    });
  });

const storedRowOf = (result: IngestionResult): unknown =>
  JSON.parse(
    decodeSourceRawEnvelope(result.sourceRaw ?? "")?.["index-record"] ??
      panic("The payload must hold its row"),
  );

describe("the publisher's row in the stored payload", () => {
  test("sk-nss-sentences stored row rebuilds the first build", async () => {
    await assertProperty(
      "sk-nss-sentences stored row rebuilds the first build",
      fc.property(statedRow, (entry) => {
        const built = buildSkNssSentences(entry);
        expect(JSON.stringify(storedRowOf(built))).toBe(
          JSON.stringify(entry.row),
        );
        expect(skNssSentencesImport.reparseStoredRaw(stored(built))).toEqual({
          type: "parsed",
          result: built,
        });
      }),
    );
  });

  test("sk-nss-index stored row rebuilds the first build", async () => {
    const pdf = skNssIndexPdf();
    await assertProperty(
      "sk-nss-index stored row rebuilds the first build",
      fc.property(statedRow, async (entry) => {
        const built = await builtSkNssIndexDecision(entry, pdf);
        const {
          hesla_pre_evidenciu: _keywords,
          keywords_clean: _cleanKeywords,
          pravna_veta: _own,
          ZR_pravna_veta: _collection,
          highlights: _highlights,
          ...kept
        } = entry.row;
        expect(JSON.stringify(storedRowOf(built))).toBe(JSON.stringify(kept));
        expect(
          await skNssIndexImport.reparseStoredRaw(stored(built)),
        ).toMatchObject({
          type: "parsed",
          result: {
            rawHash: built.rawHash,
            sourceRaw: built.sourceRaw,
            metadata: built.metadata,
            fulltext: built.fulltext,
            documentAst: built.documentAst,
          },
        });
      }),
      { numRuns: 15 },
    );
  });
});
