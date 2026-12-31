import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";

import { normalizeSpanText } from "@stll/case-law-parsers/court-pdf-text";
import { parseNsDecisionHtml } from "@stll/case-law-parsers/cz-ns";
import { collapseHtmlWhitespace } from "@stll/case-law-parsers/html-whitespace";
import {
  extractPdfBodyAndNotes,
  extractPdfLines,
  PDF_PARAGRAPH_START,
} from "@stll/case-law-parsers/pdf-bands";
import {
  parsePlDecisionContent,
  PL_DECISION_MARKUP,
} from "@stll/case-law-parsers/pl-courts";
import { parseSkDecisionPdf } from "@stll/case-law-parsers/sk-courts";
import {
  type DocumentAst,
  plainTextOf,
  projectPlainText,
  withProjectedPlainText,
} from "@stll/legal-ast/document-ast";
import { readInlineLetterSpacing } from "@stll/legal-ast/letter-spacing";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { collapseSpacedLetters } from "@stll/text-normalize";

import { publishedSpacing } from "../../text-normalize/tests/published-spacing";
import { PARSER_FIXTURES_DIR as PARSER_FIXTURES } from "./parser-fixtures-dir";

const ADAPTER_FIXTURES = new URL(
  "../../adapters/__fixtures__/",
  PARSER_FIXTURES,
);
const readFixture = async (dir: URL, name: string) =>
  await Bun.file(new URL(name, dir)).bytes();

const projectSk = async (pdfBytes: Uint8Array) => {
  const parsed = await parseSkDecisionPdf({
    pdfBytes,
    caseNumber: "1T/1/2026",
    ecli: undefined,
    court: "Okresný súd",
    decisionDate: undefined,
    decisionType: undefined,
  });
  return withProjectedPlainText(parsed.documentAst).blocks.map(
    ({ plainText }) => plainText,
  );
};

const parseBuiltSkPdf = async (
  draw: (page: ReturnType<PdfFixture["addPage"]>) => void,
) => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ size: "a4" });
  draw(page);
  return await projectSk(pdf.bytes());
};

describe("printed word boundaries", () => {
  test("PDF readers treat a no-break space like one blank before taking evidence", async () => {
    const text = "Súd\u00a0s a dnes  r u š í";
    const pdf = new PdfFixture();
    pdf.addPage({ size: "a4" }).drawText(text, { x: 72, y: 700, size: 10 });
    const bytes = pdf.bytes();
    const lines = await extractPdfLines(bytes);
    expect({
      paragraph: await projectSk(bytes),
      bands: lines.flatMap((line) =>
        line.type === "text" ? [line.runs.map((run) => run.text).join("")] : [],
      ),
      span: normalizeSpanText(text),
    }).toEqual({
      paragraph: ["Súd s a dnes ruší"],
      bands: ["Súd s a dnes ruší"],
      span: "Súd s a dnes ruší",
    });
  });

  test("keeps the gap across a real change of weight with hard spaces", async () => {
    const bytes = gunzipSync(
      await readFixture(ADAPTER_FIXTURES, "sk-us-decision.pdf.gz"),
    );
    const text = (await projectSk(bytes)).join("\n");
    expect(text).toMatch(
      /P\s*o\s*z\s*a\s*s\s*t\s*a\s*v\s*u\s*j\s*e\s+účinnosť/u,
    );
    expect(text).toMatch(/o\s*p\s*r\s*a\s*v\s*u\s*j\s*e\s+tak,/u);
  });

  test("stored-row shape `j e  v i n n ý` on one ASCII span joins cleanly", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("j e  v i n n ý", { x: 72, y: 700, size: 10 });
    });
    expect(projectedTexts).toEqual(["je vinný"]);
  });
});

describe("letter spacing across layout boundaries", () => {
  test("uses glyph positions when the word gap has no blank glyph", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      let x = 72;
      const drawWord = (letters: readonly string[]) => {
        for (const ch of letters) {
          page.drawText(ch, { x, y: 700, size: 10 });
          x += 10; // ~0.5em tracking (> 0.3em threshold)
        }
      };
      drawWord(["č", "í", "m"]);
      x += 16; // > 2em word gap, no literal space glyph
      drawWord(["s", "p", "á", "c", "h", "a", "l"]);
    });
    expect(projectedTexts).toEqual(["čím spáchal"]);
  });

  test("distinguishes two no-break spaces from tracked letters", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("j e\u00A0\u00A0v i n n ý", { x: 72, y: 700, size: 10 });
    });
    expect(projectedTexts).toEqual(["je vinný"]);
  });

  test("keeps a word boundary across a change of weight", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("č í m   ", {
        x: 72,
        y: 700,
        size: 10,
        font: "Helvetica-Bold",
      });
      page.drawText("s p á c h a l", {
        x: 112,
        y: 700,
        size: 10,
        font: "Helvetica",
      });
    });
    expect(projectedTexts).toEqual(["čím spáchal"]);
  });

  test("a line wrap inside a tracked word adds no word boundary", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("Súd po preskúmaní veci P o t v", {
        x: 72,
        y: 700,
        size: 10,
      });
      page.drawText("r d z u j e rozsudok.", { x: 72, y: 686, size: 10 });
    });
    expect(projectedTexts).toEqual([
      "Súd po preskúmaní veci Potvrdzuje rozsudok.",
    ]);
  });

  test("reads a wrap between tracked runs like a single printed space", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText(
        "Okresný súd v trestnej veci obvineného po vykonanom dokazovaní u z n á v a   s a   z a",
        { x: 72, y: 700, size: 10 },
      );
      page.drawText(
        "v i n n é h o ,   ž e   sa dopustil skutku opísaného v obžalobe.",
        { x: 72, y: 686, size: 10 },
      );
    });
    expect(projectedTexts.at(0)).toContain("uznáva sa z a v i n n é h o , ž e");
  });

  test("preserves the word gap beside a digraph through projection", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("č í m  s p á ch a l", { x: 72, y: 700, size: 10 });
    });
    expect(projectedTexts).toEqual(["č í m s p á ch a l"]);
  });

  test("keeps short spaced words apart through projection", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("odvolanie   n i e   j e", { x: 72, y: 700, size: 10 });
    });
    expect(projectedTexts).toEqual(["odvolanie n i e j e"]);
  });

  test("reads the chamber ruling through the band reader", async () => {
    const bytes = await readFixture(
      ADAPTER_FIXTURES,
      "cz-nss-extended-chamber-original.pdf",
    );
    const { body } = await extractPdfBodyAndNotes(
      bytes,
      PDF_PARAGRAPH_START.INDENT,
    );
    const texts = body
      .filter((l) => l.type === "text")
      .map((l) => l.runs.map((r) => r.text).join(""));
    expect(
      texts.includes("Věc se vrací k projednání a rozhodnutí pátému senátu."),
    ).toBe(true);
  });

  test("reads the Slovak ruling through the band reader", async () => {
    const bytes = await readFixture(
      PARSER_FIXTURES,
      "sk-courts-0t-107-2015.pdf",
    );
    const lines = await extractPdfLines(bytes, PDF_PARAGRAPH_START.INDENT);
    const texts = lines
      .filter((l) => l.type === "text")
      .map((l) => l.runs.map((r) => r.text).join(""));
    expect(texts.includes("tým spáchal:")).toBe(true);
  });

  test("normalizes a hard gap before projecting a table cell", () => {
    const ast: DocumentAst = {
      version: 1,
      source: { system: "test", documentId: "t1", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: "1T/1/2026",
        ecli: null,
        court: "Súd",
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [
        {
          id: "b1",
          anchorId: "t1",
          type: "table",
          rows: [
            [
              {
                inlines: [{ type: "text", text: "č í m\u00A0s p á c h a l" }],
                plainText: "",
              },
            ],
          ],
          plainText: "",
        },
      ],
    };
    const projected = withProjectedPlainText(ast);
    const table = projected.blocks.at(0);
    expect(
      table?.type === "table" ? table.rows.at(0)?.at(0)?.plainText : "",
    ).toBe("č í m s p á c h a l");
  });

  test("reads the wide gap in an HTML table", () => {
    const parsed = parsePlDecisionContent({
      caseNumber: "I C 1/2026",
      ecli: undefined,
      court: "Sąd",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      documentUrl: undefined,
      content:
        "<html><body><table><tr><td>č í m   s p á c h a l</td><td>x</td></tr></table></body></html>",
      keywords: [],
      statutes: [],
      documentId: "t1",
      markup: PL_DECISION_MARKUP.COMMON_COURT,
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
    });
    const table = parsed.documentAst.blocks.find((b) => b.type === "table");
    expect(
      table?.type === "table" ? table.rows.at(0)?.at(0)?.plainText : "",
    ).toBe("čím spáchal");
  });

  test("uses a single space to read a tracked title across lines", async () => {
    const projectedTexts = await parseBuiltSkPdf((page) => {
      page.drawText("S Ú D", {
        x: 200,
        y: 760,
        size: 18,
        font: "Helvetica-Bold",
      });
      page.drawText("S R", {
        x: 200,
        y: 735,
        size: 18,
        font: "Helvetica-Bold",
      });
    });
    const title = projectedTexts.join(" ");
    expect(title).toBe(publishedSpacing("S Ú D S R"));
    expect(collapseSpacedLetters(title)).toBe(title);
  });

  test("keeps word gaps inside a labelled heading", () => {
    const html = `<html><body><table id="box-table-a"><tr><td>Soud</td><td>Nejvyšší soud</td></tr></table><p align="center">Odůvodnění</p><div align="center">I.<br/>Č í m   s p á c h a l</div><p>Text.</p></body></html>`;
    const parsed = parseNsDecisionHtml({
      documentId: "ns-h",
      webUrl: "https://rozhodnuti.nsoud.cz/ns-h",
      printUrl: "https://rozhodnuti.nsoud.cz/ns-h/print",
      webHtml: "",
      printHtml: html,
    });
    const heading = parsed.documentAst.blocks.find(
      (b) => b.type === "heading" && b.level === 3,
    );
    expect(heading?.plainText).toBe("I. Čím spáchal");
  });

  test("a second reading preserves every word gap across renderers", () => {
    for (const gap of ["  ", "   ", "\u00a0"]) {
      for (const phrase of ["je vinný", "čím spáchal", "se vrací"]) {
        const text = phrase
          .split(" ")
          .map((word) => Array.from(word).join(" "))
          .join(gap);
        const inlines = [{ type: "text", text }] as const;
        expect(projectPlainText(inlines)).toBe(
          gap === "\u00a0"
            ? collapseSpacedLetters(text.replaceAll(gap, " "))
            : phrase,
        );
        expect(projectPlainText(collapseHtmlWhitespace(inlines))).toBe(
          projectPlainText(inlines),
        );
        expect(normalizeSpanText(text)).toBe(projectPlainText(inlines));
        for (const reading of [
          projectPlainText(readInlineLetterSpacing(inlines)),
          plainTextOf(readInlineLetterSpacing(inlines)).replaceAll(
            /\s+/gu,
            " ",
          ),
        ]) {
          expect(reading).toBe(phrase);
          expect(collapseSpacedLetters(reading)).toBe(phrase);
        }
      }
    }
  });
});

test("no-break spaces preserve the printed width of PDF gaps", () => {
  expect(normalizeSpanText("r u\u00a0š í")).toBe("ruší");
  expect(normalizeSpanText("s e\u00a0\u00a0v r a c í .")).toBe("se vrací.");
  const printed = "Stížnost   s e   z a m í t á .";
  expect(normalizeSpanText(printed.replaceAll(" ", "\u00a0"))).toBe(
    normalizeSpanText(printed),
  );
});
