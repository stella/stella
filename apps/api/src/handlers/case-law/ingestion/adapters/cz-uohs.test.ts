import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import {
  DECISION_INSTANCE,
  DECISION_INSTANCE_METADATA_KEY,
  storedDecisionInstanceOf,
} from "@stll/api-contract/decision-instance";
import {
  ADAPTER_KEYS,
  ADAPTER_TIMEOUT,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  extractPdfBodyAndNotes,
  PDF_PARAGRAPH_START,
} from "@stll/case-law-parsers/pdf-bands";
import { ZipArchive } from "@stll/docx-core/zip";
import { isDocumentAst } from "@stll/legal-ast/document-ast";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { createTestClock } from "@stll/test-kit";

import {
  CZ_UOHS_SYNTHETIC_LISTING,
  czUohsSyntheticPdf,
} from "@/api/handlers/case-law/ingestion/adapters/__fixtures__/cz-uohs.synthetic";
import {
  buildCzUohsDecision as uncheckedBuildCzUohsDecision,
  CZ_UOHS_DOCUMENT_ABSENCE,
  CZ_UOHS_DOCUMENT_TIMEOUT_MS,
  CZ_UOHS_LISTING_TIMEOUT_MS,
  CZ_UOHS_PAGE_SIZE,
  CZ_UOHS_RTF_MAX_BYTES,
  czUohsAdapter,
  czUohsCollectionOf,
  czUohsDecisionIdentifiers,
  czUohsDocumentFormatOf,
  czUohsFileNumber,
  czUohsPrintedDecisionType,
  encodeCzUohsCursor,
  parseCzUohsDocument as uncheckedParseCzUohsDocumentPdf,
  parseCzUohsListing,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { czUohsInstanceOf } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-instance";
import {
  czUohsLetterheadDate,
  type CzUohsListedNumbers,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-letterhead";
import { extractCitations } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { planDecisionProjection } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { languageIdentityForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId } from "@/api/lib/branded-types";
import { publishedCaseLawDecisionIndexPredicateSql } from "@/api/lib/case-law/published-decisions-sql";
import { chunkDocument } from "@/api/lib/corpus-index/chunking";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { locateDecisionBlocks } from "@/api/mcp/case-law-decision-outline";
import { toPlainCorpusText } from "@/api/mcp/tool-utils";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const buildCzUohsAssembly = guardParser(uncheckedBuildCzUohsDecision);
/** A record whose every document read completed. */
const buildCzUohsDecision = async (
  ...args: Parameters<typeof uncheckedBuildCzUohsDecision>
) => (await buildCzUohsAssembly(...args)).unwrap();
const parseCzUohsDocument = guardParser(uncheckedParseCzUohsDocumentPdf);
const testFetchState = createTestFetch();

afterEach(() => {
  testFetchState.restore();
});

const records = async () => parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING);

/** A one-section RTF decision; Windows-1250 escapes: Č \'c8, Ú \'da, Í \'cd. */
const rtfOf = (body: string) =>
  Uint8Array.from(
    String.raw`{\rtf1\ansi\ansicpg1250\deff0{\fonttbl{\f0\froman Times;}}\pard\f0\fs24 ${body}}`,
    (character) => character.codePointAt(0) ?? 0,
  );
const PRINTED_TITLE = String.raw`USNESEN\'cd`;
const PRINTED_LETTERHEAD = String.raw`\'c8. j.: \'daOHS-S0001/2020/KS Brno 1. 2. 2020`;
/** A short decision printing its title and letterhead in its body. */
const PRINTED_IN_BODY = String.raw`${PRINTED_TITLE}\par ${PRINTED_LETTERHEAD}\par Text.\par `;
/** The same lines, but only as its notes: they state nothing about it. */
const PRINTED_IN_NOTES = String.raw`Text.{\footnote\chftn ${PRINTED_TITLE}}{\footnote\chftn ${PRINTED_LETTERHEAD}}\par `;

const CAPTURED_FOOTNOTES = {
  "cz-uohs-2026-R0137.pdf": [
    "Ve správním spise se nachází pod položkou č. 16.",
    "Ve správním spise se nachází pod položkou č. 17.",
    "Ve správním spise se nachází pod položkou č. 19.",
    "Ve správním spise se nachází pod položkou č. 20.",
    "Ve správním spise se nachází pod položkou č. 1.",
    "Pro posouzení zákonnosti postupu zadavatele je rozhodné znění zákona k okamžiku zahájení zadávacího řízení, a to vyjma ustanovení upravených zákonem č. 69/2025 Sb., a zákonem č. 238/2024 Sb. Postup ve správním řízení se řídí právními předpisy účinnými ke dni zahájení správního řízení.",
    "Ve správním spise se nachází pod položkou č. 18.",
    "Ve správním spise se nachází pod položkou č. 22.",
  ],
  "cz-uohs-2026-S0383.pdf": [
    ...[11, 33, 60, 75, 148, 76, 77, 78, 79, 80, 81, 82, 83, 84].map(
      (number) =>
        `Pozn. Úřadu: logový záznam č. ${number} ve výpisu z „Access logu“.`,
    ),
    "https://portal-vz.cz/elektronicke-zadavani-verejnych-zakazek/seznam-certifikovanych-el-nastroju-dle-zakona-c-134-2016- sb/",
  ],
} as const;

describe("ÚOHS JSON-LD", () => {
  test("maps every stated field and discriminates collections without a default", async () => {
    const listed = await records();
    const first = listed[0]!;
    expect(czUohsCollectionOf(first)).toBe("verejne-zakazky");
    expect(czUohsCollectionOf(listed[1]!)).toBe("hospodarska-soutez");
    expect(czUohsCollectionOf(listed[2]!)).toBe("verejna-podpora");
    expect(first).toEqual(
      expect.objectContaining({
        číslo_jednací: "90001/2026/163",
        spisová_značka: "R0901/2026/VZ",
        věc: { cs: "Fiktivní veřejná zakázka na dodávku techniky" },
        instance: ["https://uohs.gov.cz/cs/ciselniky/instance/2.html"],
      }),
    );
    expect(listed[1]!.datum_právní_moci).toBeUndefined();
    expect(czUohsCollectionOf(listed[3]!)).toBeUndefined();
  });

  test("a list the publisher leaves null reads as empty instead of failing the listing", async () => {
    const [first, ...rest] = await records();
    const parsed = parseCzUohsListing({
      rozhodnutí: [
        {
          ...first,
          instance: null,
          odbor: null,
          účastník: null,
          typ_řízení: null,
          typ_rozhodnutí: null,
          dokument: null,
        },
        ...rest,
      ],
    });

    expect(parsed).toHaveLength(rest.length + 1);
    expect(parsed[0]).toMatchObject({
      instance: [],
      odbor: [],
      účastník: [],
      typ_řízení: [],
      typ_rozhodnutí: [],
      dokument: [],
    });
  });

  test("a list that is neither a list nor null still fails the listing", async () => {
    const [first] = await records();

    expect(() =>
      parseCzUohsListing({ rozhodnutí: [{ ...first, dokument: "none" }] }),
    ).toThrow("Invalid type");
  });

  test("keeps a decision from an unknown department with no collection", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response("not found", { status: 404 })),
    );
    const unknown = (await records())[3]!;
    const decision = await buildCzUohsDecision(unknown);
    expect(decision.sourceDocumentId).toBe(unknown.iri);
    expect(decision.metadata["collection"]).toBeNull();
    expect(JSON.stringify(decision.metadata["department"])).toBe(
      JSON.stringify(unknown.odbor),
    );
  });

  test("an unchanged decision keeps its fingerprint across reads", async () => {
    const bytes = czUohsSyntheticPdf();
    testFetchState.set(asFetchMock(async () => new Response(bytes)));
    const record = (await records())[0]!;
    const first = await buildCzUohsDecision(record);
    const second = await buildCzUohsDecision(record);
    expect(second.rawHash).toBe(first.rawHash);
    expect(second.sourceRaw).toBe(first.sourceRaw);
  });

  test.each([
    ["cz-uohs-2026-R0137.pdf", "2026-10-12"],
    ["cz-uohs-2026-S0383.pdf", "2026-08-13"],
  ])(
    "reads the issue date from the letterhead of the captured %s",
    async (fixture, issued) => {
      const bytes = new Uint8Array(
        await Bun.file(
          new URL(`__fixtures__/${fixture}`, import.meta.url),
        ).arrayBuffer(),
      );
      testFetchState.set(asFetchMock(async () => new Response(bytes)));
      const decision = await buildCzUohsDecision((await records())[0]!);
      expect(decision.decisionDate).toBe(issued);
      expect(decision.metadata).toMatchObject({
        decisionDateSource: "document",
      });
      expect(decision.metadata["decisionDateAvailability"]).toBeUndefined();
    },
  );

  test.each([
    ["cz-uohs-2026-R0137.pdf", "rozhodnutí"],
    ["cz-uohs-2026-S0383.pdf", "rozhodnutí"],
  ])(
    "types the captured %s by its printed title, the chairman's included",
    async (fixture, type) => {
      const bytes = new Uint8Array(
        await Bun.file(
          new URL(`__fixtures__/${fixture}`, import.meta.url),
        ).arrayBuffer(),
      );
      testFetchState.set(asFetchMock(async () => new Response(bytes)));
      const decision = await buildCzUohsDecision((await records())[0]!);
      expect(String(decision.decisionType)).toBe(type);
    },
  );

  test("a document whose reader finds no letterhead date states the reader's miss, never the office's", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response(czUohsSyntheticPdf())),
    );
    const decision = await buildCzUohsDecision((await records())[0]!);
    expect(decision.fulltext).toContain("Fiktivni rozhodnuti");
    expect(decision.decisionDate).toBeUndefined();
    expect(JSON.stringify(decision.metadata["decisionDateAvailability"])).toBe(
      JSON.stringify({
        status: "not-found-by-reader",
        parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_UOHS],
        headersRead: true,
      }),
    );
  });

  test.each([
    ["cz-uohs-2026-R0137.pdf", CAPTURED_FOOTNOTES["cz-uohs-2026-R0137.pdf"]],
    ["cz-uohs-2026-S0383.pdf", CAPTURED_FOOTNOTES["cz-uohs-2026-S0383.pdf"]],
  ] as const)(
    "reads %s without page furniture and emits increasing paragraph numbers",
    async (fixture, expectedFootnotes) => {
      const bytes = new Uint8Array(
        await Bun.file(
          new URL(`__fixtures__/${fixture}`, import.meta.url),
        ).arrayBuffer(),
      );
      const ast = await parseCzUohsDocument(bytes, {
        caseNumber: fixture,
        sourceUrl: fixture,
      });
      expect(ast.blocks.length).toBeGreaterThan(10);
      const numbers = ast.blocks.flatMap((block) =>
        block.type === "paragraph" && block.number !== undefined
          ? [block.number]
          : [],
      );
      expect(numbers.slice(0, 3)).toEqual([1, 2, 3]);
      expect(numbers).toEqual(numbers.map((_, index) => index + 1));

      const notes = ast.blocks.filter(
        (block) =>
          block.type === "paragraph" && block.note?.type === "footnote",
      );
      const body = ast.blocks.filter(
        (block) => !(block.type === "paragraph" && block.note !== undefined),
      );
      const bodyJson = JSON.stringify(body);
      expect(notes.length).toBeGreaterThan(0);
      expect(notes.map(({ plainText }) => plainText)).toEqual([
        ...expectedFootnotes,
      ]);
      expect(notes.map(({ anchorId }) => anchorId).toSorted()).toEqual(
        [...bodyJson.matchAll(/"href":"#([^"]+)"/gu)]
          .map((match) => match[1]!)
          .toSorted(),
      );
      expect(new Set(notes.map(({ plainText }) => plainText)).size).toBe(
        notes.length,
      );
      for (const note of notes) {
        expect(note.plainText.length).toBeGreaterThan(0);
        expect(
          body.some(({ plainText }) => plainText.includes(note.plainText)),
        ).toBe(false);
      }
      const bodyText = body.map(({ plainText }) => plainText).join("\n");
      expect(bodyText).not.toContain("1/12 třída Kpt. Jaroše");
      // The footer counting the pages ("… soutěže 2/12") is one running line.
      expect(bodyText).not.toMatch(/hospodářské soutěže \d+\/\d+/u);
      expect(bodyText).not.toContain(
        "Ve správním spise se nachází pod položkou",
      );
    },
  );

  describe("a decision set with the docket as its running header", () => {
    const read = async (fixture: string) =>
      await parseCzUohsDocument(
        new Uint8Array(
          await Bun.file(
            new URL(`__fixtures__/${fixture}`, import.meta.url),
          ).arrayBuffer(),
        ),
        { caseNumber: fixture, sourceUrl: fixture },
      );
    const bodyOf = (ast: Awaited<ReturnType<typeof read>>) =>
      ast.blocks.filter(
        (block) => !(block.type === "paragraph" && block.note !== undefined),
      );
    const notesOf = (ast: Awaited<ReturnType<typeof read>>) =>
      ast.blocks.flatMap((block) =>
        block.type === "paragraph" && block.note !== undefined ? [block] : [],
      );

    test("corpus text keeps linked note labels separate from printed dates", async () => {
      const ast = await read("cz-uohs-2015-S0569.pdf");
      const datePair = /10\. 3\. 2016\S* a 29\. 4\. 2016\S*/u;
      const served =
        toPlainCorpusText({ blocks: ast.blocks, fulltext: null }) ?? "";
      const stored = ast.blocks.map(({ plainText }) => plainText).join("\n\n");
      const compat = toPlainCorpusText({
        blocks: ast.blocks,
        fulltext: stored,
      });
      const indexed = chunkDocument({ ast, fallbackText: "" })
        .map((chunk) => chunk.text)
        .join("\n\n");
      for (const projection of [served, compat, indexed]) {
        expect(projection?.match(datePair)?.[0]).toBe(
          "10. 3. 2016[5] a 29. 4. 2016[6]",
        );
      }
      const located = locateDecisionBlocks(ast.blocks, served).find(
        ({ text }) => datePair.test(text),
      );
      expect(located?.anchorId).toBe(
        ast.blocks.find(({ plainText }) => datePair.test(plainText))?.anchorId,
      );
      expect(located && served.slice(located.start, located.end)).toBe(
        located?.text,
      );
    });

    test.each([
      [
        "cz-uohs-2015-S0569.pdf",
        "Č.j.: ÚOHS-S0569/2015/KD-42098/2016/852/MAd",
        "UOHSX008YFQ5",
      ],
      [
        "cz-uohs-2018-R0003.pdf",
        "Č.j.: ÚOHS-R0003/2018/HS-31751/310/MHf",
        "UOHSX00BKPME",
      ],
    ] as const)(
      "%s keeps the running header and the barcode out of the text, and the barcode's payload in it",
      async (fixture, header, payload) => {
        const body = bodyOf(await read(fixture));
        const text = body.map(({ plainText }) => plainText).join("\n");
        expect(text).not.toContain(header);
        expect(text).not.toContain(`*${payload}*`);
        expect(body.at(0)?.plainText).toBe(payload);
        // The letterhead's own docket line, printed once, stays.
        expect(text).toContain(header.replace("Č.j.:", "Č. j.:"));
      },
    );

    test("a paragraph the running header cut at a page break reads whole", async () => {
      const text = bodyOf(await read("cz-uohs-2015-S0569.pdf"))
        .map(({ plainText }) => plainText)
        .join("\n");
      expect(text).toContain(
        "Praha 4, IČO 22671617, tím že, schválil dokument nazvaný",
      );
      expect(text).toContain(
        "o právním posouzení šetřeného případu Úřadem a předal mu také informace",
      );
    });

    test.each([
      [
        "cz-uohs-2018-R0003.pdf",
        "uvedených v její Příloze č. 1, a s účinností od",
        "11. února 2015",
      ],
      [
        "cz-uohs-2015-S0569.pdf",
        "jednání konaném v rámci správního řízení ve dnech",
        "29. 4. 2016",
      ],
      [
        "cz-uohs-2024-R0145.pdf",
        "v zadávacím řízení“ ze dne",
        "29. 8. 2024, které je ve správním spise",
      ],
    ] as const)(
      "%s: a date wrapped after its day goes on in its paragraph",
      async (fixture, sentence, date) => {
        const body = bodyOf(await read(fixture));
        expect(
          body.filter(({ plainText }) => plainText.startsWith(date)),
        ).toEqual([]);
        expect(
          body.find(({ plainText }) => plainText.includes(sentence))?.plainText,
        ).toContain(date);
      },
    );

    test("every footnote is a note, in order, and none is left in the text", async () => {
      const ast = await read("cz-uohs-2018-R0003.pdf");
      const notes = notesOf(ast);
      expect(notes.map(({ note }) => note?.label)).toEqual(
        Array.from({ length: 69 }, (_, index) => String(index + 1)),
      );
      // Set in two type sizes on one line, and once read as text.
      expect(notes.at(26)?.plainText).toBe(
        "Rozhodnutí Nejvyššího správního soudu ze dne 7. 4. 2006, č.j. 6 As 23/2005-66.",
      );
      const text = bodyOf(ast)
        .map(({ plainText }) => plainText)
        .join("\n");
      for (const { plainText } of notes) {
        expect(text).not.toContain(plainText);
      }
    });

    test("the footnotes are searchable text of the decision", async () => {
      const bytes = new Uint8Array(
        await Bun.file(
          new URL("__fixtures__/cz-uohs-2018-R0003.pdf", import.meta.url),
        ).arrayBuffer(),
      );
      testFetchState.set(asFetchMock(async () => new Response(bytes)));
      const decision = await buildCzUohsDecision((await records())[0]!);
      expect(decision.fulltext).toContain(
        "Rozhodnutí Nejvyššího správního soudu ze dne 7. 4. 2006, č.j. 6 As 23/2005-66.",
      );
    });

    test("a footnote's mark is a linked superscript, not a digit glued to its word", async () => {
      const body = bodyOf(await read("cz-uohs-2018-R0003.pdf"));
      expect(body.map(({ plainText }) => plainText)).toContain("II. ROZKLAD");
      const appeal = body.find(({ plainText }) =>
        plainText.startsWith("Účastník řízení podal proti všem výrokům"),
      );
      expect(
        appeal?.type === "paragraph" ? appeal.inlines.slice(0, 2) : [],
      ).toEqual([
        {
          type: "text",
          text: "Účastník řízení podal proti všem výrokům napadeného rozhodnutí včas rozklad",
        },
        {
          type: "link",
          href: "#footnote-2",
          children: [
            { type: "superscript", children: [{ type: "text", text: "2" }] },
          ],
        },
      ]);
    });

    test("the head matter's printed lines join into its paragraphs", async () => {
      const text = bodyOf(await read("cz-uohs-2018-R0003.pdf"))
        .map(({ plainText }) => plainText)
        .join("\n");
      expect(text).toContain(
        "č. j. ÚOHS-S0595/2016/VS-37308/2017/830/ESk ze dne 20. 12. 2017 podalo statutární město Karlovy Vary,",
      );
    });

    test("a sentence listing cited points runs on past a line-initial label", async () => {
      const body = bodyOf(await read("cz-uohs-2018-R0003.pdf"));
      // The printed line ends "písm. e), i), l)," and the next opens "m) a n)":
      // one sentence citing points of § 2, not a point of its own.
      expect(
        body.filter(({ plainText }) =>
          plainText.startsWith("m) a n) a loterií"),
        ),
      ).toEqual([]);
      expect(
        body.some(({ plainText }) =>
          plainText.includes("v § 2 písm. e), i), l), m) a n) a loterií"),
        ),
      ).toBe(true);
    });
  });

  test("keeps a raised reference immediately after its claim inside a line", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("first claim", { x: 72, y: 650, size: 12 });
    page.drawText("1", { x: 123, y: 652, size: 7 });
    page.drawText("; second claim", { x: 127, y: 650, size: 12 });
    page.drawText("Body text establishes the ordinary font size.", {
      x: 72,
      y: 620,
      size: 12,
    });
    page.drawText("1", { x: 72, y: 120, size: 7 });
    page.drawText("Source for the first claim.", { x: 72, y: 105, size: 8 });
    const saved = pdf.bytes();
    const extracted = await inspectPdfPages(saved);
    expect(extracted.at(0)?.text.replaceAll(/\s/gu, "")).toContain(
      "firstclaim1;secondclaim",
    );
    const ast = await parseCzUohsDocument(saved, {
      caseNumber: "synthetic-reference",
      sourceUrl: "synthetic-reference",
    });
    const paragraph = ast.blocks.find((block) =>
      block.plainText.includes("first claim"),
    );
    expect(paragraph?.type).toBe("paragraph");
    if (paragraph?.type !== "paragraph") {
      return;
    }
    expect(paragraph.inlines.slice(0, 3)).toEqual([
      { type: "text", text: "first claim" },
      {
        type: "link",
        href: "#footnote-1",
        children: [
          { type: "superscript", children: [{ type: "text", text: "1" }] },
        ],
      },
      {
        type: "text",
        text: "; second claim Body text establishes the ordinary font size.",
      },
    ]);
  });

  test("keeps a small unlabelled line atop the next page as text, never filed under a note", async () => {
    const pdf = new PdfFixture();
    const first = pdf.addPage({ size: "letter" });
    first.drawText("First body paragraph with a reference", {
      x: 72,
      y: 650,
      size: 12,
    });
    first.drawText("1", { x: 274, y: 654, size: 7 });
    first.drawText("1", { x: 72, y: 120, size: 7 });
    first.drawText("Note begins on the first page", { x: 72, y: 105, size: 8 });
    const second = pdf.addPage({ size: "letter" });
    second.drawText("and continues at the next page top.", {
      x: 72,
      y: 720,
      size: 8,
    });
    second.drawText("Body resumes here with ordinary text.", {
      x: 72,
      y: 650,
      size: 12,
    });
    second.drawText("Small body text after the body resumes.", {
      x: 72,
      y: 620,
      size: 8,
    });
    second.drawText("More ordinary body text establishes the body font size.", {
      x: 72,
      y: 590,
      size: 12,
    });
    const saved = pdf.bytes();
    const separated = await extractPdfBodyAndNotes(
      saved,
      PDF_PARAGRAPH_START.INDENT_OR_OUTDENT,
    );
    // The note's number on a line of its own, then its one line of text.
    expect(separated.notes).toMatchObject([
      { type: "text", footnote: { label: "1", noteId: "footnote-1" } },
      {
        type: "text",
        footnote: { label: "1", noteId: "footnote-1" },
        runs: [{ text: "Note begins on the first page" }],
      },
    ]);
    const ast = await parseCzUohsDocument(saved, {
      caseNumber: "synthetic-continuation",
      sourceUrl: "synthetic-continuation",
    });
    const notes = ast.blocks.filter(
      (block) => block.type === "paragraph" && block.note !== undefined,
    );
    expect(notes).toHaveLength(1);
    expect(notes.at(0)).toMatchObject({
      note: { type: "footnote", label: "1", noteId: "footnote-1" },
      plainText: "Note begins on the first page",
    });
    const bodyText = ast.blocks
      .filter((block) => block.type === "paragraph" && block.note === undefined)
      .map(({ plainText }) => plainText)
      .join(" ");
    expect(bodyText).not.toContain("Note begins");
    // Small type atop a page shows no note it continues: the reader keeps it
    // in the text rather than guess which note it belongs to.
    expect(bodyText).toContain("and continues at the next page top.");
    expect(bodyText).toContain("Small body text after the body resumes.");
  });

  test("joins a paragraph the page's counted footer broke", async () => {
    const bytes = new Uint8Array(
      await Bun.file(
        new URL("__fixtures__/cz-uohs-2026-R0137.pdf", import.meta.url),
      ).arrayBuffer(),
    );
    const ast = await parseCzUohsDocument(bytes, {
      caseNumber: "ÚOHS-R0137/2026/VZ",
      sourceUrl: "cz-uohs-2026-R0137.pdf",
    });
    // Page 2 opens mid-sentence ("Mgr. Martinou | Slaninovou") under page
    // 1's footer; no paragraph ends where the page did.
    expect(
      ast.blocks.filter(({ plainText }) => plainText.endsWith("Mgr. Martinou")),
    ).toEqual([]);
  });

  test("a document without numbered paragraphs gets no paragraph numbers", async () => {
    const ast = await parseCzUohsDocument(czUohsSyntheticPdf(), {
      caseNumber: "synthetic",
      sourceUrl: "synthetic",
    });
    expect(ast.blocks.length).toBeGreaterThan(0);
    expect(
      ast.blocks.some(
        (block) => block.type === "paragraph" && block.number !== undefined,
      ),
    ).toBe(false);
  });

  test("only the labelled letterhead date is the issue date", () => {
    const letterhead =
      "Č. j. ÚOHS-1/2026/163\nDatum, místo 12. 10. 2026, Brno\n";
    expect(czUohsLetterheadDate(letterhead)).toBe("2026-10-12");
    // A body date carries no place, and a date needs the letterhead label.
    expect(
      czUohsLetterheadDate("Datum, místo\nÚřad obdržel dne 5. 3. 2026 podnět"),
    ).toBeUndefined();
    expect(
      czUohsLetterheadDate("Rozhodnutí 12. 10. 2026, Brno"),
    ).toBeUndefined();
    // The label with an unreadable value does not borrow another date.
    expect(
      czUohsLetterheadDate(
        "Datum, místo neuvedeno\nPodnět ze dne 5. 3. 2026, Brno",
      ),
    ).toBeUndefined();
    expect(
      czUohsLetterheadDate("Datum, místo 31. 2. 2026, Brno"),
    ).toBeUndefined();
    expect(
      czUohsLetterheadDate(
        `${"x".repeat(2000)}Datum, místo 12. 10. 2026, Brno`,
      ),
    ).toBeUndefined();
  });

  test("reads the place and date on a docket's letterhead line", () => {
    expect(
      czUohsLetterheadDate(
        "ROZHODNUTÍ\nČ. j.:ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne:29. června 2012",
      ),
    ).toBe("2012-06-29");
    expect(
      czUohsLetterheadDate(
        "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne 1. 7. 2012",
      ),
    ).toBe("2012-07-01");
  });

  test.each([
    "Citované rozhodnutí Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne:29. června 2012",
    "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne:\n29. června 2012",
    "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne:31. června 2012",
    "Citované rozhodnutí Č. j.: ÚOHS-37007/2024/163 Brno 1. 10. 2024",
    "S 40/99-890/99-210dne 19. května 1999",
  ])("rejects a cited, split or malformed V Brně date: %s", (text) => {
    expect(czUohsLetterheadDate(text)).toBeUndefined();
  });

  test.each([
    // Real letterheads: a note on the decision's review cites another
    // decision and its date above the letterhead's own place and date.
    [
      "Rozhodnutí bylo změněno rozhodnutím předsedy ÚOHS č. j. 2R 28/02 – Hr ze dne 28. 11. 2003.\nČ. j.: S 55/02-151/2277/SP \t V Brně dne 10. května 2002\nÚřad pro ochranu hospodářské soutěže ve správním řízení zahájeném dne 12.3.2002",
      "2002-05-10",
    ],
    [
      "Rozhodnutí bylo změněno rozhodnutím předsedy ÚOHS č.j. 3R 11/02-Ku ze dne 13.5.2002\nÚŘAD PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE\n601 56 Brno, Joštova 8\nROZHODNUTÍ\nČ. j.: S 011-R/02-125/140/Ná\nV Praze dne 18. 3. 2002",
      "2002-03-18",
    ],
    [
      "Toto rozhodnutí nabylo právní moci dne 7. 12. 2009.\nČ.j. UOHS-R 78/2009/HS-15406/2009/310/JMa 30. listopadu2009\nV řízení o rozkladu, který proti usnesení Úřadu pro ochranu hospodářské soutěže\nč.j.ÚOHS-S170/2008-5086/2009/850 ze dne 29. 4. 2009 ve věci",
      "2009-11-30",
    ],
    // A cited reference with its place and date above the letterhead.
    [
      "Citované rozhodnutí Č. j.: ÚOHS-37007/2024/163 Brno 1. 10. 2024\nČíslo jednací: ÚOHS-40576/2022/162 Brno 20. 12. 2022",
      "2022-12-20",
    ],
  ])("reads the letterhead's date below a cited one: %s", (text, iso) => {
    expect(czUohsLetterheadDate(text)).toBe(iso);
  });

  test.each([
    [
      "ROZHODNUTÍ Číslo jednací: ÚOHS-37007/2024/163 Brno 1. 10. 2024\nÚřad přezkoumal rozsudkem Krajského soudu v\nBrně dne 12. 3. 2023 zrušené rozhodnutí",
      "2024-10-01",
    ],
    [
      "S 40/99 - 890/99-210 19. května 1999\nÚřad podle rozsudku Vrchního soudu v\nPraze dne 3. 2. 1998",
      "1999-05-19",
    ],
    [
      "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr\nÚřad podle rozsudku Krajského soudu v\nBrně dne 12. 3. 2011",
      undefined,
    ],
  ])("never reads a place wrapped after running text's v: %s", (text, iso) => {
    expect(czUohsLetterheadDate(text)).toBe(iso);
  });

  test.each([
    // Older letterheads print the place on its own line under the reference,
    // and text layers drop the gap after "dne".
    "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr\n\nV Brně dne:29. června 2012",
    "Č. j.: ÚOHS-R17/2005-1984/2012/320/ADr V Brně dne29. června 2012",
    "Č. j.:ÚOHS-R17/2005-1984/2012/320/ADr V Brnědne29. června 2012",
  ])("reads the letterhead's place line: %s", (text) => {
    expect(czUohsLetterheadDate(text)).toBe("2012-06-29");
  });

  const referenceDateHeadings = (date: string) => [
    `Číslo jednací: ÚOHS-40576/2022/162 Brno ${date}`,
    `Číslo jednací: ÚOHS-40576/2022/162 V Brně dne ${date}`,
    `Spisová značka: ÚOHS-R0143/2022/VZ\u00a0V\u00a0Brně\u00a0dne:\u00a0${date}`,
  ];

  test.each([
    ["2 0. 12. 2022", "2022-12-20"],
    ["2  0. 12. 2022", "2022-12-20"],
    ["20. 1\u00a02. 2022", "2022-12-20"],
    ["20. 12. 20\t2\u202f2", "2022-12-20"],
    ["2 9. 0 2. 2 0 2 4", "2024-02-29"],
  ])("reads horizontal digit gaps in the labelled date %s", (date, iso) => {
    expect(czUohsLetterheadDate(`Datum, místo ${date}, Brno`)).toBe(iso);
    for (const heading of referenceDateHeadings(date)) {
      expect(czUohsLetterheadDate(heading), heading).toBe(iso);
    }
  });

  test.each([
    "1. 13. 2012",
    "29. 2. 2011",
    "2 9. 2. 2 0 2 3",
    "2\n0. 12. 2022",
    "20. 1\n2. 2022",
    "20. 12. 20\n22",
    "20. 12. 2 0 2 2 3",
    "2 0. 12. 2022/162",
    "2 0. prosince 2022",
  ])("rejects malformed or impossible issue date %s", (date) => {
    for (const heading of referenceDateHeadings(date)) {
      expect(czUohsLetterheadDate(heading), heading).toBeUndefined();
    }
  });

  test("does not promote a cited date with spaced digits to the issue date", () => {
    expect(
      czUohsLetterheadDate(
        "Podnět odkazuje na rozhodnutí ÚOHS-40576/2022/162 ze dne 2 0. 12. 2022 v Brně",
      ),
    ).toBeUndefined();
  });

  test("the date of legal force is not the decision date", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response("not found", { status: 404 })),
    );
    const record = (await records())[0]!;
    const decision = await buildCzUohsDecision(record);
    expect(decision.decisionDate).toBeUndefined();
    expect(JSON.stringify(decision.metadata["legalForceDate"])).toBe(
      JSON.stringify(record.datum_právní_moci?.datum),
    );
  });

  test("the file number keeps its year in both export layouts", () => {
    // Older export rows state only the serial and carry the whole file
    // number at the head of the reference number.
    expect(
      czUohsFileNumber({
        spisová_značka: "R0003",
        číslo_jednací: "R0003/2018/HS-31751/310/MHf",
      }),
    ).toBe("ÚOHS-R0003/2018/HS");
    expect(
      czUohsFileNumber({
        spisová_značka: "S0196/2026/KS",
        číslo_jednací: "14168/2026/890",
      }),
    ).toBe("ÚOHS-S0196/2026/KS");
    // The same serial in two years names two files.
    const [first] = czUohsDecisionIdentifiers({
      spisová_značka: "R0003",
      číslo_jednací: "R0003/2018/HS-31751/310/MHf",
    });
    const [second] = czUohsDecisionIdentifiers({
      spisová_značka: "R0003",
      číslo_jednací: "R0003/2017/VZ-12345/2017/321/ABc",
    });
    expect(first.value).not.toBe(second.value);
    // The decision's own number may follow without a hyphen.
    expect(
      czUohsFileNumber({
        spisová_značka: "S817,818,819",
        číslo_jednací: "S817,818,819/2014/VZ 26112/2014/533/ZPr",
      }),
    ).toBe("ÚOHS-S817,818,819/2014/VZ");
    expect(
      czUohsFileNumber({
        spisová_značka: "R4",
        číslo_jednací: "R4/2016/VZ29770/2016/321/TNo",
      }),
    ).toBe("ÚOHS-R4/2016/VZ");
    expect(
      czUohsFileNumber({
        spisová_značka: "R449,450",
        číslo_jednací: "R449,450/2015/38132/2016/321/EDy/HBa",
      }),
    ).toBe("ÚOHS-R449,450/2015");
    expect(
      czUohsFileNumber({
        spisová_značka: "S0049",
        číslo_jednací: "S0049/2013",
      }),
    ).toBe("ÚOHS-S0049/2013");
    // A serial the reference does not extend is kept as stated.
    expect(
      czUohsFileNumber({
        spisová_značka: "S0904",
        číslo_jednací: "1/2026/500",
      }),
    ).toBe("ÚOHS-S0904");
  });

  describe("identity from the decision's own letterhead", () => {
    test.each<{
      record: CzUohsListedNumbers;
      body: string | undefined;
      fileNumber: string;
      references: readonly `ÚOHS-${string}`[];
    }>([
      // The export states the serial; the agenda form names the file.
      {
        record: { spisová_značka: "S0245", číslo_jednací: "VZ/S0245/00" },
        body: "ROZHODNUTÍ\nČ.j.: S 245-R/00-1616/140/Hs\nV Praze dne 27.11.2000\n",
        fileNumber: "ÚOHS-VZ/S0245/00",
        // The export's reference is only the file number: no document.
        references: ["ÚOHS-S 245-R/00-1616/140/Hs"],
      },
      // A letterhead reference without its year leaves the export's.
      {
        record: { spisová_značka: "S195", číslo_jednací: "VZ/S195/01" },
        body: "Č. j. S 195/-153/4519/01-GS V Brně dne 13. listopadu 2001\n",
        fileNumber: "ÚOHS-VZ/S195/01",
        references: [],
      },
      {
        record: {
          spisová_značka: "S016",
          číslo_jednací: "S16/2011/VZ-3716/2011/520/JMa",
        },
        body: "USNESENÍ\nČ. j.:ÚOHS-S16/2011/VZ-3716/2011/520/JMa V Brně dne: 11. 3. 2011\n",
        fileNumber: "ÚOHS-S16/2011/VZ",
        references: ["ÚOHS-S16/2011/VZ-3716/2011/520/JMa"],
      },
      // The two fields swapped: the letterhead and the reference field agree.
      {
        record: {
          spisová_značka: "21701/2020/321/HBa",
          číslo_jednací: "R0096/2020/VZ",
        },
        body: "ROZHODNUTÍ\nSpisová značka:\nÚOHS-R0096/2020/VZ\nČíslo jednací:\nÚOHS-21701/2020/321/HBa Brno 16. července 2020\n",
        fileNumber: "ÚOHS-R0096/2020/VZ",
        references: ["ÚOHS-21701/2020/321/HBa"],
      },
      // A fuller letterhead adds the section; the export's spelling stays on
      // a tie ("S005" against the printed "S 5").
      {
        record: { spisová_značka: "S0312", číslo_jednací: "S0312/2021" },
        body: "Č. j.: ÚOHS-S0312/2021/KS-12345/2021/840/AB Brno 1. 9. 2021\n",
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: ["ÚOHS-S0312/2021/KS-12345/2021/840/AB"],
      },
      {
        record: { spisová_značka: "S005", číslo_jednací: "VP/S005/01-160" },
        body: "Č.j.: VP/S 5/01-160 V Brně dne 21. února 2001\n",
        fileNumber: "ÚOHS-VP/S005/01",
        references: ["ÚOHS-VP/S 5/01-160", "ÚOHS-VP/S005/01-160"],
      },
      // A bare serial is a serial; the export's reference names its file.
      {
        record: { spisová_značka: "0703", číslo_jednací: "VZ/S0703/02" },
        body: undefined,
        fileNumber: "ÚOHS-VZ/S0703/02",
        references: [],
      },
      // A stated agenda form is a reading too, and outranks a shorter one.
      {
        record: { spisová_značka: "VZ/S0245/00", číslo_jednací: "" },
        body: "Č.j.: S 245-R/00-1616/140/Hs\nV Praze dne 27.11.2000\n",
        fileNumber: "ÚOHS-VZ/S0245/00",
        references: ["ÚOHS-S 245-R/00-1616/140/Hs"],
      },
      // A labelled line citing another file is passed over for the next.
      {
        record: { spisová_značka: "S0312", číslo_jednací: "S0312/2021" },
        body: "Č. j.: ÚOHS-R0150/2021/HS-1/2021/310/AB\nČ. j.: ÚOHS-S0312/2021/KS-12345/2021/840/AB Brno 1. 9. 2021\n",
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: ["ÚOHS-S0312/2021/KS-12345/2021/840/AB"],
      },
      // Running text citing the file is no letterhead line.
      {
        record: {
          spisová_značka: "S0312/2021/KS",
          číslo_jednací: "S0312/2021/KS-22222/2021/840/AB",
        },
        body: "Navazuje na usnesení č. j. ÚOHS-S0312/2021/KS-11111/2021/840/AB\nČíslo jednací: ÚOHS-S0312/2021/KS-22222/2021/840/AB Brno 1. 9. 2021\n",
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: ["ÚOHS-S0312/2021/KS-22222/2021/840/AB"],
      },
      // Zero-width spaces and a U+2010 hyphen never reach the identity.
      {
        record: {
          spisová_značka: "S0312",
          číslo_jednací: "S​0312/2021/KS-1/2021",
        },
        body: "Č. j.: ÚOHS‐S0312/2021/KS-1/2021 Brno 1. 9. 2021\n",
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: ["ÚOHS-S0312/2021/KS-1/2021"],
      },
      // A word after a spaced dash is no part of the reference.
      {
        record: {
          spisová_značka: "S0876/2023/KS",
          číslo_jednací: "00750/2024/873",
        },
        body: "Spisová značka: ÚOHS-S0876/2023/KS – rozhodnutí\n",
        fileNumber: "ÚOHS-S0876/2023/KS",
        references: ["ÚOHS-00750/2024/873"],
      },
      // Any register: a "V" file takes its section from the letterhead.
      {
        record: {
          spisová_značka: "V0007/2021",
          číslo_jednací: "02524/2021/500/AIv",
        },
        body: "Spisová značka: ÚOHS-V0007/2021/PV Brno 21.01.2021\n",
        fileNumber: "ÚOHS-V0007/2021/PV",
        references: ["ÚOHS-02524/2021/500/AIv"],
      },
      // A serial typo in the export is outvoted where the letterhead and the
      // export's reference name the same file.
      {
        record: {
          spisová_značka: "S0699",
          číslo_jednací: "S0669/2019/VZ-1/2019/500/AB",
        },
        body: "Č. j.: ÚOHS-S0669/2019/VZ-1/2019/500/AB Brno 2. 1. 2019\n",
        fileNumber: "ÚOHS-S0669/2019/VZ",
        references: ["ÚOHS-S0669/2019/VZ-1/2019/500/AB"],
      },
      // Without the letterhead nothing outvotes the stated serial.
      {
        record: {
          spisová_značka: "S0699",
          číslo_jednací: "S0669/2019/VZ-1/2019/500/AB",
        },
        body: undefined,
        fileNumber: "ÚOHS-S0699",
        references: ["ÚOHS-S0669/2019/VZ-1/2019/500/AB"],
      },
      // A serial alone vouches for no year its letterhead lines disagree on.
      {
        record: { spisová_značka: "S0245", číslo_jednací: "777/140/Hs" },
        body: "Č.j.: S 245/99-100/140/Hs\nČ.j.: S 245/00-1616/140/Hs\n",
        fileNumber: "ÚOHS-S0245",
        references: ["ÚOHS-777/140/Hs"],
      },
      // A serial stated without its register names that number in any.
      {
        record: { spisová_značka: "0096", číslo_jednací: "555/2020/321" },
        body: "Č. j.: ÚOHS-R0096/2020/VZ-555/2020/321 Brno 1. 2. 2020\n",
        fileNumber: "ÚOHS-R0096/2020/VZ",
        references: ["ÚOHS-R0096/2020/VZ-555/2020/321", "ÚOHS-555/2020/321"],
      },
      // An appeal decision's letterhead keeps the file its siblings name.
      {
        record: { spisová_značka: "S0245", číslo_jednací: "S0245/00" },
        body: "Č.j.: VZ/S 245-R/00-1616/140/Hs\n",
        fileNumber: "ÚOHS-VZ/S0245/00",
        references: ["ÚOHS-VZ/S 245-R/00-1616/140/Hs"],
      },
      // A whole reference in the file-number field stays a reference.
      {
        record: {
          spisová_značka: "S0312/2021/KS-12345/2021/840/AB",
          číslo_jednací: "99/2021/840",
        },
        body: undefined,
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: [
          "ÚOHS-99/2021/840",
          "ÚOHS-S0312/2021/KS-12345/2021/840/AB",
        ],
      },
      // Only the first twelve lines are the letterhead.
      {
        record: { spisová_značka: "S0312", číslo_jednací: "S0312/2021" },
        body: `${"text\n".repeat(12)}Č. j.: ÚOHS-S0312/2021/KS-1/2021\n`,
        fileNumber: "ÚOHS-S0312/2021",
        references: [],
      },
      // The document number may follow the file number after a space alone.
      {
        record: { spisová_značka: "S817,818,819/2014", číslo_jednací: "" },
        body: "Č. j.: ÚOHS-S817,818,819/2014/VZ 26112/2014/533/ZPr Brno 1. 10. 2014\n",
        fileNumber: "ÚOHS-S817,818,819/2014/VZ",
        references: ["ÚOHS-S817,818,819/2014/VZ 26112/2014/533/ZPr"],
      },
      // A joined file names its whole list: one sharing only the first serial
      // is another proceeding.
      {
        record: { spisová_značka: "S9,249/2005", číslo_jednací: "" },
        body: "Č. j.: S9,336/2005/VZ-88/2005\n",
        fileNumber: "ÚOHS-S9,249/2005",
        references: [],
      },
      // Four-digit years compare in full.
      {
        record: { spisová_značka: "S245/2000", číslo_jednací: "" },
        body: "Č. j.: S245/1900/KS-88/1900\n",
        fileNumber: "ÚOHS-S245/2000",
        references: [],
      },
      // A line with the file number alone comes before the labelled reference.
      {
        record: { spisová_značka: "S0312/2021", číslo_jednací: "" },
        body: "Spisová značka: ÚOHS-S0312/2021/KS\nČ. j.: ÚOHS-S0312/2021/KS-12345/2021/840/AB\n",
        fileNumber: "ÚOHS-S0312/2021/KS",
        references: ["ÚOHS-S0312/2021/KS-12345/2021/840/AB"],
      },
      // Real letterheads: a sentence citing the file wraps its reference onto
      // the next line, which is no letterhead line.
      {
        record: {
          spisová_značka: "S0321/2026/OD",
          číslo_jednací: "18786/2026/400",
        },
        body: [
          "Č. j. ÚOHS-18786/2026/400",
          "Sp. zn. ÚOHS-S0321/2026/OD",
          "Datum, místo 26. 5. 2026, Brno",
          "ROZHODNUTÍ",
          "ÚŘADU PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE",
          "Úřad pro ochranu hospodářské soutěže jako orgán příslušný k výkonu státní správy ve věcech drah",
          "podle ustanovení § 54 odst. 1 zákona č. 266/1994 Sb., o dráhách, ve správním řízení sp. zn. ÚOHS-",
          "S0321/2026/ODzahájeném dne 11. 5. 2026, jehož účastníky jsou:",
        ].join("\n"),
        fileNumber: "ÚOHS-S0321/2026/OD",
        references: ["ÚOHS-18786/2026/400"],
      },
      {
        record: {
          spisová_značka: "S426,427,428,429",
          číslo_jednací: "S426,427,428,429/2014/VZ-17933/2014/523/Krk",
        },
        body: [
          "ROZHODNUTÍ",
          "Č.j.:ÚOHS-S426,427,428,429/2014/VZ- Brno 22. srpna 2014",
          "17933/2014/523/Krk",
          "",
          "Úřad pro ochranu hospodářské soutěže, jako orgán příslušný podle ust. § 112 zákona č. 137/2006",
          "Sb., o veřejných zakázkách, ve znění pozdějších předpisů, ve společném správním řízení vedeném",
          "pod sp. zn. S426,427,428,429/2014/VZ, které bylo spojeno usnesením č. j. ÚOHS-",
          "S426,427,428,429/2014/VZ-11837/2014/523/Krk ze dne 11. 6. 2014 a které se týká správních",
        ].join("\n"),
        fileNumber: "ÚOHS-S426,427,428,429/2014/VZ",
        references: ["ÚOHS-S426,427,428,429/2014/VZ-17933/2014/523/Krk"],
      },
      // A letterhead's label alone on its line opens no sentence.
      {
        record: { spisová_značka: "S16/2011", číslo_jednací: "" },
        body: "Č. j.\nÚOHS-S16/2011/VZ-3716/2011/520/JMa\n",
        fileNumber: "ÚOHS-S16/2011/VZ",
        references: ["ÚOHS-S16/2011/VZ-3716/2011/520/JMa"],
      },
      {
        record: { spisová_značka: "R0096/2020", číslo_jednací: "" },
        body: "Spisová značka ÚOHS-\nR0096/2020/VZ-12/2020\n",
        fileNumber: "ÚOHS-R0096/2020/VZ",
        references: ["ÚOHS-R0096/2020/VZ-12/2020"],
      },
      // A real letterhead whose text layer drops the office prefix's accent.
      {
        record: { spisová_značka: "R78/2009/HS", číslo_jednací: "" },
        body: "Č.j. UOHS-R 78/2009/HS-15406/2009/310/JMa 30. listopadu2009\n",
        fileNumber: "ÚOHS-R78/2009/HS",
        references: ["ÚOHS-R 78/2009/HS-15406/2009/310/JMa"],
      },
    ])("$record.číslo_jednací", ({ record, body, fileNumber, references }) => {
      expect(czUohsFileNumber(record, body)).toBe(fileNumber);
      const [file, ...rest] = czUohsDecisionIdentifiers(record, body);
      expect(file).toEqual({
        type: "authority-decision-number",
        value: fileNumber,
      });
      expect(rest).toEqual(
        references.map((value) => ({
          type: "authority-reference-number",
          value,
        })),
      );
    });

    test("a reference cited in the letterhead never names another file", () => {
      // The letterhead names another proceeding than the export's serial.
      const record = {
        spisová_značka: "V0156/2019/VZ",
        číslo_jednací: "12345/2019/500",
      };
      expect(
        czUohsFileNumber(
          record,
          "Č. j.: ÚOHS-S0061,0087/2019/VZ-1/2019 Brno 2. 1. 2019\n",
        ),
      ).toBe("ÚOHS-V0156/2019/VZ");
      // Two years for one serial: the export's own reference stands.
      expect(
        czUohsFileNumber(
          {
            spisová_značka: "S0110",
            číslo_jednací: "S0110/2016/Ks-1/2016/800/AB",
          },
          "Č. j.: ÚOHS-S0110/2017/KS-2/2017/800/AB Brno 2. 1. 2017\n",
        ),
      ).toBe("ÚOHS-S0110/2016/Ks");
    });

    test("with no letterhead the export reading stands", () => {
      expect(
        czUohsFileNumber({
          spisová_značka: "R4",
          číslo_jednací: "R4/2016/VZ29770/2016/321/TNo",
        }),
      ).toBe("ÚOHS-R4/2016/VZ");
      expect(
        czUohsFileNumber({
          spisová_značka: "S0904",
          číslo_jednací: "1/2026/500",
        }),
      ).toBe("ÚOHS-S0904");
    });
  });

  test.each([
    ["Č.j.: S 245-R/00-1616/140/Hs\nV Praze dne 27.11.2000\n", "2000-11-27"],
    ["Č.j.: VP/S 5/01-160 V Brně dne 21. února 2001\n", "2001-02-21"],
    ["Č. j. VZ/S9/05-152/1131/05-KV VBrně d ne 9. března 2005\n", "2005-03-09"],
    ["Brno: 8. července 2015\n", "2015-07-08"],
    ["S 40/99 - 890/99-210 19. května 1999\nÚřad pro ochranu", "1999-05-19"],
    ["ÚOHS-05086/2020/840/MWi Brno 14. 2. 2020\n", "2020-02-14"],
    [
      "Č. j.:ÚOHS-S180/2012/VZ-14446/2012/520/JOn V Brnědne2. srpna 2012",
      "2012-08-02",
    ],
    [
      "Č. j.:ÚOHS-S404/2012/VZ-1323/2013/512/JHl Brno21.ledna2013",
      "2013-01-21",
    ],
    [
      "ROZHODNUTÍ Číslo jednací: ÚOHS-37007/2024/163 Brno 1. 10. 2024",
      "2024-10-01",
    ],
    ["Číslo jednací: ÚOHS-37007/2024/163 Brno:\n1. 10. 2024", "2024-10-01"],
    ["V Brně dne 2. února 2001 1", "2001-02-02"],
    // Constructed: a second label, and an officer's mark after a space.
    [
      "Spisová značka: ÚOHS-S0016/2011/VZ Číslo jednací: ÚOHS-3716/2011/520/JMa V Brně dne 11. 3. 2011",
      "2011-03-11",
    ],
    [
      "Č. j.: 1616/140/Hs sp. zn. S 245/00 V Praze dne 27.11.2000",
      "2000-11-27",
    ],
    ["Č. j.: S 40/99 - 890/99-210 če V Brně dne 19. 5. 1999", "1999-05-19"],
  ])("reads the issue date beside the place alone: %s", (text, iso) => {
    expect(czUohsLetterheadDate(text)).toBe(iso);
  });

  test.each([
    // A legal-force stamp carries no place.
    "Rozhodnutí nabylo právní moci dne 5. 3. 2001\nČ.j.: S 1/01-1/01\n",
    "v řízení zahájeném dne 11.1.2001 na základě žádosti",
    "V Brně dne 31. 2. 2001",
    // A lowercase "v" before the city is running text.
    "sp. zn. S 12/01 vydanému v Brně dne 3. 1. 2001",
    // Constructed (the cached corpus prints no such line): a city and a date
    // after running text on a line a reference opens.
    "Č. j.: S 12/01 účastník ABC, Praha 4. 5. 2001 a další",
    "ÚOHS-S12/2001/VZ-1/2001 se sídlem Brno 4. 5. 2001 a další",
    // A reference line's date after a word or after "dne" is a cited one.
    "S 40/99 z 19. května 1999",
    "S 40/99 ze d ne 19. května 1999",
  ])("reads no issue date without its place: %s", (text) => {
    expect(czUohsLetterheadDate(text)).toBeUndefined();
  });

  test.each([
    `Č.j.${" ".repeat(1496)}`,
    `Č. j.: ${"A ".repeat(740)}`,
    `Č. j.: ${"1 ".repeat(740)}`,
    `V Brně${" ".repeat(1494)}`,
    `S1${"1".repeat(1498)}`,
    `Č. j.: ${"S1/2001-".repeat(186)}`,
    "V Brně dne ".repeat(136),
  ])("reads a hostile letterhead without backtracking: %#", (text) => {
    // A pattern that backtracks over these heads runs for seconds and trips
    // the test timeout; the linear reading answers at once.
    expect(czUohsLetterheadDate(text)).toBeUndefined();
    expect(
      czUohsFileNumber(
        { spisová_značka: "S1", číslo_jednací: "S1/2001" },
        text,
      ),
    ).toBe("ÚOHS-S1/2001");
  });

  test("leaves out a reference number past the identifier bound", async () => {
    // A joined proceeding: the listed file number is shortened, the
    // reference number names every joined file.
    const serials = Array.from({ length: 60 }, (_, index) =>
      String(100 + index).padStart(4, "0"),
    );
    const [first] = await records();
    const record = {
      ...first!,
      spisová_značka: `S${serials.slice(0, 20).join(",")}...`,
      číslo_jednací: `S${serials.join(",")}/2014/VZ-12345/2014/513/ABc`,
      dokument: [],
    };

    expect(czUohsDecisionIdentifiers(record)).toHaveLength(1);
    // The full serial list runs past the bound too: the export's shortened
    // value stays the file number.
    expect(czUohsFileNumber(record)).toBe(`ÚOHS-${record.spisová_značka}`);
    const decision = await buildCzUohsDecision(record);
    expect(sanitizeResult(decision).isOk()).toBe(true);
    // A reference within the bound stays a lookup key.
    expect(
      czUohsDecisionIdentifiers({
        spisová_značka: "S817,818,819",
        číslo_jednací: "S817,818,819/2014/VZ 26112/2014/533/ZPr",
      }),
    ).toHaveLength(2);
  });

  test("reads the date beside the reference number in older letterheads", () => {
    expect(
      czUohsLetterheadDate(
        "PŘEDSEDA ÚŘADU PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE\nROZHODNUTÍ\nČ. j.: ÚOHS-R0003/2018/HS-31751/310/MHf Brno 1. listopadu 2018\nV řízení o rozkladu",
      ),
    ).toBe("2018-11-01");
    expect(
      czUohsLetterheadDate(
        "Č. j.: ÚOHS-R0007/2017/HS-33348/2017/310/AŠi Brno: 13. listopadu 2017\n",
      ),
    ).toBe("2017-11-13");
    expect(
      czUohsLetterheadDate(
        "Č. j.: ÚOHS-S0569/2015/KD-42098/2016/852/MAd Brno: 17. 10. 2016\n",
      ),
    ).toBe("2016-10-17");
    // The 2023 and 2024 letterheads label both references, in either order.
    expect(
      czUohsLetterheadDate(
        "ROZHODNUTÍ\nSpisová značka: ÚOHS-R0145/2024/VZ Číslo jednací: ÚOHS-37007/2024/163 Brno 1. 10. 2024\n",
      ),
    ).toBe("2024-10-01");
    expect(
      czUohsLetterheadDate(
        "ROZHODNUTÍ\nSpisová značka: ÚOHS-S0876/2023/KS Brno 8. 1. 2024 Číslo jednací: ÚOHS-00750/2024/873\n",
      ),
    ).toBe("2024-01-08");
    // A cited reference in the body is followed by "ze dne", not the place.
    expect(
      czUohsLetterheadDate(
        "rozhodnutí č. j. ÚOHS-S0595/2016/VS-37308/2017/830/ESk ze dne 20. 12. 2017",
      ),
    ).toBeUndefined();
  });

  test("the type is the decision's printed title", () => {
    expect(
      czUohsPrintedDecisionType(
        "*UOHSX00BKPME*\n PŘEDSEDA ÚŘADU\n\n ROZHODNUTÍ \nČ. j.: ÚOHS-R0003/2018/HS",
      ),
    ).toBe("rozhodnutí");
    expect(czUohsPrintedDecisionType("USNESENÍ\n")).toBe("usnesení");
    expect(czUohsPrintedDecisionType(" Rozhodnutí \n")).toBe("rozhodnutí");
    expect(
      czUohsPrintedDecisionType("Úřad vydal rozhodnutí ve věci"),
    ).toBeUndefined();
  });

  test("the title names its issuer after the type", () => {
    expect(
      czUohsPrintedDecisionType(
        "Datum, místo 12. 10. 2026, Brno\nROZHODNUTÍ PŘEDSEDY\nÚŘADU PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE\n",
      ),
    ).toBe("rozhodnutí");
    expect(
      czUohsPrintedDecisionType(
        "ROZHODNUTÍ PŘEDSEDY ÚŘADU PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE\n",
      ),
    ).toBe("rozhodnutí");
    expect(czUohsPrintedDecisionType("USNESENÍ PŘEDSEDY ÚŘADU\n")).toBe(
      "usnesení",
    );
    expect(
      czUohsPrintedDecisionType(
        "Rozhodnutí Úřadu pro ochranu hospodářské soutěže\n",
      ),
    ).toBeUndefined();
    expect(
      czUohsPrintedDecisionType("ROZHODNUTÍ PŘEDSEDY SENÁTU\n"),
    ).toBeUndefined();
  });

  describe("a short decision's notes never state its own date or title", () => {
    const factsOf = async (body: string) => {
      const { metadata } = await parseCzUohsDocument(rtfOf(body), {
        caseNumber: "S0001/2020",
        sourceUrl: "https://uohs.example/decision.rtf",
      });
      if (metadata.type === "guidance") {
        return panic("A ÚOHS decision read as guidance");
      }
      return {
        decisionDate: metadata.decisionDate,
        decisionType: metadata.decisionType,
      };
    };

    test("printed in the body, both are read", async () => {
      expect(await factsOf(PRINTED_IN_BODY)).toEqual({
        decisionDate: "2020-02-01",
        decisionType: "usnesení",
      });
    });

    test("printed only in its notes, neither is", async () => {
      expect(await factsOf(PRINTED_IN_NOTES)).toEqual({
        decisionDate: null,
        decisionType: null,
      });
    });
  });

  test("a planned decision cites the decision it reviews, never its own numbers", async () => {
    const bytes = new Uint8Array(
      await Bun.file(
        new URL("__fixtures__/cz-uohs-2024-R0145.pdf", import.meta.url),
      ).arrayBuffer(),
    );
    testFetchState.set(asFetchMock(async () => new Response(bytes)));
    const decision = await buildCzUohsDecision({
      ...(await records())[0]!,
      spisová_značka: "R0145/2024/VZ",
      číslo_jednací: "37007/2024/163",
    });
    const planned = planDecisionProjection({
      languageIdentity: languageIdentityForAdapter(ADAPTER_KEYS.CZ_UOHS),
      result: decision,
      sourceId: createSafeId<"caseLawSource">(),
      sourceKey: ADAPTER_KEYS.CZ_UOHS,
    }).unwrap();
    const cited = planned.citations.map(({ citationText }) => citationText);
    // The text cites both own numbers; the plan's identifiers drop them.
    expect(
      extractCitations(
        planned.sections.map(({ index, text }) => ({ index, text })),
      ).map(({ citationText }) => citationText),
    ).toEqual(
      expect.arrayContaining(["ÚOHS-R0145/2024/VZ", "ÚOHS-37007/2024/163"]),
    );
    expect(planned.identifierRows.map(({ value }) => value)).toEqual(
      expect.arrayContaining(["ÚOHS-R0145/2024/VZ", "ÚOHS-37007/2024/163"]),
    );
    expect(cited).not.toContain("ÚOHS-R0145/2024/VZ");
    expect(cited).not.toContain("ÚOHS-37007/2024/163");
    expect(cited).toEqual(
      expect.arrayContaining(["ÚOHS-S0539/2024/VZ", "ÚOHS-31571/2024/500"]),
    );
  });

  test("emits authority identifiers as the office prints them", async () => {
    expect(czUohsDecisionIdentifiers((await records())[0]!)).toEqual([
      { type: "authority-decision-number", value: "ÚOHS-R0901/2026/VZ" },
      { type: "authority-reference-number", value: "ÚOHS-90001/2026/163" },
    ]);
  });

  test("a reference number printed after its file number stays one reference number", () => {
    expect(
      czUohsDecisionIdentifiers({
        spisová_značka: "R0901/2026/VZ",
        číslo_jednací: "R0901/2026/VZ-90001/2026/163",
      }),
    ).toEqual([
      { type: "authority-decision-number", value: "ÚOHS-R0901/2026/VZ" },
      {
        type: "authority-reference-number",
        value: "ÚOHS-R0901/2026/VZ-90001/2026/163",
      },
    ]);
  });

  test("fetches the PDF and retains both raw responses with provenance", async () => {
    const bytes = czUohsSyntheticPdf();
    testFetchState.set(
      asFetchMock(
        async () =>
          new Response(bytes, {
            headers: { "Content-Type": "application/pdf" },
          }),
      ),
    );
    const decision = await buildCzUohsDecision((await records())[0]!);
    expect(decision.fulltext).toContain("Fiktivni rozhodnuti");
    expect(decision.sourceRawObjects?.["document"]?.bytes).toEqual(bytes);
    const raw = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    expect(JSON.parse(raw?.["listing"] ?? "null")).toEqual(
      (await records())[0],
    );
    expect(JSON.parse(raw?.["provenance"] ?? "null")).toEqual(
      expect.objectContaining({
        listing: expect.objectContaining({
          url: "https://uohs.gov.cz/opendata/rozhodnuti.jsonld",
          sha256: expect.any(String),
        }),
        documents: {
          document: expect.objectContaining({ sha256: expect.any(String) }),
        },
      }),
    );
    expect(JSON.stringify(decision.metadata["participants"])).toBe(
      JSON.stringify([{ typ: "Osoba", jméno: { cs: "obec Fiktivní Lhota" } }]),
    );
    // The synthetic text prints no title, so no type is claimed; the
    // code-list address the export names stays in metadata.
    expect(decision.decisionType).toBeUndefined();
    expect(JSON.stringify(decision.metadata["decisionTypes"])).toBe(
      JSON.stringify([
        "https://uohs.gov.cz/cs/ciselniky/typy-rozhodnuti/36.html",
      ]),
    );
  });

  test("keeps PDF bytes when text extraction fails", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    testFetchState.set(asFetchMock(async () => new Response(bytes)));
    const decision = await buildCzUohsDecision((await records())[0]!);
    expect(decision.sourceRawObjects?.["document"]?.bytes).toEqual(bytes);
    expect(decision.metadata["documentExtraction"]).toEqual(
      expect.objectContaining({ type: "failed" }),
    );
  });

  test("keeps a document the office answers is not found as a typed absence, stored whole", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response("not found", { status: 404 })),
    );
    const decision = await buildCzUohsDecision((await records())[0]!);
    expect(decision.isListingOnly).toBeUndefined();
    expect(decision.metadata["readOutcome"]).toEqual(
      expect.objectContaining({ type: "absent" }),
    );
  });

  test("stores every document and chooses the first parseable one as fulltext", async () => {
    const listed = await records();
    const record = {
      ...listed[0]!,
      dokument: [
        { typ: "Digitální objekt", url: "https://uohs.gov.cz/first.pdf" },
        { typ: "Digitální objekt", url: "https://uohs.gov.cz/second.pdf" },
      ],
    };
    const invalid = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const valid = czUohsSyntheticPdf();
    let request = 0;
    testFetchState.set(
      asFetchMock(async () => new Response(request++ === 0 ? invalid : valid)),
    );
    const decision = await buildCzUohsDecision(record);
    expect(decision.fulltext).toContain("Fiktivni rozhodnuti");
    // The links point at the file the text was read from, not the first one.
    expect(decision.documentUrl).toBe("https://uohs.gov.cz/second.pdf");
    const ast = decision.documentAst;
    expect(isDocumentAst(ast) ? ast.source.printUrl : undefined).toBe(
      "https://uohs.gov.cz/second.pdf",
    );
    expect(Object.keys(decision.sourceRawObjects ?? {})).toEqual([
      "document",
      "document-1",
    ]);
    const provenance: { documents: Record<string, unknown> } = JSON.parse(
      decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["provenance"] ??
        "null",
    );
    expect(Object.keys(provenance.documents)).toEqual([
      "document",
      "document-1",
    ]);
  });

  test("reads a multi-page listing once and uses a stable cursor", async () => {
    const [template] = await records();
    const listing = {
      rozhodnutí: Array.from({ length: 21 }, (_, index) => ({
        ...template!,
        iri: `https://uohs.gov.cz/cs/verejne-zakazky/detail-${String(index).padStart(2, "0")}.html`,
        číslo_jednací: `${index}/2026/163`,
        spisová_značka: `R${index}/2026/VZ`,
        dokument: [],
      })),
    };
    let listingRequests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        listingRequests += 1;
        return Response.json(listing);
      }),
    );
    const first = (await czUohsAdapter.fetchPage(null, {}, undefined)).unwrap();
    const second = (
      await czUohsAdapter.fetchPage(first.nextCursor, {}, undefined)
    ).unwrap();
    expect(first.decisions).toHaveLength(20);
    expect(second.decisions).toHaveLength(1);
    expect(listingRequests).toBe(1);
    expect(second.nextCursor).not.toBe(first.nextCursor);
  });

  test("a page deadline fits a full page of gated document reads and one slow read", () => {
    const documentsPerRecord = 2;
    const gatedReads =
      CZ_UOHS_PAGE_SIZE *
      documentsPerRecord *
      czUohsAdapter.minRequestIntervalMs;
    expect(czUohsAdapter.pageTimeoutMs ?? ADAPTER_TIMEOUT.PAGE).toBeGreaterThan(
      CZ_UOHS_LISTING_TIMEOUT_MS + gatedReads + CZ_UOHS_DOCUMENT_TIMEOUT_MS,
    );
  });

  test("a parked walk resumes after its frontier, not from the start", async () => {
    const [template] = await records();
    const make = (id: string) => ({
      ...template!,
      iri: `https://uohs.gov.cz/cs/verejne-zakazky/detail-${id}.html`,
      číslo_jednací: `${id}/2026/163`,
      spisová_značka: `R${id}/2026/VZ`,
      dokument: [],
    });
    testFetchState.set(
      asFetchMock(async () =>
        Response.json({ rozhodnutí: [make("01"), make("02"), make("03")] }),
      ),
    );
    const parked = encodeCzUohsCursor({
      version: 2,
      afterId: make("02").iri,
      parkedOn: "2000-01-01",
    });
    const page = (
      await czUohsAdapter.fetchPage(parked, {}, undefined)
    ).unwrap();
    expect(
      page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual([make("03").iri]);
  });

  test("refuses a cursor it did not write instead of restarting the walk", async () => {
    let requests = 0;
    testFetchState.set(
      asFetchMock(async () => {
        requests += 1;
        return Response.json({ rozhodnutí: [] });
      }),
    );
    const page = await czUohsAdapter.fetchPage("40", {}, undefined);
    expect(Result.isError(page)).toBe(true);
    expect(requests).toBe(0);
  });

  test("a stable key cursor does not skip an insertion between pages", async () => {
    const [template] = await records();
    const make = (id: string) => ({
      ...template!,
      iri: `https://uohs.gov.cz/cs/verejne-zakazky/detail-${id}.html`,
      číslo_jednací: `${id}/2026/163`,
      spisová_značka: `R${id}/2026/VZ`,
      dokument: [],
    });
    let listing = {
      rozhodnutí: Array.from({ length: 21 }, (_, index) =>
        make(String(index * 2).padStart(2, "0")),
      ),
    };
    testFetchState.set(asFetchMock(async () => Response.json(listing)));
    const first = (await czUohsAdapter.fetchPage(null, {}, undefined)).unwrap();
    listing = { rozhodnutí: [...listing.rozhodnutí, make("39")] };
    // A process restart drops the bulk snapshot; the durable key still resumes
    // after the last identity instead of applying a shifted integer offset.
    expect(first.nextCursor).not.toBeNull();
    if (first.nextCursor === null) {
      return;
    }
    const cursor: { snapshotId: string } = JSON.parse(first.nextCursor);
    cursor.snapshotId = "not-cached";
    const second = (
      await czUohsAdapter.fetchPage(JSON.stringify(cursor), {}, undefined)
    ).unwrap();
    expect(
      second.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual([
      "https://uohs.gov.cz/cs/verejne-zakazky/detail-39.html",
      "https://uohs.gov.cz/cs/verejne-zakazky/detail-40.html",
    ]);
  });

  test("the whole-listing tip slice reconciles every collection", async () => {
    const [template] = await records();
    const rozhodnutí = CZ_COLLECTION_URLS.map(([collection, url], index) => ({
      ...template!,
      iri: `https://uohs.gov.cz/cs/${collection}/detail-${index}.html`,
      odbor: [url],
      dokument: [],
    }));
    testFetchState.set(asFetchMock(async () => Response.json({ rozhodnutí })));
    const page = await czUohsAdapter.reconciliation.listSlicePage({
      slice: "all",
      page: 0,
      signal: undefined,
    });
    expect(
      page.items.map(({ identity }) =>
        identity.type === "document" ? identity.sourceDocumentId : null,
      ),
    ).toEqual(rozhodnutí.map(({ iri }) => iri));
    expect(
      rozhodnutí.map(() =>
        czUohsAdapter.reconciliation.sliceOf(new Date(createTestClock().now())),
      ),
    ).toEqual(["all", "all", "all", "all", "all"]);
  });

  describe("the export read", () => {
    const listingBytes = () =>
      new TextEncoder().encode(
        JSON.stringify({ rozhodnutí: CZ_UOHS_SYNTHETIC_LISTING.rozhodnutí }),
      );
    const cutBody = (bytes: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(bytes.subarray(0, Math.floor(bytes.length / 2)));
        },
        pull: (controller) => {
          controller.error(new TypeError("Decompression error: ZlibError"));
        },
      });
    const expectNoPageNorCount = async () => {
      const page = await czUohsAdapter.fetchPage(null, {}, undefined);
      if (page.isOk()) {
        throw new Error(
          `expected a read failure, got ${page.value.decisions.length} decisions`,
        );
      }
      expect(page.error).toEqual(
        expect.objectContaining({ _tag: "AdapterFetchError" }),
      );
      expect(
        (await czUohsAdapter.getTotalCount(new AbortController().signal)).type,
      ).toBe("probe-failed");
    };

    test("asks for the export uncompressed", async () => {
      const encodings: (string | null)[] = [];
      testFetchState.set(
        asFetchMock(
          async (input: string | URL | Request, init?: RequestInit) => {
            encodings.push(
              (input instanceof Request
                ? input.headers
                : new Headers(init?.headers)
              ).get("accept-encoding"),
            );
            return new Response(listingBytes());
          },
        ),
      );
      await czUohsAdapter.getTotalCount(new AbortController().signal);
      expect(encodings).toEqual(["identity"]);
    });

    test("a body that fails to decode is a typed read failure: no page, no count, no cursor", async () => {
      testFetchState.set(
        asFetchMock(async () => new Response(cutBody(listingBytes()))),
      );
      await expectNoPageNorCount();
    });

    test("a body shorter than the length its answer states is refused", async () => {
      // The whole export, which parses: only the stated length refuses it.
      testFetchState.set(
        asFetchMock(async () => {
          const bytes = listingBytes();
          return new Response(bytes, {
            headers: { "Content-Length": String(bytes.length + 10) },
          });
        }),
      );
      await expectNoPageNorCount();
    });

    test("an export that does not parse whole is refused", async () => {
      testFetchState.set(
        asFetchMock(async () => {
          const bytes = listingBytes();
          return new Response(bytes.subarray(0, -10));
        }),
      );
      await expectNoPageNorCount();
    });
  });

  describe("a document read that does not complete", () => {
    const LISTING_URL = "https://uohs.gov.cz/opendata/rozhodnuti.jsonld";
    const listed = () => parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING);
    const withDocument = () =>
      listed().find(({ dokument }) => dokument.length > 0) ??
      panic("the synthetic listing names a document");
    const pdf = czUohsSyntheticPdf();
    const failures = {
      "a body that fails to decode": () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(pdf.subarray(0, 8));
            },
            pull: (controller) => {
              controller.error(new TypeError("Decompression error: ZlibError"));
            },
          }),
        ),
      "a body shorter than its stated length": () =>
        new Response(pdf.subarray(0, -10), {
          headers: { "Content-Length": String(pdf.length) },
        }),
      "a server error": () => new Response("unavailable", { status: 503 }),
    } as const;
    const documentsFailWith = (failure: () => Response) => {
      const requested: string[] = [];
      testFetchState.set(
        asFetchMock(async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          requested.push(url);
          return url === LISTING_URL
            ? Response.json(CZ_UOHS_SYNTHETIC_LISTING)
            : failure();
        }),
      );
      return requested;
    };

    for (const [name, failure] of Object.entries(failures)) {
      test(`${name} leaves the record unread for the pipeline to hold and retry, never stored as its text or absence`, async () => {
        documentsFailWith(failure);
        const page = (
          await czUohsAdapter.fetchPage(null, {}, undefined)
        ).unwrap();
        const record = withDocument();
        expect(
          page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
        ).not.toContain(record.iri);
        expect(page.unreadItems).toHaveLength(1);
        const [unread] = page.unreadItems ?? [];
        expect(unread?.outcome.type).toBe("unavailable");
        expect(unread?.listing.sourceDocumentId).toBe(record.iri);
        expect(unread?.listing.isListingOnly).toBe(true);
        expect(unread?.listing.fulltext).toBeUndefined();
        expect(unread?.listing.textFields.summary).toEqual({
          type: "absent",
          reason: "missing_text",
        });
        expect(unread?.listing.metadata["documentExtraction"]).toBeUndefined();
        expect(unread?.listing.metadata["documentAbsence"]).toBeUndefined();
      });

      test(`${name} parks the record in reconciliation as unavailable`, async () => {
        documentsFailWith(failure);
        expect(
          await czUohsAdapter.reconciliation.buildDecision(withDocument()),
        ).toEqual({ type: "detail-unavailable" });
      });
    }

    test("the record's later documents are not asked for once one read fails", async () => {
      const record = withDocument();
      const requested = documentsFailWith(failures["a server error"]);
      expect(
        await czUohsAdapter.reconciliation.buildDecision({
          ...record,
          dokument: [
            { typ: "Digitální objekt", url: "https://uohs.gov.cz/first.pdf" },
            { typ: "Digitální objekt", url: "https://uohs.gov.cz/second.pdf" },
          ],
        }),
      ).toEqual({ type: "detail-unavailable" });
      expect(requested).toEqual(["https://uohs.gov.cz/first.pdf"]);
    });

    test("a held row without its documents is listed again until they are read", () => {
      expect(czUohsAdapter.reconciliation.heldRequiresDetail).toBe(true);
    });

    test("a held row stating a lasting absence reason is complete", () => {
      const held = czUohsAdapter.reconciliation.heldWithoutDocument;
      expect(held.metadataKey).toBe("documentAbsence");
      expect([...held.reasons].toSorted()).toEqual(
        Object.values(CZ_UOHS_DOCUMENT_ABSENCE).toSorted(),
      );
    });
  });

  test("the export's walks reserve one request per document on the office's origin, under 12,000 a day", () => {
    const wholeSource = czUohsAdapter.reconciliation.wholeSource;
    expect(wholeSource.dailyDocumentRequests).toBe(12_000);
    const record =
      parseCzUohsListing(CZ_UOHS_SYNTHETIC_LISTING).at(0) ??
      panic("a synthetic record");
    expect(
      wholeSource.documentRequestsOf({
        ...record,
        dokument: [
          { typ: "Digitální objekt", url: "https://uohs.gov.cz/first.pdf" },
          { typ: "Digitální objekt", url: "https://uohs.gov.cz/second.pdf" },
          {
            typ: "Digitální objekt",
            url: "https://elsewhere.example/third.pdf",
          },
        ],
      }),
    ).toBe(2);
    expect(wholeSource.documentRequestsOf({ ...record, dokument: [] })).toBe(0);
    expect(wholeSource.documentRequestsOf("not a record")).toBe(0);
  });

  test("returns a tagged listing error instead of throwing", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response("unavailable", { status: 503 })),
    );
    const outcome = await czUohsAdapter.fetchPage(null, {}, undefined);
    expect(outcome.isErr()).toBe(true);
    if (outcome.isErr()) {
      expect(outcome.error).toEqual(
        expect.objectContaining({ _tag: "AdapterFetchError" }),
      );
    }
  });

  test("keeps a redacted ÚOHS decision outside the published view", () => {
    expect(publishedCaseLawDecisionIndexPredicateSql()).toContain(
      "redacted_at IS NULL",
    );
  });
});

/**
 * Records of the office's export, in its own order. The Word, legacy Word and
 * RTF documents they link are served from synthetic files of the same
 * layout; any other document is served as the synthetic text PDF.
 */
describe("the export as the office serves it", () => {
  const fixtureBytes = async (name: string) =>
    new Uint8Array(
      await Bun.file(
        new URL(`__fixtures__/${name}`, import.meta.url),
      ).arrayBuffer(),
    );
  const excerpt = async () =>
    parseCzUohsListing(
      await Bun.file(
        new URL("__fixtures__/cz-uohs-listing-excerpt.json", import.meta.url),
      ).json(),
    );
  const detailOf = (iri: string | undefined) =>
    /detail-(\d+)\.html$/u.exec(iri ?? "")?.at(1);
  const recordOf = async (detail: string) =>
    (await excerpt()).find(({ iri }) => detailOf(iri) === detail) ??
    panic(`excerpt record ${detail}`);
  const SYNTHETIC_DOCUMENTS: Readonly<Record<string, string>> = {
    "2025_S0555.docx": "cz-uohs-word-document.docx",
    "2012_R129.doc": "cz-uohs-legacy-word.doc",
  };
  /** Every address the last `serve` was asked for, in order. */
  const requested: string[] = [];
  const serve = (listing: () => readonly unknown[], document?: Uint8Array) => {
    requested.length = 0;
    testFetchState.set(
      asFetchMock(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        if (url === "https://uohs.gov.cz/opendata/rozhodnuti.jsonld") {
          return Response.json({ rozhodnutí: listing() });
        }
        if (document !== undefined) {
          return new Response(document);
        }
        const synthetic = SYNTHETIC_DOCUMENTS[url.split("/").at(-1) ?? ""];
        return new Response(
          synthetic === undefined
            ? czUohsSyntheticPdf()
            : await fixtureBytes(synthetic),
        );
      }),
    );
  };
  const walk = async (cursor: string | null) =>
    (await czUohsAdapter.fetchPage(cursor, {}, undefined)).unwrap();
  const detailsOf = (page: Awaited<ReturnType<typeof walk>>) =>
    page.decisions.map(({ sourceDocumentId }) => detailOf(sourceDocumentId));

  describe("an ingested decision's printed facts come from its body", () => {
    const ingestedWith = async (document: Uint8Array) => {
      const [record] = await excerpt();
      serve(() => [record], document);
      const decision = (await walk(null)).decisions.at(0);
      return decision ?? panic("Expected the record to ingest");
    };

    test("printed in the body, both are read", async () => {
      const decision = await ingestedWith(rtfOf(PRINTED_IN_BODY));
      expect(String(decision.decisionDate)).toBe("2020-02-01");
      expect(String(decision.decisionType)).toBe("usnesení");
    });

    test("printed only in its notes, neither is, and the notes stay searchable", async () => {
      const decision = await ingestedWith(rtfOf(PRINTED_IN_NOTES));
      expect(decision.decisionDate).toBeUndefined();
      expect(decision.decisionType).toBeUndefined();
      expect(decision.fulltext).toContain("USNESENÍ");
    });
  });

  test("the next walk continues in detail-number order across collections", async () => {
    const all = await excerpt();
    const publishedLater = new Set(["24368", "24613"]);
    let listing = all.filter(
      ({ iri }) => !publishedLater.has(detailOf(iri) ?? ""),
    );
    serve(() => listing);
    const first = await walk(null);
    expect(detailsOf(first)).toEqual(["1", "10158", "18232", "23173"]);
    const parked: { parkedOn?: string } = JSON.parse(
      first.nextCursor ?? "null",
    );
    expect(parked.parkedOn).toBeDefined();
    listing = all;
    // The next day's walk reads the export again and continues after the
    // highest detail number it took.
    const nextDay = await walk(
      JSON.stringify({ ...parked, parkedOn: "2000-01-01" }),
    );
    expect(detailsOf(nextDay)).toEqual(["24368", "24613"]);
  });

  test("only a fresh read of the complete listing answers the crawl checkpoint", async () => {
    const record = await recordOf("18232");
    serve(() =>
      Array.from({ length: CZ_UOHS_PAGE_SIZE + 1 }, (_, index) => ({
        ...record,
        iri: record.iri.replace(
          "detail-18232.html",
          () => `detail-${index + 1}.html`,
        ),
        dokument: [],
      })),
    );
    const first = await walk(null);
    expect(first.publisherRequest).toBe(PUBLISHER_REQUEST.ANSWERED);
    expect(first.completeListingCount).toBe(CZ_UOHS_PAGE_SIZE + 1);
    const cached = await walk(first.nextCursor);
    expect(cached.decisions).toHaveLength(1);
    expect(cached.publisherRequest).toBe(PUBLISHER_REQUEST.NONE);
    expect(cached.completeListingCount).toBeUndefined();
    const parked = await walk(cached.nextCursor);
    expect(parked.decisions).toHaveLength(0);
    expect(parked.publisherRequest).toBe(PUBLISHER_REQUEST.NONE);
    expect(parked.completeListingCount).toBeUndefined();
    expect(requested).toEqual([
      "https://uohs.gov.cz/opendata/rozhodnuti.jsonld",
    ]);
  });

  test("a cached listing with a document stand-in records a failed request and keeps the item unread", async () => {
    const record = await recordOf("24613");
    const rows = Array.from({ length: CZ_UOHS_PAGE_SIZE + 1 }, (_, index) => ({
      ...record,
      iri: record.iri.replace(
        "detail-24613.html",
        () => `detail-${index + 1}.html`,
      ),
      ...(index < CZ_UOHS_PAGE_SIZE ? { dokument: [] } : {}),
    }));
    serve(
      () => rows,
      new TextEncoder().encode(
        "<html><body>Temporarily unavailable</body></html>",
      ),
    );
    const first = await walk(null);
    expect(first.publisherRequest).toBe(PUBLISHER_REQUEST.ANSWERED);
    const cached = await walk(first.nextCursor);
    expect(cached.publisherRequest).toBe(PUBLISHER_REQUEST.FAILED);
    expect(cached.decisions).toEqual([]);
    expect(cached.unreadItems).toHaveLength(1);
    expect(cached.completeListingCount).toBeUndefined();
    expect(requested).toEqual([
      "https://uohs.gov.cz/opendata/rozhodnuti.jsonld",
      record.dokument.at(0)?.url ??
        panic("Expected the recorded document address"),
    ]);
  });

  test("a version 1 cursor fetches no document: the listing's highest detail number becomes the frontier", async () => {
    const all = await excerpt();
    const publishedLater = new Set(["24613"]);
    let listing = all.filter(
      ({ iri }) => !publishedLater.has(detailOf(iri) ?? ""),
    );
    serve(() => listing);
    // The address it names is below records the source already holds in
    // the new order; none of them is asked for again.
    const first = await walk(
      JSON.stringify({
        version: 1,
        afterId: (await recordOf("18232")).iri,
        parkedOn: "2000-01-01",
        snapshotId: "former",
      }),
    );
    expect(first.decisions).toEqual([]);
    expect(requested).toEqual([
      "https://uohs.gov.cz/opendata/rozhodnuti.jsonld",
    ]);
    const parked: { version: number; afterId?: string; parkedOn?: string } =
      JSON.parse(first.nextCursor ?? "null");
    expect(parked.version).toBe(2);
    expect(detailOf(parked.afterId)).toBe("24368");
    expect(parked.parkedOn).toBeDefined();

    // The next day's walk takes only what the office published above it.
    listing = all;
    const nextDay = await walk(
      JSON.stringify({ ...parked, parkedOn: "2000-01-01" }),
    );
    expect(detailsOf(nextDay)).toEqual(["24613"]);
  });

  test("reads a decision the office published as a Word document", async () => {
    serve(() => []);
    const decision = await buildCzUohsDecision(await recordOf("23173"));
    expect(decision.fulltext).toContain("Úřad pro ochranu hospodářské soutěže");
    expect(decision.fulltext).not.toContain("DOCPROPERTY");
    expect(decision.decisionDate).toBe("2025-08-26");
    expect(decision.sourceRawObjects?.["document"]?.contentType).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(decision.metadata["documentExtraction"]).toBeUndefined();
    expect(decision.metadata["documentAbsence"]).toBeUndefined();
    expect(decision.documentAst.blocks.length).toBeGreaterThan(10);
  });

  test("keeps a document in a format it has no reader for, typed as such", async () => {
    serve(() => []);
    const decision = await buildCzUohsDecision(await recordOf("10158"));
    expect(decision.fulltext).toBeUndefined();
    expect(decision.isListingOnly).toBeUndefined();
    expect(decision.sourceRawObjects?.["document"]).toEqual({
      bytes: await fixtureBytes("cz-uohs-legacy-word.doc"),
      contentType: "application/msword",
    });
    expect(JSON.stringify(decision.metadata["documentAbsence"])).toBe(
      JSON.stringify("unsupported-format"),
    );
    expect(JSON.stringify(decision.metadata["documentExtraction"])).toBe(
      JSON.stringify({
        type: "failed",
        failures: [
          {
            index: 0,
            type: "unsupported-format",
            contentType: "application/msword",
            url: "https://uohs.gov.cz/download/sbirky_rozhodnuti/dokumenty/2012_R129.doc",
          },
        ],
      }),
    );
    // No reader looked for a date, so none is said to be unpublished.
    expect(decision.metadata["decisionDateAvailability"]).toBeUndefined();
  });

  test("a ZIP is a Word document only when it holds a Word body", async () => {
    const zipOf = async (name: string) => {
      const archive = new ZipArchive();
      archive.set(name, "<w:document/>");
      return new Uint8Array(await archive.generate());
    };
    const word = await zipOf("word/document.xml");
    // A directory the archive owner refuses: its first entry's signature cut.
    const refused = word.slice();
    const view = new DataView(refused.buffer);
    let directory = refused.length - 4;
    while (view.getUint32(directory, true) !== 0x02_01_4b_50) {
      directory -= 1;
    }
    refused[directory] = 0;
    expect(czUohsDocumentFormatOf(refused)).toBe("application/octet-stream");
    expect(czUohsDocumentFormatOf(word)).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(czUohsDocumentFormatOf(await zipOf("content.xml"))).toBe(
      "application/octet-stream",
    );
    expect(
      czUohsDocumentFormatOf(await fixtureBytes("cz-uohs-word-document.docx")),
    ).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });

  test("bytes no signature names are stored and typed unsupported, never read as a PDF", async () => {
    const unknown = new TextEncoder().encode("not a document format");
    testFetchState.set(asFetchMock(async () => new Response(unknown)));
    const decision = await buildCzUohsDecision(await recordOf("23173"));
    expect(decision.fulltext).toBeUndefined();
    expect(decision.sourceRawObjects?.["document"]).toEqual({
      bytes: unknown,
      contentType: "application/octet-stream",
    });
    expect(JSON.stringify(decision.metadata["documentAbsence"])).toBe(
      JSON.stringify("unsupported-format"),
    );
  });

  test("an RTF file over the reading ceiling is stored and its read is a typed failure", async () => {
    const oversized = new Uint8Array(CZ_UOHS_RTF_MAX_BYTES + 1).fill(0x20);
    oversized.set(new TextEncoder().encode("{\\rtf1\\ansi "));
    testFetchState.set(asFetchMock(async () => new Response(oversized)));
    const decision = await buildCzUohsDecision(await recordOf("23173"));
    expect(decision.fulltext).toBeUndefined();
    expect(decision.sourceRawObjects?.["document"]?.contentType).toBe(
      "application/rtf",
    );
    expect(JSON.stringify(decision.metadata["documentExtraction"])).toContain(
      `over the ${CZ_UOHS_RTF_MAX_BYTES}-byte reading ceiling`,
    );
  });

  test("a record that lists no document says so", async () => {
    serve(() => []);
    const decision = await buildCzUohsDecision(await recordOf("18232"));
    expect(JSON.stringify(decision.metadata["documentAbsence"])).toBe(
      JSON.stringify("no-document-published"),
    );
    expect(decision.textFields.summary).toEqual({
      type: "absent",
      reason: "not_published",
    });
    expect(decision.metadata["decisionDateAvailability"]).toBeUndefined();
  });

  test("reads a decision the office published as an RTF document", async () => {
    const ast = await parseCzUohsDocument(
      await fixtureBytes("cz-uohs-footnoted.rtf"),
      { caseNumber: "footnoted", sourceUrl: "cz-uohs-footnoted.rtf" },
    );
    const text = ast.blocks.map(({ plainText }) => plainText).join("\n");
    expect(text).toContain("Úřad pro ochranu hospodářské soutěže");
    expect(ast.blocks.length).toBeGreaterThan(10);
    const notes = ast.blocks.filter(
      (block) => block.type === "paragraph" && block.note !== undefined,
    );
    // Every footnote mark links to a note the document carries.
    expect(
      [...JSON.stringify(ast.blocks).matchAll(/"href":"#([^"]+)"/gu)]
        .map((match) => match[1]!)
        .every((anchor) => notes.some(({ anchorId }) => anchorId === anchor)),
    ).toBe(true);
  });

  test("the date of legal force the export marks unknown is no date", async () => {
    const [template] = await records();
    serve(() => []);
    const decision = await buildCzUohsDecision({
      ...template!,
      datum_právní_moci: { typ: "Časový okamžik", datum: "1970-01-01" },
      dokument: [],
    });
    expect(decision.metadata["legalForceDate"]).toBeNull();
    expect(
      JSON.stringify(decision.metadata["legalForceDateAvailability"]),
    ).toBe(JSON.stringify({ status: "placeholder-by-source" }));
  });

  test("stores the date of legal force the export states as a date", async () => {
    serve(() => []);
    const decision = await buildCzUohsDecision(await recordOf("23173"));
    expect(JSON.stringify(decision.metadata["legalForceDate"])).toBe(
      JSON.stringify("2025-09-12"),
    );
    expect(decision.metadata["legalForceDateAvailability"]).toBeUndefined();
  });

  describe("the decision instance is the code list entry the record states", () => {
    const FIRST = "https://uohs.gov.cz/cs/ciselniky/instance/1.html";
    const SECOND = "https://uohs.gov.cz/cs/ciselniky/instance/2.html";

    test("each excerpt record states the instance of its code list entry", async () => {
      expect(
        (await excerpt()).map((record) => [
          detailOf(record.iri),
          czUohsInstanceOf(record),
        ]),
      ).toEqual([
        ["24613", DECISION_INSTANCE.FIRST],
        ["24368", DECISION_INSTANCE.SECOND],
        ["23173", DECISION_INSTANCE.FIRST],
        ["18232", DECISION_INSTANCE.FIRST],
        ["10158", DECISION_INSTANCE.SECOND],
        ["1", DECISION_INSTANCE.FIRST],
      ]);
    });

    test.each([
      ["no entry", []],
      ["an unknown code", ["https://uohs.gov.cz/cs/ciselniky/instance/3.html"]],
      ["two conflicting codes", [FIRST, SECOND]],
      ["a known code beside an unknown one", [SECOND, "instance/2"]],
      [
        "another code list's entry",
        ["https://uohs.gov.cz/cs/ciselniky/odbor/1.html"],
      ],
      [
        "another host's entry",
        ["https://example.org/cs/ciselniky/instance/1.html"],
      ],
      [
        "a code with a suffix",
        ["https://uohs.gov.cz/cs/ciselniky/instance/1a.html"],
      ],
      // An entry is its IRI, matched as an identifier, not read as an address.
      [
        "another spelling of an entry's IRI",
        ["http://uohs.gov.cz/cs/ciselniky/instance/1.html"],
      ],
    ] as const)("%s states no instance", (_case, instance) => {
      expect(czUohsInstanceOf({ instance: [...instance] })).toBeUndefined();
    });

    test("one entry stated twice is that entry", () => {
      expect(czUohsInstanceOf({ instance: [SECOND, SECOND] })).toBe(
        DECISION_INSTANCE.SECOND,
      );
    });

    test("the file number's prefix never decides the instance", async () => {
      // The excerpt pairs S files with the first instance and R files with
      // the second; swapped, each keeps the instance its entry states.
      serve(() => []);
      const firstInstanceFile = await recordOf("18232");
      const secondInstanceFile = await recordOf("10158");
      const swapped = [
        { ...firstInstanceFile, instance: [SECOND], dokument: [] },
        { ...secondInstanceFile, instance: [FIRST], dokument: [] },
        { ...secondInstanceFile, instance: [], dokument: [] },
      ];
      const stored = await Promise.all(
        swapped.map(async (record) =>
          sanitizeResult(await buildCzUohsDecision(record)).unwrap(),
        ),
      );
      expect(
        stored.map((decision) => [
          String(decision.caseNumber),
          decision.instance,
          storedDecisionInstanceOf(decision.metadata),
          Object.hasOwn(decision.metadata, DECISION_INSTANCE_METADATA_KEY),
        ]),
      ).toEqual([
        [
          czUohsFileNumber(firstInstanceFile),
          DECISION_INSTANCE.SECOND,
          DECISION_INSTANCE.SECOND,
          true,
        ],
        [
          czUohsFileNumber(secondInstanceFile),
          DECISION_INSTANCE.FIRST,
          DECISION_INSTANCE.FIRST,
          true,
        ],
        [czUohsFileNumber(secondInstanceFile), undefined, null, false],
      ]);
      // The publisher's own entries stay stored as it states them.
      expect(
        stored.map((decision) => JSON.stringify(decision.metadata["instance"])),
      ).toEqual([
        JSON.stringify([SECOND]),
        JSON.stringify([FIRST]),
        JSON.stringify([]),
      ]);
    });
  });
});

const CZ_COLLECTION_URLS = [
  ["hospodarska-soutez", "https://uohs.gov.cz/cs/hospodarska-soutez.html"],
  ["verejne-zakazky", "https://uohs.gov.cz/cs/verejne-zakazky.html"],
  ["verejna-podpora", "https://uohs.gov.cz/cs/verejna-podpora.html"],
  ["vyznamna-trzni-sila", "https://uohs.gov.cz/cs/vyznamna-trzni-sila.html"],
  [
    "pristup-k-dopravni-infrastrukture",
    "https://uohs.gov.cz/cs/pristup-k-dopravni-infrastrukture.html",
  ],
] as const;
