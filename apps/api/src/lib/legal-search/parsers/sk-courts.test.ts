/**
 * Which parse failures condemn the document. The deferred-document walk
 * parks a decision on a failure `isUnreadablePdfError` recognises and
 * backs off on any other, so a false positive here turns a parser defect
 * into every decision it touches leaving the walk.
 */
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { markupResidueIn } from "@stll/case-law-parsers/markup-residue";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  buildSkDecisionPdfBlocks,
  isUnreadablePdfError,
  parseSkDecisionPdf as uncheckedParseSkDecisionPdf,
} from "@stll/case-law-parsers/sk-courts";
import type { Inline } from "@stll/legal-ast/document-ast";
import { documentAstSchema, plainTextOf } from "@stll/legal-ast/document-ast";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import appealLines from "@/api/lib/legal-search/parsers/fixtures/sk-courts-appeal-lines.json";

const parseSkDecisionPdf = guardParser(uncheckedParseSkDecisionPdf);

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** What parsing these bytes rejected with; a resolution fails the test. */
const parseFailure = async (pdfBytes: Uint8Array): Promise<unknown> =>
  await Promise.allSettled([
    parseSkDecisionPdf({
      pdfBytes,
      caseNumber: "1Cdo/1/2026",
      ecli: undefined,
      court: "Najvyšší súd Slovenskej republiky",
      decisionDate: undefined,
      decisionType: undefined,
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled"
      ? new Error("expected the parse to fail")
      : settlement.reason,
  );

describe("unreadable PDF failures", () => {
  test("Darkline's verdict on bytes it cannot recover is recognised", async () => {
    // Read from the real library rather than constructed here, so a
    // renamed error upstream fails this test instead of silently
    // sending every corrupt download down the backoff path.
    for (const bytes of [
      encode("%PDF-1.7 not a pdf"),
      encode("%PDF-1.4\n"),
      encode("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"),
      new Uint8Array(0),
    ]) {
      const failure = await parseFailure(bytes);

      expect(failure).toBeInstanceOf(Error);
      expect(isUnreadablePdfError(failure)).toBe(true);
    }
  });

  test("unattributed failures remain retryable", () => {
    for (const failure of [
      new Error("invalid_pdf"),
      new TypeError("Cannot read properties of undefined"),
      new RangeError("Maximum call stack size exceeded"),
      new AdapterFetchError({
        message: "Document fetch returned 503",
        adapterKey: "sk-courts",
        cursor: null,
      }),
      "UnrecoverableParseError",
      undefined,
    ]) {
      expect(isUnreadablePdfError(failure)).toBe(false);
    }
  });
});

describe("PDF source line retention", () => {
  test("keeps anonymized PDF segments and printed placeholders in the AST", () => {
    for (const placeholder of ["anonymizované", "[anonymizované]", "J. N."]) {
      const text = `Sťažovateľ ${placeholder} podal návrh.`;
      const blocks = buildSkDecisionPdfBlocks({
        lines: [
          {
            text,
            segments: [
              { text: "Sťažovateľ" },
              { text: placeholder, anonymized: true },
              { text: "podal návrh." },
            ],
            bold: false,
            fontSize: 10,
            pageIndex: 0,
          },
        ],
        metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
      });

      expect(blocks.map((block) => block.plainText).join("\n")).toBe(text);
      expect(blocks).toHaveLength(1);
      expect(blocks.at(0)).toMatchObject({
        type: "paragraph",
        inlines: expect.arrayContaining([
          { type: "text", text: placeholder, anonymized: true },
        ]),
      });
    }
  });

  const blocksFrom = (texts: string[]) =>
    buildSkDecisionPdfBlocks({
      lines: texts.map((text) => ({
        text,
        segments: [{ text }],
        bold: false,
        fontSize: 10,
        pageIndex: 0,
      })),
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });

  test("reads the wide word gap before squeezing paragraph spaces", () => {
    const blocks = blocksFrom(["č í m   s p á c h a l"]);
    expect(blocks.map((block) => block.plainText)).toEqual(["čím spáchal"]);
  });

  test("strips only a matching standalone header before merging body lines", () => {
    const blocks = blocksFrom(["Súd: Court", "The body survives."]);
    expect(blocks.map((block) => block.plainText).join(" ")).toBe(
      "The body survives.",
    );
  });

  test("keeps a header label followed by body text or a different source value", () => {
    for (const text of ["Súd: Court The body survives.", "Súd: Other court"]) {
      expect(
        blocksFrom([text])
          .map((block) => block.plainText)
          .join(" "),
      ).toBe(text);
    }
  });

  test("keeps digit-only amounts and numbered points at page boundaries", () => {
    for (const texts of [["1234", "Body"], ["Body", "1234"], ["1"]]) {
      expect(
        blocksFrom(texts)
          .map((block) => block.plainText)
          .join(" "),
      ).toBe(texts.join(" "));
    }
  });

  test("keeps digit-only text after a closing formula", () => {
    const lines = [
      {
        text: "Poučenie:",
        segments: [{ text: "Poučenie:" }],
        bold: true,
        fontSize: 10,
        pageIndex: 0,
      },
      {
        text: "V Bratislave dňa 1. januára 2026",
        segments: [{ text: "V Bratislave dňa 1. januára 2026" }],
        bold: false,
        fontSize: 10,
        pageIndex: 0,
      },
      {
        text: "123",
        segments: [{ text: "123" }],
        bold: true,
        fontSize: 11,
        pageIndex: 0,
      },
    ];
    const blocks = buildSkDecisionPdfBlocks({
      lines,
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });
    expect(blocks.find((block) => block.plainText === "123")).toMatchObject({
      type: "paragraph",
      role: "signature",
    });
  });
});

describe("publisher paragraph layout", () => {
  const positionedLines = (texts: readonly string[], leading: number) =>
    texts.map((text, index) => ({
      text,
      segments: [{ text }],
      bold: false,
      fontSize: 12,
      pageIndex: 0,
      position: { y: 720 - index * leading, height: 9 },
    }));

  test("two single-line paragraphs cannot train their gap into ordinary leading", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("Prvý krátky odsek.", { x: 72, y: 720, size: 12 });
    page.drawText("Druhý krátky odsek.", { x: 72, y: 696, size: 12 });
    const parsed = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(parsed.documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Prvý krátky odsek.",
      "Druhý krátky odsek.",
    ]);
    expect(
      parsed.documentAst.blocks.every((block) => block.type === "paragraph"),
    ).toBe(true);
  });

  test("ordinary leading keeps a long wrapped paragraph together", () => {
    const blocks = buildSkDecisionPdfBlocks({
      lines: positionedLines(
        [
          "Dlhý odsek pokračuje",
          "cez viacero riadkov",
          "bez zmeny odseku",
          "až po poslednú vetu.",
        ],
        18,
      ),
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });
    expect(blocks.map((block) => block.plainText)).toEqual([
      "Dlhý odsek pokračuje cez viacero riadkov bez zmeny odseku až po poslednú vetu.",
    ]);
  });

  test("a document of only short paragraphs retains every paragraph boundary", () => {
    const blocks = buildSkDecisionPdfBlocks({
      lines: positionedLines(
        [
          "Prvý krátky odsek.",
          "Druhý krátky odsek.",
          "Tretí krátky odsek.",
          "Štvrtý krátky odsek.",
          "Piaty krátky odsek.",
        ],
        24,
      ),
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });
    expect(blocks).toHaveLength(5);
    expect(blocks.every((block) => block.type === "paragraph")).toBe(true);
  });

  test("keeps appeal paragraphs and every lettered point across a page turn", () => {
    const blocks = buildSkDecisionPdfBlocks({
      lines: appealLines.map((line) => ({
        ...line,
        segments: [{ text: line.text }],
      })),
      metadata: {
        court: "Okresný súd Galanta",
        caseNumber: "10C/55/2022",
        ecli: undefined,
      },
    });
    expect(blocks).toHaveLength(14);
    expect(blocks.at(0)).toMatchObject({
      type: "heading",
      plainText: "Poučenie:",
    });
    expect(blocks.at(1)?.plainText).toEndWith("písomne.");
    expect(blocks.at(2)?.plainText).toStartWith("V odvolaní");
    expect(blocks.at(3)?.plainText).toEndWith("odvolania.");
    expect(blocks.at(4)?.plainText).toBe(
      "Odvolanie možno odôvodniť len tým, že",
    );
    for (const [index, letter] of Array.from("abcdefgh").entries()) {
      expect(blocks.at(index + 5)?.plainText).toStartWith(`${letter}) `);
    }
    expect(blocks.at(6)?.plainText).toEndWith("práva na spravodlivý proces,");
    expect(blocks.at(13)?.plainText).toStartWith("Odvolanie proti rozhodnutiu");
    // Every source token survives reflow, in source order.
    const words = (text: string) => text.trim().split(/\s+/u);
    expect(words(blocks.map((block) => block.plainText).join(" "))).toEqual(
      words(appealLines.map((line) => line.text).join(" ")),
    );
  });

  test.each([
    { height: 13.63, leading: 12 },
    { height: 7.18, leading: 18 },
  ])(
    "blank-line detection scales with font metrics %j and ignores page turns",
    ({ height, leading }) => {
      for (const scale of [0.5, 0.75, 1]) {
        const lines = [
          { text: "Prvý odsek", y: 700, pageIndex: 0 },
          { text: "pokračuje.", y: 700 - leading, pageIndex: 0 },
          { text: "Druhý odsek", y: 700 - 3 * leading, pageIndex: 0 },
          { text: "pokračuje cez stranu.", y: 760, pageIndex: 1 },
        ].map(({ text, y, pageIndex }) => ({
          text,
          segments: [{ text }],
          bold: false,
          fontSize: 10 * scale,
          pageIndex,
          position: { y: y * scale, height: height * scale },
        }));
        expect(
          buildSkDecisionPdfBlocks({
            lines,
            metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
          }).map((block) => block.plainText),
        ).toEqual([
          "Prvý odsek pokračuje.",
          "Druhý odsek pokračuje cez stranu.",
        ]);
      }
    },
  );

  test("removes the bounded metadata table but retains its labels in body text", () => {
    const texts = [
      "Súd: Court",
      "Spisová značka: 1/2026",
      "Identifikačné číslo súdneho spisu: 2322203970",
      "Dátum vydania rozhodnutia: 23. 02. 2023",
      "Meno a priezvisko sudcu, VSÚ: A. B.",
      "ECLI: ECLI:SK:TEST:2026:1",
      "Rozsudok",
      "Identifikačné číslo súdneho spisu: 2322203970",
    ];
    const build = (source: string[]) =>
      buildSkDecisionPdfBlocks({
        lines: source.map((text) => ({
          text,
          segments: [{ text }],
          bold: false,
          fontSize: text === "Rozsudok" ? 20 : 10,
          pageIndex: 0,
        })),
        metadata: {
          court: "Court",
          caseNumber: "1/2026",
          ecli: "ECLI:SK:TEST:2026:1",
        },
      });
    expect(build(texts).map((block) => block.plainText)).toEqual([
      "Rozsudok",
      "Identifikačné číslo súdneho spisu: 2322203970",
    ]);
    expect(
      build([
        ...texts.slice(0, 6),
        "Identifikačné číslo súdneho spisu: 2322203970",
      ]).at(0)?.plainText,
    ).toBe("Identifikačné číslo súdneho spisu: 2322203970");
    expect(
      build([...texts.slice(0, 4), "Neznámy údaj: D. G.", ...texts.slice(4)])
        .map((block) => block.plainText)
        .join(" "),
    ).toContain("Neznámy údaj: D. G.");
  });

  test("uses extracted PDF coordinates to retain blank paragraph lines", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    for (const [text, y] of [
      ["First paragraph", 700],
      ["continues.", 688],
      ["Second paragraph", 664],
      ["continues.", 652],
    ] as const) {
      page.drawText(text, { x: 70, y, size: 10 });
    }
    const parsed = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: "rozsudok",
    });
    expect(
      parsed.documentAst.blocks
        .filter((block) => block.type === "paragraph")
        .map((block) => block.plainText),
    ).toEqual(["First paragraph continues.", "Second paragraph continues."]);
  });
});

describe("PDF byte fixture text retention", () => {
  const parseLines = async (texts: string[]) => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    for (const [index, text] of texts.entries()) {
      page.drawText(text, { x: 70, y: 700 - index * 12, size: 10 });
    }
    return await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      ecli: "ECLI:SK:TEST:2026:1",
      court: "Court",
      decisionDate: undefined,
      decisionType: undefined,
    });
  };

  test("retains a wide word gap through PDF extraction", async () => {
    const { fulltext } = await parseLines(["s a   z a s t a v u j e"]);
    expect(fulltext).toBe("sa zastavuje");
  });

  test("retains a wide word gap across a change of weight", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("s a   ", { x: 70, y: 700, size: 10 });
    page.drawText("z a s t a v u j e", {
      x: 92,
      y: 700,
      size: 10,
      font: "Helvetica-Bold",
    });
    const { fulltext } = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      ecli: undefined,
      court: "Court",
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(fulltext).toBe("sa zastavuje");
  });

  test("does not discard body text merged after a metadata header", async () => {
    const { fulltext } = await parseLines([
      "ECLI: ECLI:SK:TEST:2026:1",
      "The body survives.",
    ]);
    expect(fulltext).toBe("The body survives.");
  });

  test("keeps numeric content through extraction at either page boundary", async () => {
    for (const texts of [["1234", "Body"], ["Body", "1234"], ["1"]]) {
      const { fulltext } = await parseLines(texts);
      expect(fulltext.replaceAll(/\s+/gu, " ")).toBe(texts.join(" "));
    }
  });

  test("keeps an unknown publisher literal as ordinary text", async () => {
    const { fulltext } = await parseLines(["fe&ion;"]);

    expect(fulltext).toBe("fe&ion;");
    expect(markupResidueIn(fulltext)).toBeUndefined();
  });

  test("still reports recognized references left in PDF text", async () => {
    for (const reference of ["&amp;amp;", "&eacute;"]) {
      const { fulltext } = await parseLines([reference]);

      expect(fulltext).toContain(reference);
      expect(markupResidueIn(fulltext)).toMatchObject({
        rule: "entity",
        excerpt: reference,
      });
    }
  });
});

test("bold Roman verdict items keep their holding role and reasoning titles become headings", async () => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ size: "letter" });
  const lines = [
    { text: "rozhodol:", font: "Helvetica-Bold" },
    { text: "I. Súd žalobu zamieta.", font: "Helvetica-Bold" },
    { text: "II. Náhradu nepriznáva.", font: "Helvetica-Bold" },
    { text: "Odôvodnenie:", font: "Helvetica-Bold" },
    { text: "Text odovodnenia.", font: "Helvetica" },
    { text: "XII. Argumentacia", font: "Helvetica-Bold" },
    { text: "Dalsi text.", font: "Helvetica" },
  ];
  for (const [index, line] of lines.entries()) {
    page.drawText(line.text, {
      x: 50,
      y: 700 - index * 20,
      size: 10,
      font: line.font,
    });
  }
  const { documentAst } = await parseSkDecisionPdf({
    pdfBytes: pdf.bytes(),
    caseNumber: "1C/1/2024",
    ecli: undefined,
    court: "Okresný súd",
    decisionDate: undefined,
    decisionType: undefined,
  });
  for (const text of ["I. Súd žalobu zamieta.", "II. Náhradu nepriznáva."]) {
    expect(
      documentAst.blocks.find((block) => block.plainText === text),
    ).toMatchObject({
      type: "paragraph",
      role: "holding",
    });
  }
  expect(
    documentAst.blocks.find((block) => block.plainText === "XII. Argumentacia"),
  ).toMatchObject({ type: "heading", level: 3 });
});

test("a title set over two lines, and a repeated section marker, keep identities of their own", async () => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ size: "letter" });
  const lines = [
    { text: "ROZSUDOK V MENE", font: "Helvetica-Bold", size: 16 },
    {
      text: "SLOVENSKEJ REPUBLIKY",
      font: "Helvetica-Bold",
      size: 16,
    },
    { text: "rozhodol:", font: "Helvetica-Bold", size: 10 },
    { text: "Súd žalobu zamieta.", font: "Helvetica", size: 10 },
    { text: "rozhodol:", font: "Helvetica-Bold", size: 10 },
    { text: "Náhradu nepriznáva.", font: "Helvetica", size: 10 },
  ];
  for (const [index, line] of lines.entries()) {
    page.drawText(line.text, {
      x: 50,
      y: 700 - index * 30,
      size: line.size,
      font: line.font,
    });
  }
  const { documentAst } = await parseSkDecisionPdf({
    pdfBytes: pdf.bytes(),
    caseNumber: "17Co/1/2023",
    ecli: undefined,
    court: "Krajský súd",
    decisionDate: undefined,
    decisionType: "rozsudok",
  });
  const anchors = documentAst.blocks.map(({ anchorId }) => anchorId);
  const ids = documentAst.blocks.map(({ id }) => id);

  expect(new Set(anchors).size).toBe(anchors.length);
  expect(new Set(ids).size).toBe(ids.length);
  expect(anchors).toContain("h-title");
  expect(
    documentAst.blocks
      .filter(
        (block) => block.type === "heading" && block.role === "decision-title",
      )
      .map((block) => block.plainText),
  ).toEqual(["ROZSUDOK"]);
  // The formula is set in the title's type over its two lines, and is the
  // court's opening words, not its title.
  expect(
    documentAst.blocks
      .filter((block) => block.type === "paragraph")
      .map((block) => block.plainText),
  ).toEqual([
    "V MENE SLOVENSKEJ REPUBLIKY",
    "Súd žalobu zamieta.",
    "Náhradu nepriznáva.",
  ]);
});

describe("reader-compatible Slovak heading identities", () => {
  const build = (texts: string[]) => {
    const blocks = buildSkDecisionPdfBlocks({
      lines: texts.map((text) => ({
        text,
        segments: [{ text, bold: true }],
        bold: true,
        fontSize: text === text.toUpperCase() ? 20 : 10,
        pageIndex: 0,
      })),
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });
    return {
      version: 1,
      source: {
        system: "test",
        documentId: "synthetic",
        webUrl: "",
        printUrl: "",
      },
      metadata: {
        caseNumber: "1/2026",
        ecli: null,
        court: "Court",
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks,
    };
  };

  test("consecutive bold title lines form one reader heading, the formula apart", () => {
    const ast = build([
      "TRESTNÝ",
      "ROZKAZ V MENE",
      "SLOVENSKEJ REPUBLIKY",
      "rozhodol:",
    ]);
    expect(
      ast.blocks.filter(
        (block) => block.type === "heading" && block.role === "decision-title",
      ),
    ).toMatchObject([
      {
        type: "heading",
        anchorId: "h-title",
        plainText: "TRESTNÝ ROZKAZ",
      },
    ]);
    expect(ast.blocks[1]).toMatchObject({
      type: "paragraph",
      role: "opening-formula",
      plainText: "V MENE SLOVENSKEJ REPUBLIKY",
    });
    expect(v.safeParse(documentAstSchema, ast).success).toBe(true);
  });

  test("the formula keeps the formatting it was printed in when read off the title", () => {
    const blocks = buildSkDecisionPdfBlocks({
      lines: [
        { text: "ROZSUDOK V MENE", bold: true },
        { text: "SLOVENSKEJ REPUBLIKY", bold: false },
        { text: "rozhodol:", bold: true },
      ].map(({ text, bold }) => ({
        text,
        segments: [bold ? { text, bold: true as const } : { text }],
        bold,
        fontSize: text === text.toUpperCase() ? 20 : 10,
        pageIndex: 0,
      })),
      metadata: { court: "Court", caseNumber: "1/2026", ecli: undefined },
    });
    const [title, formula] = blocks;
    expect(title).toMatchObject({
      type: "heading",
      role: "decision-title",
      plainText: "ROZSUDOK",
    });
    expect(formula).toMatchObject({
      type: "paragraph",
      role: "opening-formula",
      plainText: "V MENE SLOVENSKEJ REPUBLIKY",
    });
    const boldTexts = (inlines: readonly Inline[]): string[] =>
      inlines.flatMap((inline) =>
        inline.type === "bold" ? [plainTextOf(inline.children)] : [],
      );
    expect(title?.type === "heading" ? boldTexts(title.inlines) : []).toEqual([
      "ROZSUDOK",
    ]);
    expect(
      formula?.type === "paragraph" ? boldTexts(formula.inlines) : [],
    ).toEqual(["V MENE"]);
  });

  test("repeated fixed section anchors remain unique for the reader", () => {
    const ast = build([
      "ROZSUDOK",
      "Preamble",
      "UZNESENIE",
      "rozhodol:",
      "Holding",
      "rozhodol:",
      "Odôvodnenie:",
      "Reasoning",
      "Odôvodnenie:",
      "Poučenie:",
      "Instruction",
      "Poučenie:",
    ]);
    const anchors = ast.blocks.map((block) => block.anchorId);
    expect(new Set(anchors).size).toBe(anchors.length);
    expect(
      ast.blocks
        .filter((block) => block.type === "heading")
        .map((block) => block.anchorId),
    ).toEqual([
      "h-title",
      "h-title-2",
      "h-holding",
      "h-holding-2",
      "h-reasoning",
      "h-reasoning-2",
      "h-instruction",
      "h-instruction-2",
    ]);
    expect(v.safeParse(documentAstSchema, ast).success).toBe(true);
  });
});

describe("paragraphs across the PDF's line wraps", () => {
  type Line = { text: string; bold?: boolean; fontSize?: number };
  const plain = (text: string): Line => ({ text });
  const bold = (text: string): Line => ({ text, bold: true });

  /**
   * A general-court resolution as the reader extracts it: one line per printed
   * line, justified near column 80. Written for this test in the court's
   * register; not a real decision.
   */
  const RESOLUTION: readonly Line[] = [
    { text: "Uznesenie", fontSize: 20 },
    plain(
      "Okresný súd Mesto v exekučnej veci oprávneného: Firma, s. r. o., so sídlom",
    ),
    plain(
      "Mesto, Hlavná 1, proti povinnému: A. B., bytom Mesto, o vymoženie sumy 1 000",
    ),
    plain(
      "eur s príslušenstvom, vedenej u súdneho exekútora so sídlom v Meste, ktorým je",
    ),
    plain(
      "JUDr. Adam Vzorový, pod sp. zn. EX 100/2003, o návrhu povinného na zastavenie",
    ),
    plain("exekúcie, takto"),
    bold("r o z h o d o l :"),
    plain("Exekúciu z a s t a v u j e ."),
    bold("o d ô v o d n e n i e :"),
    plain(
      "1. Na základe poverenia na vykonanie exekúcie, ktoré súd vydal dňa 22.",
    ),
    plain(
      "10. 2003, začal súdny exekútor exekúciu na vymoženie pohľadávky oprávneného.",
    ),
    plain(
      "2. Povinný podal návrh na zastavenie exekúcie, ktorý odôvodnil tým, že jeho",
    ),
    plain(
      "pohľadávka zanikla zaplatením ešte pred začatím exekúcie, čo preukázal v bode",
    ),
    plain("22."),
    plain(
      "3. Súd návrhu vyhovel, lebo pohľadávka bola zaplatená, a exekúciu zastavil.",
    ),
    bold("P o u č e n i e :"),
    plain(
      "Proti tomuto uzneseniu je prípustné odvolanie do pätnástich dní odo dňa jeho",
    ),
    plain("doručenia na súd, ktorý rozhodnutie vydal."),
    plain("V Meste dňa 1. februára 2004"),
    plain("JUDr. Ivana Vzorová"),
    plain("sudkyňa"),
  ];

  const blocksOf = (lines: readonly Line[]) =>
    buildSkDecisionPdfBlocks({
      lines: lines.map(
        ({ text, bold: isBold = false, fontSize = 10 }, index) => ({
          text,
          segments: [isBold ? { text, bold: true } : { text }],
          bold: isBold,
          fontSize,
          pageIndex: 0,
          layout: {
            x: 70,
            y: 700 - index * 14,
            height: 10,
            width: text.length * 5,
            pageIndex: 0,
          },
        }),
      ),
      metadata: {
        court: "Okresný súd Mesto",
        caseNumber: "1Er/1/2003",
        ecli: undefined,
      },
    });

  test("a sentence wrapped before an academic title stays one paragraph", () => {
    const intro = blocksOf(RESOLUTION).find((block) =>
      block.plainText.startsWith("Okresný súd Mesto"),
    );
    expect(intro?.plainText).toBe(
      "Okresný súd Mesto v exekučnej veci oprávneného: Firma, s. r. o., so sídlom Mesto, Hlavná 1, proti povinnému: A. B., bytom Mesto, o vymoženie sumy 1 000 eur s príslušenstvom, vedenej u súdneho exekútora so sídlom v Meste, ktorým je JUDr. Adam Vzorový, pod sp. zn. EX 100/2003, o návrhu povinného na zastavenie exekúcie, takto",
    );
  });

  test("a date wrapped after its day stays in its paragraph and opens no point", () => {
    const blocks = blocksOf(RESOLUTION);
    expect(
      blocks.find((block) => block.plainText.startsWith("1. ")),
    ).toMatchObject({
      type: "paragraph",
      plainText:
        "1. Na základe poverenia na vykonanie exekúcie, ktoré súd vydal dňa 22. 10. 2003, začal súdny exekútor exekúciu na vymoženie pohľadávky oprávneného.",
    });
    expect(blocks.some((block) => block.plainText.startsWith("10. 2003"))).toBe(
      false,
    );
  });

  test("numbered points, the closing formula and the signature stay apart", () => {
    const texts = blocksOf(RESOLUTION).map((block) => block.plainText);
    expect(texts.slice(-8)).toEqual([
      "odôvodnenie:",
      "1. Na základe poverenia na vykonanie exekúcie, ktoré súd vydal dňa 22. 10. 2003, začal súdny exekútor exekúciu na vymoženie pohľadávky oprávneného.",
      "2. Povinný podal návrh na zastavenie exekúcie, ktorý odôvodnil tým, že jeho pohľadávka zanikla zaplatením ešte pred začatím exekúcie, čo preukázal v bode 22.",
      "3. Súd návrhu vyhovel, lebo pohľadávka bola zaplatená, a exekúciu zastavil.",
      "Poučenie:",
      "Proti tomuto uzneseniu je prípustné odvolanie do pätnástich dní odo dňa jeho doručenia na súd, ktorý rozhodnutie vydal.",
      "V Meste dňa 1. februára 2004",
      "JUDr. Ivana Vzorová sudkyňa",
    ]);
  });

  test("a numbered point after a day number at a full line's end stays a point", () => {
    const point =
      "10. Súd ďalej uvádza, že oprávnený sa k návrhu povinného nijako nevyjadril.";
    const texts = blocksOf([
      ...RESOLUTION.slice(0, 9),
      plain(
        "1. Exekútor začal exekúciu a povinný sa k nej vyjadril tak, ako uvádza bod 22.",
      ),
      plain(point),
    ]).map((block) => block.plainText);
    expect(texts.at(-1)).toBe(point);
  });

  const PROSE = Array.from({ length: 8 }, () =>
    plain(
      "Súd uviedol všetky rozhodujúce skutkové okolnosti a vykonal dokazovanie",
    ),
  );

  test("numbered points opening in lowercase stay apart", () => {
    const first =
      "1. žalovaný je povinný zaplatiť žalobcovi trovy konania vo výške 100 eur";
    const second =
      "2. žalobcovi sa priznáva právo na náhradu trov odvolacieho konania";
    const texts = blocksOf([
      ...PROSE,
      bold("rozhodol:"),
      plain(first),
      plain(second),
    ]).map((block) => block.plainText);
    expect(texts.slice(-2)).toEqual([first, second]);
  });

  test("the next point in sequence opening with a year stays a point", () => {
    const ninth =
      "9. Súd posúdil námietku tak, ako ju oprávnený uviedol vo svojom bode 22.";
    const tenth =
      "10. 2023 bol rokom, v ktorom došlo k zaplateniu celej dlžnej sumy.";
    const texts = blocksOf([
      ...PROSE,
      bold("rozhodol:"),
      plain(ninth),
      plain(tenth),
    ]).map((block) => block.plainText);
    expect(texts.slice(-2)).toEqual([ninth, tenth]);
  });

  test("a signature after the closing date stays a signature", () => {
    const blocks = blocksOf([
      ...Array.from({ length: 8 }, () =>
        plain("Súd vo veci vykonal dokazovanie a zistil"),
      ),
      bold("Poučenie:"),
      plain("Odvolanie sa podáva do pätnástich dní."),
      plain("V Bratislave dňa 30. septembra 2026"),
      plain("JUDr. Jana Novotná, predsedníčka senátu"),
    ]);
    expect(
      blocks.slice(-2).map(({ plainText, ...block }) => ({
        plainText,
        role: "role" in block ? block.role : undefined,
      })),
    ).toEqual([
      { plainText: "V Bratislave dňa 30. septembra 2026", role: "closing" },
      {
        plainText: "JUDr. Jana Novotná, predsedníčka senátu",
        role: "signature",
      },
    ]);
  });

  test("a point out of sequence opening in lowercase stays a point", () => {
    const first =
      "1. žalovaný je povinný zaplatiť žalobcovi trovy konania vo výške 100 eur";
    const third =
      "3. žalobcovi sa priznáva právo na náhradu trov odvolacieho konania";
    const texts = blocksOf([
      ...PROSE,
      bold("rozhodol:"),
      plain(first),
      plain(third),
    ]).map((block) => block.plainText);
    expect(texts.slice(-2)).toEqual([first, third]);
  });

  test("signatures after a closing formula stay apart in any section", () => {
    const signatures = [
      "V Bratislave dňa 30. septembra 2026",
      "JUDr. Jana Novotná, predsedníčka senátu",
      "JUDr. Adam Vzorový, člen senátu",
    ];
    const texts = blocksOf([
      ...Array.from({ length: 8 }, () =>
        plain("Súd vo veci vykonal dokazovanie a zistil"),
      ),
      bold("Odôvodnenie:"),
      ...signatures.map(plain),
    ]).map((block) => block.plainText);
    expect(texts.slice(-3)).toEqual(signatures);
  });

  test("a January date split after its day stays in its point", () => {
    const texts = blocksOf([
      ...PROSE,
      bold("Odôvodnenie:"),
      plain(
        "1. Na základe poverenia na vykonanie exekúcie, ktoré súd vydal dňa 22.",
      ),
      plain(
        "2. 2003, začal súdny exekútor exekúciu na vymoženie pohľadávky oprávneného.",
      ),
    ]).map((block) => block.plainText);
    expect(texts.at(-1)).toBe(
      "1. Na základe poverenia na vykonanie exekúcie, ktoré súd vydal dňa 22. 2. 2003, začal súdny exekútor exekúciu na vymoženie pohľadávky oprávneného.",
    );
  });
});

describe("unnumbered PDF paragraph boundaries", () => {
  test.each([
    {
      signal: "short final line before a capitalised sentence",
      first: "The first paragraph ends.",
      next: "Another paragraph starts with the evidence that the court considered.",
      x: 70,
      y: 686,
    },
    {
      signal: "short final line without terminal punctuation",
      first: "The first paragraph ends here",
      next: "Another paragraph starts with the evidence that the court considered.",
      x: 70,
      y: 686,
    },
    {
      signal: "indent after a short final line",
      first: "The first paragraph ends here",
      next: "another paragraph starts here and explains the decision of the court",
      x: 90,
      y: 686,
    },
    {
      signal: "vertical gap",
      first: "The first paragraph ends here",
      next: "another paragraph starts here",
      x: 70,
      y: 670,
    },
  ])(
    "preserves two paragraphs separated by $signal",
    async ({ first, next, x, y }) => {
      const pdf = new PdfFixture();
      const page = pdf.addPage({ size: "letter" });
      page.drawText(first, { x: 70, y: 700, size: 10 });
      page.drawText(next, { x, y, size: 10 });
      const { documentAst } = await parseSkDecisionPdf({
        pdfBytes: pdf.bytes(),
        caseNumber: "1/2026",
        court: "Court",
        ecli: undefined,
        decisionDate: undefined,
        decisionType: undefined,
      });
      expect(
        documentAst.blocks
          .filter((block) => block.type === "paragraph")
          .map((block) => block.plainText),
      ).toEqual([first, next]);
    },
  );

  test.each([
    {
      followingX: 90,
      followingBodyX: 70,
      marker: "",
      opening: "The",
      tail: ["and explains how the court assessed the amounts claimed."],
    },
    {
      followingX: 110,
      followingBodyX: 70,
      marker: "",
      opening: "The",
      tail: ["and explains how the court assessed the amounts claimed."],
    },
    {
      followingX: 70,
      followingBodyX: 100,
      marker: "2. ",
      opening: "The",
      tail: [
        "and the costs",
        "claimed by the parties in their written submissions.",
      ],
    },
    {
      followingX: 70,
      followingBodyX: 70,
      marker: "",
      opening: "the",
      tail: ["and explains how the court assessed the amounts claimed."],
    },
  ])(
    "hanging continuation lines stay together before the next paragraph at $followingX",
    async ({ followingX, followingBodyX, marker, opening, tail }) => {
      const first = [
        "1. The court considered the application and examined all the evidence",
        "before reaching its conclusion and explaining the applicable rules",
        "to the parties before it made its final decision on the application.",
        "The court dismissed the claim.",
      ];
      const following = [
        `${marker}${opening} following paragraph addresses the costs of these proceedings`,
        ...tail,
      ];
      const pdf = new PdfFixture();
      const page = pdf.addPage({ size: "letter" });
      for (const [index, text] of first.entries()) {
        page.drawText(text, {
          x: index === 0 ? 70 : 90,
          y: 700 - index * 14,
          size: 10,
        });
      }
      for (const [index, text] of following.entries()) {
        page.drawText(text, {
          x: index === 0 ? followingX : followingBodyX,
          y: 644 - index * 14,
          size: 10,
        });
      }
      const { documentAst } = await parseSkDecisionPdf({
        pdfBytes: pdf.bytes(),
        caseNumber: "1/2026",
        court: "Court",
        ecli: undefined,
        decisionDate: undefined,
        decisionType: undefined,
      });
      expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
        first.join(" "),
        following.join(" "),
      ]);
    },
  );

  test.each([{ pitch: 14 }, { pitch: 18 }])(
    "sentences at a full printed line boundary stay in one paragraph (pitch $pitch)",
    async ({ pitch }) => {
      const pdf = new PdfFixture();
      const page = pdf.addPage({ size: "letter" });
      const first = "The court considered the application.";
      const next = "The court rejected the application.";
      page.drawText(first, { x: 70, y: 700, size: 10 });
      page.drawText(next, { x: 70, y: 700 - pitch, size: 10 });
      const { documentAst } = await parseSkDecisionPdf({
        pdfBytes: pdf.bytes(),
        caseNumber: "1/2026",
        court: "Court",
        ecli: undefined,
        decisionDate: undefined,
        decisionType: undefined,
      });
      expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
        `${first} ${next}`,
      ]);
    },
  );

  // Paragraph gaps derive from font metrics, so a wide pitch stays ordinary
  // leading only below the font-metric gap, however often it repeats.
  test("an established wide line pitch keeps a multi-sentence paragraph together", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    const text = "The court considered the application.";
    for (const y of [700, 682, 664]) {
      page.drawText(text, { x: 70, y, size: 10 });
    }
    const { documentAst } = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      `${text} ${text} ${text}`,
    ]);
  });

  test("a paragraph gap is measured against the page's ordinary line pitch", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    const first = "The court considered the application";
    const second = "and reviewed the evidence presented";
    const next = "another paragraph explains the decision";
    page.drawText(first, { x: 70, y: 700, size: 10 });
    page.drawText(second, { x: 70, y: 686, size: 10 });
    page.drawText(next, { x: 70, y: 666, size: 10 });
    const { documentAst } = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      `${first} ${second}`,
      next,
    ]);
  });

  test("keeps a name after its academic title and a bold continuation inside the paragraph", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("The application was filed by JUDr.", {
      x: 70,
      y: 700,
      size: 10,
    });
    page.drawText("Adam Example and the court", { x: 70, y: 686, size: 10 });
    page.drawText("granted it.", {
      x: 70,
      y: 672,
      size: 10,
      font: "Helvetica-Bold",
    });
    const { documentAst } = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "The application was filed by JUDr. Adam Example and the court granted it.",
    ]);
  });

  test("joins lines inside one paragraph from their PDF geometry", async () => {
    const pdf = new PdfFixture();
    const page = pdf.addPage({ size: "letter" });
    page.drawText("The court considered the", { x: 70, y: 700, size: 10 });
    page.drawText("application before it.", { x: 70, y: 686, size: 10 });
    const { documentAst } = await parseSkDecisionPdf({
      pdfBytes: pdf.bytes(),
      caseNumber: "1/2026",
      court: "Court",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: undefined,
    });
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "The court considered the application before it.",
    ]);
  });
});
