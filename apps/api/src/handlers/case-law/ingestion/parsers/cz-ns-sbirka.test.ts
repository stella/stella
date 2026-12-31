import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CZ_NS_SBIRKA_TEXT_HEADING,
  parseCzNsSbirkaText as uncheckedParseCzNsSbirkaText,
  readCzNsSbirkaPage,
} from "@stll/case-law-parsers/cz-ns-sbirka";
import { isHtmlBlock } from "@stll/case-law-parsers/html-whitespace";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { isExcludedHtmlTag } from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";

import {
  CZ_NS_SBIRKA_RECORDINGS,
  czNsSbirkaRecordedPage,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";

const parseCzNsSbirkaText = guardParser(uncheckedParseCzNsSbirkaText);

const IDENTITY = {
  postId: "1",
  sourceUrl: "https://sbirka.nsoud.cz/sbirka/1/",
  caseNumber: "1 Cdo 1/2020",
  ecli: undefined,
  court: "Nejvyšší soud",
  decisionDate: undefined,
  decisionType: undefined,
  keywords: [],
  statutes: [],
} as const;

/** Every label the collection's detail pages state. */
const LABELS = new Set([
  "Právní věta",
  "Anotace",
  "Soud",
  "Datum rozhodnutí",
  "Spisová značka",
  "Číslo rozhodnutí",
  "Rok",
  "Sešit",
  "Typ rozhodnutí",
  "Heslo",
  "Předpisy",
  "Druh",
  "Dotčená rozhodnutí",
  "Ústavní stížnost",
]);

describe("an entry's detail page", () => {
  test("every recording reads into known labels and a text that parses", () => {
    for (const postId of CZ_NS_SBIRKA_RECORDINGS) {
      const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      expect({ postId, title: page.title !== undefined }).toEqual({
        postId,
        title: true,
      });
      for (const label of page.fields.keys()) {
        expect({ postId, label, known: LABELS.has(label) }).toEqual({
          postId,
          label,
          known: true,
        });
      }
      expect(page.textHeading).toBe(CZ_NS_SBIRKA_TEXT_HEADING);
      const parsed = parseCzNsSbirkaText(page.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      expect(Result.isOk(parsed)).toBe(true);
    }
  });

  test("the court label's tooltip is not part of the label", () => {
    const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage("9586"));
    expect(page.fields.get("Soud")).toEqual(["Nejvyšší soud SSR"]);
  });

  test("provisions keep one entry per printed line", () => {
    const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage("9586"));
    expect(page.fields.get("Předpisy")?.at(0)).toBe(
      "92/1962 Sb. § 17 99/1963 Sb. § 5",
    );
    expect(page.fields.get("Předpisy")?.at(1)).toBe("§ 120");
  });

  test("the breadcrumb names the year and the issue", () => {
    const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage("13914"));
    expect(page.breadcrumb).toContain("Rok 2004");
    expect(page.breadcrumb).toContain("Sešit č. 7/2004");
  });
});

describe("the collection's text", () => {
  test("a centred bold paragraph is a heading; a wholly italic one is apparatus", () => {
    const parsed = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p style="text-align: justify"><em>Soud prvního stupně žalobu zamítl.</em></p>` +
        `<p style="text-align: center"><strong>Z odůvodnění:</strong></p>` +
        `<p style="text-align: justify">Dovolání je důvodné, <em>jak</em> uvedeno.</p>` +
        `<p style="text-align: justify"><strong>Tučně</strong> uprostřed.</p>` +
        `<p><em>Zdůrazněno soudem.</em></p>`,
      IDENTITY,
    );
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    expect(
      parsed.value.documentAst.blocks.map((block) => [
        block.type,
        "role" in block ? (block.role ?? null) : null,
        block.plainText,
      ]),
    ).toEqual([
      ["heading", "publisher-heading", "Sbírkový text rozhodnutí"],
      ["paragraph", "apparatus", "Soud prvního stupně žalobu zamítl."],
      ["heading", "section-heading", "Z odůvodnění:"],
      ["paragraph", null, "Dovolání je důvodné, jak uvedeno."],
      ["paragraph", null, "Tučně uprostřed."],
      // Italics after the court's words began are its own emphasis.
      ["paragraph", null, "Zdůrazněno soudem."],
    ]);
    expect(parsed.value.sections).toBeDefined();
  });

  test("numbered paragraphs carry the court's number", () => {
    const parsed = parseCzNsSbirkaText(
      `<p>1. Žalobou se žalobci domáhali zaplacení.</p>` +
        `<p>2. Soud prvního stupně žalobě vyhověl.</p>` +
        `<p>3. Odvolací soud rozsudek potvrdil.</p>`,
      IDENTITY,
    );
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    expect(
      parsed.value.documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" ? [block.number] : [],
      ),
    ).toEqual([1, 2, 3]);
  });

  test("source tabs and line breaks read as one space, as a browser shows them", () => {
    const lines = new Map<string, string[]>();
    for (const postId of CZ_NS_SBIRKA_RECORDINGS) {
      const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      const parsed = parseCzNsSbirkaText(page.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      const texts = parsed.value.documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" || block.type === "heading"
          ? [block.plainText]
          : [],
      );
      lines.set(postId, texts);
      for (const text of texts) {
        expect({
          postId,
          text,
          raw: /[\t\r]| {2}|\n\n|^\s|\s$/u.test(text),
        }).toEqual({
          postId,
          text,
          raw: false,
        });
      }
    }
    expect(lines.get("5819")).toContain("II.\nDovolání a vyjádření k němu");
    expect(
      lines.get("13914")?.some((text) => text.includes("1) na jaře roku 1998")),
    ).toBe(true);
  });

  test("an empty text cell is a typed failure, not an empty document", () => {
    expect(
      Result.isError(
        parseCzNsSbirkaText(
          `<p style="text-align: justify;"><em></p>`,
          IDENTITY,
        ),
      ),
    ).toBe(true);
  });

  test("older recorded entries split <br> walls, unpack misnested <em> wrappers, and emit Z odůvodnění: as a section heading", () => {
    const expected = [
      ["10001", 18, 1000],
      ["13914", 97, 5000],
      ["14047", 19, 4000],
      ["14085", 19, 4000],
      ["14095", 14, 5000],
      ["14098", 19, 2500],
      ["14102", 19, 4000],
    ] as const;

    for (const [postId, expectedBlocks, maxLenCeiling] of expected) {
      const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      const parsed = parseCzNsSbirkaText(page.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      const { blocks } = parsed.value.documentAst;
      expect({ postId, count: blocks.length }).toEqual({
        postId,
        count: expectedBlocks,
      });
      const longest = Math.max(
        ...blocks.map((block) => block.plainText.length),
      );
      expect(longest).toBeLessThan(maxLenCeiling);
      expect(
        blocks.some(
          (block) =>
            block.type === "heading" &&
            block.role === "section-heading" &&
            block.plainText === "Z odůvodnění:",
        ),
      ).toBe(true);
      expect(parsed.value.sections?.map((section) => section.title)).toContain(
        "Z odůvodnění:",
      );
    }
  });

  test("non-heading <p> splits at <br> while preserving inline formatting and keeping centred bold headings intact", () => {
    const parsed = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p style="text-align: center"><strong>II.<br>Dovolání a vyjádření k němu</strong></p>` +
        `<p><em>První <strong>tučný<br>pokračující</strong> odstavec.</em><br><br>Třetí odstavec.</p>` +
        `<p>Z odůvodnění napadeného rozsudku vyplývá, že dovolání je důvodné.</p>` +
        `<p>Z odôvodnenia:</p>` +
        `<p>Text odôvodnenia.</p>`,
      IDENTITY,
    );
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    const { blocks } = parsed.value.documentAst;
    expect(
      blocks.map((block) => [
        block.type,
        "role" in block ? (block.role ?? null) : null,
        block.plainText,
      ]),
    ).toEqual([
      ["heading", "publisher-heading", "Sbírkový text rozhodnutí"],
      ["heading", "section-heading", "II.\nDovolání a vyjádření k němu"],
      ["paragraph", null, "První tučný"],
      ["paragraph", null, "pokračující odstavec."],
      ["paragraph", null, "Třetí odstavec."],
      [
        "paragraph",
        null,
        "Z odůvodnění napadeného rozsudku vyplývá, že dovolání je důvodné.",
      ],
      ["heading", "section-heading", "Z odôvodnenia:"],
      ["paragraph", null, "Text odôvodnenia."],
    ]);
    // Bold + italic formatting survives across the <br> split.
    const firstSplit = blocks[2];
    const secondSplit = blocks[3];
    expect(
      firstSplit?.type === "paragraph" ? firstSplit.inlines : undefined,
    ).toEqual([
      {
        type: "italic",
        children: [
          { type: "text", text: "První " },
          { type: "bold", children: [{ type: "text", text: "tučný" }] },
        ],
      },
    ]);
    expect(
      secondSplit?.type === "paragraph" ? secondSplit.inlines : undefined,
    ).toEqual([
      {
        type: "italic",
        children: [
          { type: "bold", children: [{ type: "text", text: "pokračující" }] },
          { type: "text", text: " odstavec." },
        ],
      },
    ]);
  });

  test("HTML tables emit TableBlock with headers, spans, caption, inline formatting and empty-table filtering", () => {
    const parsed = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Z odůvodnění:</p>` +
        `<table>` +
        `<caption>Přehled lhůt</caption>` +
        `<thead><tr><th colspan="2">Údaj</th><th rowspan="2">Částka</th></tr></thead>` +
        `<tbody>` +
        `<tr><td><em>Položka</em> 1</td><td>§ 10<sup>2</sup></td><td>100 Kč</td></tr>` +
        `<tr></tr>` +
        `<tr><td colspan="1">Celkem</td><td>—</td><td><strong>100 Kč</strong></td></tr>` +
        `</tbody>` +
        `</table>` +
        `<table><tr><td>   </td></tr></table>`,
      IDENTITY,
    );
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    const { blocks } = parsed.value.documentAst;
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "heading",
      "paragraph",
      "table",
    ]);
    expect(blocks[2]?.plainText).toBe("Přehled lhůt");
    const table = blocks[3];
    if (table?.type !== "table") {
      throw new Error("Expected TableBlock");
    }
    expect(table.anchorId).toBe("t-4");
    expect(table.plainText).toBe(
      "Údaj\tČástka\nPoložka 1\t§ 102\t100 Kč\nCelkem\t—\t100 Kč",
    );
    expect(table.rows).toEqual([
      [
        {
          inlines: [{ type: "text", text: "Údaj" }],
          plainText: "Údaj",
          header: true,
          colSpan: 2,
        },
        {
          inlines: [{ type: "text", text: "Částka" }],
          plainText: "Částka",
          header: true,
          rowSpan: 2,
        },
      ],
      [
        {
          inlines: [
            { type: "italic", children: [{ type: "text", text: "Položka" }] },
            { type: "text", text: " 1" },
          ],
          plainText: "Položka 1",
        },
        {
          inlines: [
            { type: "text", text: "§ 10" },
            { type: "superscript", children: [{ type: "text", text: "2" }] },
          ],
          plainText: "§ 102",
        },
        {
          inlines: [{ type: "text", text: "100 Kč" }],
          plainText: "100 Kč",
        },
      ],
      [
        {
          inlines: [{ type: "text", text: "Celkem" }],
          plainText: "Celkem",
        },
        {
          inlines: [{ type: "text", text: "—" }],
          plainText: "—",
        },
        {
          inlines: [
            { type: "bold", children: [{ type: "text", text: "100 Kč" }] },
          ],
          plainText: "100 Kč",
        },
      ],
    ]);

    // A cell whose body holds only a non-empty table still parses cleanly.
    const tableOnly = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<table><tr><td>Jediná buňka</td></tr></table>`,
      IDENTITY,
    );
    expect(Result.isOk(tableOnly)).toBe(true);
    if (Result.isOk(tableOnly)) {
      expect(
        tableOnly.value.documentAst.blocks.map((block) => block.type),
      ).toEqual(["heading", "table"]);
    }
  });

  test("table cells separate block children and nested tables without gluing words", () => {
    const cellBlocks = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<table><tr>` +
        `<td><p>První věta</p><p>Druhá věta</p></td>` +
        `<td><p>Třetí</p><div>Čtvrtá</div></td>` +
        `</tr></table>`,
      IDENTITY,
    );
    if (Result.isError(cellBlocks)) {
      throw cellBlocks.error;
    }
    const table = cellBlocks.value.documentAst.blocks[1];
    if (table?.type !== "table") {
      throw new Error("Expected TableBlock");
    }
    expect(table.rows.map((row) => row.map((cell) => cell.plainText))).toEqual([
      ["První věta\nDruhá věta", "Třetí\nČtvrtá"],
    ]);

    const nestedTable = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<table><tr><td>Outer<table><tr><td>Inner1</td><td>Inner2</td></tr></table>Tail</td></tr></table>`,
      IDENTITY,
    );
    if (Result.isError(nestedTable)) {
      throw nestedTable.error;
    }
    const outer = nestedTable.value.documentAst.blocks[1];
    if (outer?.type !== "table") {
      throw new Error("Expected outer TableBlock");
    }
    expect(outer.rows.map((row) => row.map((cell) => cell.plainText))).toEqual([
      ["Outer\nInner1\nInner2\nTail"],
    ]);
  });

  test("blocks at any depth inside inline elements separate cleanly while keeping inline runs and marks", () => {
    // Review Input A: blocks nested below multiple inline wrappers.
    const deepInline = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<em><span><p>První odstavec.</p><p>Druhý odstavec.</p></span></em>`,
      IDENTITY,
    );
    if (Result.isError(deepInline)) {
      throw deepInline.error;
    }
    expect(
      deepInline.value.documentAst.blocks
        .slice(1)
        .map((block) => block.plainText),
    ).toEqual(["První odstavec.", "Druhý odstavec."]);

    // Review Input B: mixed inline run before nested blocks stays one paragraph with marks.
    const mixedInline = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<em>Úvod <strong>tučně</strong><p>První</p><p>Druhý</p></em>`,
      IDENTITY,
    );
    if (Result.isError(mixedInline)) {
      throw mixedInline.error;
    }
    const bodyBlocks = mixedInline.value.documentAst.blocks.slice(1);
    expect(bodyBlocks.map((block) => block.plainText)).toEqual([
      "Úvod tučně",
      "První",
      "Druhý",
    ]);
    expect(
      bodyBlocks[0]?.type === "paragraph" ? bodyBlocks[0].inlines : undefined,
    ).toEqual([
      {
        type: "italic",
        children: [
          { type: "text", text: "Úvod " },
          { type: "bold", children: [{ type: "text", text: "tučně" }] },
        ],
      },
    ]);
    expect(
      bodyBlocks[1]?.type === "paragraph" ? bodyBlocks[1].inlines : undefined,
    ).toEqual([
      { type: "italic", children: [{ type: "text", text: "První" }] },
    ]);
    expect(
      bodyBlocks[2]?.type === "paragraph" ? bodyBlocks[2].inlines : undefined,
    ).toEqual([
      { type: "italic", children: [{ type: "text", text: "Druhý" }] },
    ]);
  });

  test("reportEdition keeps section edition when body chapter I has no prose before chapter II (review input A)", () => {
    const inputA = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 36</p>` +
        `<p>Zpráva</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Předměty průzkumu<br>III. Závěry</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>II. PŘEDMĚTY PRŮZKUMU</p>` +
        `<p>1. Dokazování</p>` +
        `<p>Obsah.</p>` +
        `<p>III. ZÁVĚRY</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(inputA)) {
      throw inputA.error;
    }
    expect(inputA.value.reportEdition).toMatchObject({
      extent: "section",
      number: "36",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 36",
      },
    });
    if (inputA.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition for Input A");
    }
    expect(
      inputA.value.documentAst.blocks
        .slice(
          inputA.value.reportEdition.sectionPart.firstBlock,
          inputA.value.reportEdition.sectionPart.afterLastBlock,
        )
        .map((block) => block.plainText),
    ).toEqual(["1. Dokazování", "Obsah."]);
  });

  test("reportEdition keeps section edition when OBSAH includes numbered sub-items (review input B)", () => {
    const inputB = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 1</p>` +
        `<p>Zpráva</p>` +
        `<p>OBSAH<br>I. Úvod<br>1. Podkapitola<br>II. Rozhodnutí<br>III. Závěr</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>Úvod.</p>` +
        `<p>II. ROZHODNUTÍ</p>` +
        `<p>1. Podkapitola</p>` +
        `<p>Obsah.</p>` +
        `<p>III. ZÁVĚR</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(inputB)) {
      throw inputB.error;
    }
    expect(inputB.value.reportEdition).toMatchObject({
      extent: "section",
      number: "1",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 1",
      },
    });
    if (inputB.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition for Input B");
    }
    expect(
      inputB.value.documentAst.blocks
        .slice(
          inputB.value.reportEdition.sectionPart.firstBlock,
          inputB.value.reportEdition.sectionPart.afterLastBlock,
        )
        .map((block) => block.plainText),
    ).toEqual(["1. Podkapitola", "Obsah."]);

    // Separate `<p>OBSAH</p>` without chapter lines inside its own block is not a contents block (v6 parity).
    const separateObsah = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 36</p>` +
        `<p>OBSAH</p>` +
        `<p>I. Úvod</p>` +
        `<p>II. Předměty průzkumu</p>` +
        `<p>III. Závěry</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>II. PŘEDMĚTY PRŮZKUMU</p>` +
        `<p>1. Dokazování</p>` +
        `<p>Obsah.</p>` +
        `<p>III. ZÁVĚRY</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(separateObsah)) {
      throw separateObsah.error;
    }
    expect(separateObsah.value.reportEdition).toBeUndefined();
  });

  test("reportEdition matches pre-split structure on <br> lists, unbold chapter breaks, and shared-<p> blocks", () => {
    const withBrList = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>Úvod.</p>` +
        `<p>II. ROZHODNUTÍ</p>` +
        `<p>1. Podkapitola</p>` +
        `<p>Soud vyšel z těchto podkladů:<br>1. zprávy soudů<br>2. rozhodnutí krajů</p>` +
        `<p>III. ZÁVĚR</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(withBrList)) {
      throw withBrList.error;
    }
    expect(withBrList.value.reportEdition).toMatchObject({
      extent: "section",
      number: "5",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 5",
      },
    });
    if (withBrList.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition with <br> list in body");
    }
    expect(
      withBrList.value.documentAst.blocks
        .slice(
          withBrList.value.reportEdition.sectionPart.firstBlock,
          withBrList.value.reportEdition.sectionPart.afterLastBlock,
        )
        .map((block) => block.plainText),
    ).toEqual([
      "1. Podkapitola",
      "Soud vyšel z těchto podkladů:",
      "1. zprávy soudů",
      "2. rozhodnutí krajů",
    ]);

    const completeWithBrList = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>1. První téma</p>` +
        `<p>2. Druhé téma</p>` +
        `<p>II. ROZHODNUTÍ</p>` +
        `<p>1. První téma</p>` +
        `<p>Soud vyšel z těchto podkladů:<br>1. zprávy soudů<br>2. rozhodnutí krajů</p>` +
        `<p>2. Druhé téma</p>` +
        `<p>Další poznatky.</p>` +
        `<p>III. ZÁVĚR</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(completeWithBrList)) {
      throw completeWithBrList.error;
    }
    expect(completeWithBrList.value.reportEdition).toEqual({
      extent: "complete",
    });

    const unboldChapterBreak = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p>` +
        `<p>I. ÚVOD</p>` +
        `<p>Úvod.</p>` +
        `<p>II.<br>ROZHODNUTÍ</p>` +
        `<p>1. Podkapitola</p>` +
        `<p>Obsah.</p>` +
        `<p>III. ZÁVĚR</p>` +
        `<p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(unboldChapterBreak)) {
      throw unboldChapterBreak.error;
    }
    expect(unboldChapterBreak.value.reportEdition).toMatchObject({
      extent: "section",
      number: "5",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 5",
      },
    });
    if (unboldChapterBreak.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition with unbold chapter <br>");
    }
    expect(
      unboldChapterBreak.value.documentAst.blocks
        .slice(
          unboldChapterBreak.value.reportEdition.sectionPart.firstBlock,
          unboldChapterBreak.value.reportEdition.sectionPart.afterLastBlock,
        )
        .map((block) => block.plainText),
    ).toEqual(["1. Podkapitola", "Obsah."]);

    // Label, section heading, or listed sections sharing a <p> through <br> do not form an edition.
    const sharedParagraphCases = [
      `<p>Č. 5<br>Zpráva</p><p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p><p>I. ÚVOD</p><p>Úvod.</p><p>II. ROZHODNUTÍ</p><p>1. Podkapitola</p><p>Obsah.</p><p>III. ZÁVĚR</p><p>Závěr.</p>`,
      `<p>Č. 5</p><p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p><p>I. ÚVOD</p><p>Úvod.</p><p>II. ROZHODNUTÍ</p><p>1. Podkapitola<br>Obsah.</p><p>III. ZÁVĚR</p><p>Závěr.</p>`,
      `<p>Č. 5</p><p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>III. Závěr</p><p>I. ÚVOD</p><p>1. První téma<br>2. Druhé téma</p><p>II. ROZHODNUTÍ</p><p>1. První téma</p><p>Obsah první.</p><p>2. Druhé téma</p><p>Obsah druhý.</p><p>III. ZÁVĚR</p><p>Závěr.</p>`,
    ];
    for (const html of sharedParagraphCases) {
      const parsed = parseCzNsSbirkaText(
        `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>${html}`,
        IDENTITY,
      );
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      expect(parsed.value.reportEdition).toBeUndefined();
    }
  });

  test("reportEdition agrees with v6 on every recorded page", () => {
    for (const postId of CZ_NS_SBIRKA_RECORDINGS) {
      const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      const parsed = parseCzNsSbirkaText(page.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      expect({ postId, reportEdition: parsed.value.reportEdition }).toEqual({
        postId,
        reportEdition: undefined,
      });
    }
  });

  test("every recorded page retains exact words and order against an independent HTML reading", () => {
    const readIndependentWords = (html: string): string[] => {
      const $ = load(`<body>${html}</body>`);
      const parts: string[] = [];
      const walk = (node: AnyNode): void => {
        if (isText(node)) {
          parts.push(node.data);
          return;
        }
        if (!isTag(node) || isExcludedHtmlTag(node.tagName.toLowerCase())) {
          return;
        }
        const tag = node.tagName.toLowerCase();
        if (tag === "br" || tag === "hr") {
          parts.push(" ");
          return;
        }
        const block = isHtmlBlock(node);
        if (block) {
          parts.push(" ");
        }
        for (const child of node.children) {
          walk(child);
        }
        if (block) {
          parts.push(" ");
        }
      };
      for (const child of $("body").contents().toArray()) {
        walk(child);
      }
      const joined = parts.join("").replace(/\s+/gu, " ").trim();
      return joined === "" ? [] : joined.split(" ");
    };

    for (const postId of CZ_NS_SBIRKA_RECORDINGS) {
      const page = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      const parsed = parseCzNsSbirkaText(page.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      const actualJoined = parsed.value.documentAst.blocks
        .map((block) =>
          block.type === "paragraph" && block.number !== undefined
            ? `${String(block.number)}. ${block.plainText}`
            : block.plainText,
        )
        .join("\n")
        .replace(/\s+/gu, " ")
        .trim();
      const actualWords = actualJoined === "" ? [] : actualJoined.split(" ");
      expect({ postId, words: actualWords }).toEqual({
        postId,
        words: readIndependentWords(page.textHtml ?? ""),
      });
    }
  });
});
