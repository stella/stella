import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
  CZ_NS_SBIRKA_TEXT_HEADING,
  parseCzNsSbirkaText as uncheckedParseCzNsSbirkaText,
  readCzNsSbirkaPage,
} from "@stll/case-law-parsers/cz-ns-sbirka";
import { isHtmlBlock } from "@stll/case-law-parsers/html-whitespace";
import {
  getParserLogger,
  setParserLogger,
} from "@stll/case-law-parsers/parser-logger";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { isExcludedHtmlTag } from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";
import {
  hasBlockInlines,
  hasInlineChildren,
  type Inline,
} from "@stll/legal-ast/document-ast";

import {
  composeCollectionDocument,
  type LoadedCollectionPublication,
} from "@/api/handlers/case-law/decisions/compose-collection-document";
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
      expect(page.extraUnlabelledRows).toBe(0);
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

  test("extra unlabelled table rows are counted instead of dropped silently", () => {
    const baseRow =
      `<tr><td>Soud:</td><td>Nejvyšší soud</td></tr>` +
      `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div><p>Text A.</p></td></tr>`;
    const wrapTable = (extraRows: string) =>
      `<h1>Rozhodnutí</h1><table class="content-table"><tbody>${baseRow}${extraRows}</tbody></table>`;

    // Second unlabelled row without a heading: counted, never dropped silently.
    const withExtraText = readCzNsSbirkaPage(
      wrapTable(`<tr><td></td><td><p>Text B.</p></td></tr>`),
    );
    expect(withExtraText.textHeading).toBe(CZ_NS_SBIRKA_TEXT_HEADING);
    expect(withExtraText.textHtml).toContain("Text A.");
    expect(withExtraText.extraUnlabelledRows).toBe(1);

    // Duplicate heading row: last text row wins (matching pre-split behavior)
    // and the extra row stays counted.
    const withDuplicateHeading = readCzNsSbirkaPage(
      wrapTable(
        `<tr><td></td><td><div class="detail-section__table-heading"><span>Druhy</span></div><p>Text B.</p></td></tr>`,
      ),
    );
    expect(withDuplicateHeading.textHeading).toBe("Druhy");
    expect(withDuplicateHeading.textHtml).toContain("Text B.");
    expect(withDuplicateHeading.textHtml).not.toContain("Text A.");
    expect(withDuplicateHeading.extraUnlabelledRows).toBe(1);

    // Recorded page with a second heading row in either order: last wins and
    // the extra row is counted.
    const recorded = czNsSbirkaRecordedPage("9586");
    const recordedPage = readCzNsSbirkaPage(recorded);
    const secondHeadingRow = `<tr><td></td><td><div class="detail-section__table-heading"><span>Druhy</span></div><p>Text B.</p></td></tr>`;
    const appendedHeading = readCzNsSbirkaPage(
      recorded.replace("</tbody>", () => `${secondHeadingRow}</tbody>`),
    );
    expect(appendedHeading.textHeading).toBe("Druhy");
    expect(appendedHeading.textHtml).toContain("Text B.");
    expect(appendedHeading.extraUnlabelledRows).toBe(1);

    const prependedHeading = readCzNsSbirkaPage(
      recorded.replace("<tbody>", () => `<tbody>${secondHeadingRow}`),
    );
    expect(prependedHeading.textHeading).toBe(CZ_NS_SBIRKA_TEXT_HEADING);
    expect(prependedHeading.textHtml).toBe(recordedPage.textHtml);
    expect(prependedHeading.extraUnlabelledRows).toBe(1);

    // Single-cell unlabelled row is counted; empty spacer row is ignored.
    const withColspanAndSpacer = readCzNsSbirkaPage(
      wrapTable(
        `<tr><td colspan="2">Další poznámka.</td></tr><tr><td></td><td></td></tr>`,
      ),
    );
    expect(withColspanAndSpacer.extraUnlabelledRows).toBe(1);

    // Multiple extra unlabelled rows are counted individually and the last
    // heading row still wins.
    const withTwoExtra = readCzNsSbirkaPage(
      wrapTable(
        `<tr><td></td><td><p>Text B.</p></td></tr>` +
          `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div><p>Text C.</p></td></tr>`,
      ),
    );
    expect(withTwoExtra.textHtml).toContain("Text C.");
    expect(withTwoExtra.textHtml).not.toContain("Text A.");
    expect(withTwoExtra.extraUnlabelledRows).toBe(2);
  });

  test("a heading cell beside the text never hides it", () => {
    const text = (body: string) =>
      `<div class="detail-section__table-heading"><span>${CZ_NS_SBIRKA_TEXT_HEADING}</span></div><p>${body}</p>`;
    const read = (rows: string) =>
      readCzNsSbirkaPage(
        `<table class="content-table"><tbody>${rows}</tbody></table>`,
      );
    const textCell = `<td>${text("Text A.")}</td>`;
    for (const row of [
      `<th>x</th><td></td>${textCell}`,
      `<th></th><td></td>${textCell}`,
      `<th>x</th><th></th><td></td>${textCell}`,
      `<td></td><th>x</th>${textCell}`,
      `<td></td>${textCell}<th>x</th>`,
      `<td></td><td></td>${textCell}`,
      `<th>x</th><td></td><td></td>${textCell}`,
      `<th></th>${textCell}`,
      `<td></td><th>${text("Text A.")}</th>`,
    ]) {
      const page = read(`<tr>${row}</tr>`);
      expect({ row, textHtml: page.textHtml }).toEqual({
        row,
        textHtml: text("Text A."),
      });
      expect(page.textHeading).toBe(CZ_NS_SBIRKA_TEXT_HEADING);
      expect(page.extraUnlabelledRows).toBe(0);
    }

    // A text found in another place never replaces one in the second data cell.
    const other = `<td>${text("Text B.")}</td>`;
    for (const shifted of [
      `<tr><th></th>${other}</tr>`,
      `<tr><td></td><td></td>${other}</tr>`,
      `<tr><th>x</th><td></td><td></td>${other}</tr>`,
      `<tr><td></td><th>x</th><td></td>${other}</tr>`,
    ]) {
      for (const rows of [
        `<tr><td></td>${textCell}</tr>${shifted}`,
        `${shifted}<tr><td></td>${textCell}</tr>`,
      ]) {
        const page = read(rows);
        expect({ rows, textHtml: page.textHtml }).toEqual({
          rows,
          textHtml: text("Text A."),
        });
        expect(page.extraUnlabelledRows).toBe(1);
      }
    }
    expect(
      read(
        `<tr><td>Soud:</td><td>A</td></tr><tr><th>Soud:</th><td>B</td></tr><tr><th>Rok:</th><td>2020</td></tr><tr><td>Sešit:</td><th>3</th></tr><tr><td>Druh:</td><td></td></tr>`,
      ).fields,
    ).toEqual(
      new Map([
        ["Soud", ["A"]],
        ["Rok", ["2020"]],
        ["Sešit", ["3"]],
        ["Druh", []],
      ]),
    );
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
    // Blocks nested below multiple inline wrappers.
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

    // Mixed inline run before nested blocks stays one paragraph with marks.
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

  test("reportEdition keeps section edition when body chapter I has no prose before chapter II", () => {
    const noChapterOneProse = parseCzNsSbirkaText(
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
    if (Result.isError(noChapterOneProse)) {
      throw noChapterOneProse.error;
    }
    expect(noChapterOneProse.value.reportEdition).toMatchObject({
      extent: "section",
      number: "36",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 36",
      },
    });
    if (noChapterOneProse.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition without chapter I prose");
    }
    expect(
      noChapterOneProse.value.documentAst.blocks
        .slice(
          noChapterOneProse.value.reportEdition.sectionPart.firstBlock,
          noChapterOneProse.value.reportEdition.sectionPart.afterLastBlock,
        )
        .map((block) => block.plainText),
    ).toEqual(["1. Dokazování", "Obsah."]);
  });

  test("reportEdition keeps section edition when OBSAH includes numbered sub-items", () => {
    const numberedObsah = parseCzNsSbirkaText(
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
    if (Result.isError(numberedObsah)) {
      throw numberedObsah.error;
    }
    expect(numberedObsah.value.reportEdition).toMatchObject({
      extent: "section",
      number: "1",
      sectionPart: {
        sectionNumber: 1,
        collectionLabel: "Č. 1",
      },
    });
    if (numberedObsah.value.reportEdition?.extent !== "section") {
      throw new Error("Expected section edition with numbered OBSAH sub-items");
    }
    expect(
      numberedObsah.value.documentAst.blocks
        .slice(
          numberedObsah.value.reportEdition.sectionPart.firstBlock,
          numberedObsah.value.reportEdition.sectionPart.afterLastBlock,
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
      "Soud vyšel z těchto podkladů:\n1. zprávy soudů\n2. rozhodnutí krajů",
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

  test("links keep only the Supreme Court's own hosts and relative targets while preserving all printed text 1:1", () => {
    const html =
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
      `<p>Viz ` +
      `<a href="https://sbirka.nsoud.cz/sbirka/10/">sbírka</a>, ` +
      `<a href="https://nsoud.cz/uvod">nsoud</a>, ` +
      `<a href="https://www.nsoud.cz/rozhodnuti">hlavní web</a>, ` +
      `<a href="#bod-1">bod 1</a>, ` +
      `<a href="/sbirka/20/">relativní</a>, ` +
      `<a href="">prázdný</a>, ` +
      `<a href="https://example.com/statute">cizí odkaz</a>, ` +
      `<a href="https://sub.example.com/x">subdoména</a>, ` +
      `<a href="https://nsoud.cz.example.com/x">podvržený</a>, ` +
      `<a href="//example.com/proto">schéma</a>, ` +
      `<a href="https://nalus.usoud.cz/Search/GetText.aspx?sz=1">jiný soud</a>, ` +
      `<a href="mailto:podatelna@nsoud.cz">podatelna@nsoud.cz</a> a ` +
      `<a href="https://example.com/tisk">https://example.com/tisk</a>.` +
      `</p>` +
      `<p><a href="https://sbirka.nsoud.cz/sbirka/10/">první</a><a href="https://sbirka.nsoud.cz/sbirka/20/">druhý</a></p>`;

    const parsed = parseCzNsSbirkaText(html, IDENTITY);
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    const firstPara = parsed.value.documentAst.blocks[1];
    const secondPara = parsed.value.documentAst.blocks[2];
    expect(firstPara?.plainText).toBe(
      "Viz sbírka, nsoud, hlavní web, bod 1, relativní, prázdný, cizí odkaz, subdoména, podvržený, schéma, jiný soud, podatelna@nsoud.cz a https://example.com/tisk.",
    );
    const collectLinks = (inlines: readonly Inline[]): string[] =>
      inlines.flatMap((inline) => {
        const own = inline.type === "link" ? [inline.href] : [];
        const nested = hasInlineChildren(inline)
          ? collectLinks(inline.children)
          : [];
        return [...own, ...nested];
      });
    expect(
      firstPara?.type === "paragraph" ? collectLinks(firstPara.inlines) : [],
    ).toEqual([
      "https://sbirka.nsoud.cz/sbirka/10/",
      "https://nsoud.cz/uvod",
      "https://www.nsoud.cz/rozhodnuti",
      "#bod-1",
      "/sbirka/20/",
    ]);
    // Adjacent own links with different targets stay distinct link nodes.
    expect(
      secondPara?.type === "paragraph" ? secondPara.inlines : undefined,
    ).toEqual([
      {
        type: "link",
        href: "https://sbirka.nsoud.cz/sbirka/10/",
        children: [{ type: "text", text: "první" }],
      },
      {
        type: "link",
        href: "https://sbirka.nsoud.cz/sbirka/20/",
        children: [{ type: "text", text: "druhý" }],
      },
    ]);

    // Export links in page metadata also enforce the own-host rule.
    const page = readCzNsSbirkaPage(
      `<h1>Rozsudek</h1><table class="content-table"></table>` +
        `<a href="https://example.com/export/sbirky?collectionIds=1">PDF</a>` +
        `<a href="https://sbirka.nsoud.cz/export/epub-sbirky?epubCollectionIds=1">ePUB</a>`,
    );
    expect(page.exports).toEqual({
      pdf: undefined,
      epub: "https://sbirka.nsoud.cz/export/epub-sbirky?epubCollectionIds=1",
    });

    // No recorded page leaves any foreign link target in parsed AST or exports.
    for (const postId of CZ_NS_SBIRKA_RECORDINGS) {
      const recorded = readCzNsSbirkaPage(czNsSbirkaRecordedPage(postId));
      for (const href of [recorded.exports.pdf, recorded.exports.epub]) {
        if (href !== undefined) {
          const host = new URL(href, "https://sbirka.nsoud.cz").hostname;
          expect(host === "nsoud.cz" || host.endsWith(".nsoud.cz")).toBe(true);
        }
      }
      const doc = parseCzNsSbirkaText(recorded.textHtml ?? "", {
        ...IDENTITY,
        postId,
      });
      if (Result.isError(doc)) {
        throw doc.error;
      }
      for (const block of doc.value.documentAst.blocks) {
        let hrefs: string[] = [];
        if (block.type === "table") {
          hrefs = block.rows.flatMap((row) =>
            row.flatMap((cell) => collectLinks(cell.inlines)),
          );
        } else if (hasBlockInlines(block)) {
          hrefs = collectLinks(block.inlines);
        }
        for (const href of hrefs) {
          if (!href.startsWith("#") && !href.startsWith("/")) {
            const host = new URL(href).hostname;
            expect(host === "nsoud.cz" || host.endsWith(".nsoud.cz")).toBe(
              true,
            );
          }
        }
      }
    }
  });

  test("parser edge rules: hr, cell headings, block descendants, fractions, script/style, marks in cells, table body start, contents boundaries", () => {
    // 1. <hr> splits inline runs even when styled inline.
    const hrParsed = parseCzNsSbirkaText(
      `První<hr style="display: inline">Druhý`,
      IDENTITY,
    );
    if (Result.isError(hrParsed)) {
      throw hrParsed.error;
    }
    expect(
      hrParsed.value.documentAst.blocks.map((block) => block.plainText),
    ).toEqual(["První", "Druhý"]);

    // 2. Reasons heading inside a table cell stays cell text, not a section heading;
    //    centred bold <p> with <br> in a cell splits cell lines cleanly.
    const cellHeading = parseCzNsSbirkaText(
      `<table><tr><td>Z odůvodnění:</td><td><p style="text-align: center"><strong>Řádek 1<br>Řádek 2</strong></p></td></tr></table>`,
      IDENTITY,
    );
    if (Result.isError(cellHeading)) {
      throw cellHeading.error;
    }
    expect(cellHeading.value.sections).toBeUndefined();
    const cellTable = cellHeading.value.documentAst.blocks[0];
    if (cellTable?.type !== "table") {
      throw new Error("Expected TableBlock");
    }
    expect(cellTable.rows[0]?.[0]?.plainText).toBe("Z odůvodnění:");
    expect(cellTable.rows[0]?.[1]?.inlines).toEqual([
      { type: "bold", children: [{ type: "text", text: "Řádek 1" }] },
      { type: "line-break" },
      { type: "bold", children: [{ type: "text", text: "Řádek 2" }] },
    ]);

    // 3. Block-level descendant inside centred bold or italic <p> prevents heading/apparatus promotion.
    const blockDescendant = parseCzNsSbirkaText(
      `<p style="text-align: center"><strong><span style="display: block">První</span>Druhý</strong></p>` +
        `<p><em><span style="display: block">Třetí</span>Čtvrtý</em></p>`,
      IDENTITY,
    );
    if (Result.isError(blockDescendant)) {
      throw blockDescendant.error;
    }
    expect(
      blockDescendant.value.documentAst.blocks.map((block) => [
        block.type,
        "role" in block ? (block.role ?? null) : null,
        block.plainText,
      ]),
    ).toEqual([
      ["paragraph", null, "První"],
      ["paragraph", null, "Druhý"],
      ["paragraph", null, "Třetí"],
      ["paragraph", null, "Čtvrtý"],
    ]);

    // 4. Mixed-fraction markup keeps a space between the whole number and the fraction.
    const fraction = parseCzNsSbirkaText(
      `<p>Doba činí 1<span class="fraction">1/2</span> roku.</p>`,
      IDENTITY,
    );
    if (Result.isError(fraction)) {
      throw fraction.error;
    }
    expect(fraction.value.documentAst.blocks[0]?.plainText).toBe(
      "Doba činí 1 1/2 roku.",
    );

    // 5. <script> and <style> contents are excluded completely.
    const scriptStyle = parseCzNsSbirkaText(
      `<p>Text<script>alert(1)</script><style>.x{color:red}</style> dále.</p>`,
      IDENTITY,
    );
    if (Result.isError(scriptStyle)) {
      throw scriptStyle.error;
    }
    expect(scriptStyle.value.documentAst.blocks[0]?.plainText).toBe(
      "Text dále.",
    );

    // 6. Inline formatting wrapping a <table> propagates into cell inlines.
    const markedTable = parseCzNsSbirkaText(
      `<em><table><tr><td>Kurzívou v buňce</td></tr></table></em>`,
      IDENTITY,
    );
    if (Result.isError(markedTable)) {
      throw markedTable.error;
    }
    const italicTable = markedTable.value.documentAst.blocks[0];
    if (italicTable?.type !== "table") {
      throw new Error("Expected TableBlock");
    }
    expect(italicTable.rows[0]?.[0]?.inlines).toEqual([
      {
        type: "italic",
        children: [{ type: "text", text: "Kurzívou v buňce" }],
      },
    ]);

    // 7. A top-level table starts the court's body so a following italic paragraph is not apparatus.
    const tableStartsBody = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<table><tr><td>Údaj</td></tr></table>` +
        `<p><em>Kurzívou po tabulce.</em></p>`,
      IDENTITY,
    );
    if (Result.isError(tableStartsBody)) {
      throw tableStartsBody.error;
    }
    const afterTable = tableStartsBody.value.documentAst.blocks[2];
    expect(afterTable?.type === "paragraph" ? afterTable.role : "wrong").toBe(
      undefined,
    );

    // 8. A table cell starting with OBSAH I. stays a TableBlock on an unclassified post
    //    and matches main's edition reading when main classifies the table cell as contents.
    const unclassifiedTableObsah = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<table><tr><td>OBSAH I. Úvod</td></tr></table>` +
        `<p>1. První bod.</p><p>2. Druhý bod.</p>`,
      IDENTITY,
    );
    if (Result.isError(unclassifiedTableObsah)) {
      throw unclassifiedTableObsah.error;
    }
    expect(unclassifiedTableObsah.value.reportEdition).toBeUndefined();
    expect(unclassifiedTableObsah.value.documentAst.blocks[1]?.type).toBe(
      "table",
    );

    const mainSectionTableObsah = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<table><tr><td>OBSAH I. Úvod II. Rozhodnutí III. Závěr</td></tr></table>` +
        `<p>I. ÚVOD</p><p>Úvod.</p><p>II. ROZHODNUTÍ</p><p>1. Podkapitola</p><p>Obsah.</p><p>III. ZÁVĚR</p><p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(mainSectionTableObsah)) {
      throw mainSectionTableObsah.error;
    }
    expect(mainSectionTableObsah.value.reportEdition?.extent).toBe("section");

    // 9. Nested block elements bump source groups so OBSAH and a child <p> do not merge into one contents group.
    const nestedBlockObsah = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<div>OBSAH<p>I. Úvod</p>II. Rozhodnutí<br>III. Závěr</div>` +
        `<p>I. ÚVOD</p><p>Úvod.</p><p>II. ROZHODNUTÍ</p><p>1. Podkapitola</p><p>Obsah.</p><p>III. ZÁVĚR</p><p>Závěr.</p>`,
      IDENTITY,
    );
    if (Result.isError(nestedBlockObsah)) {
      throw nestedBlockObsah.error;
    }
    expect(nestedBlockObsah.value.reportEdition).toBeUndefined();
  });

  test("numbered OBSAH lines stay out of court paragraph numbering on single unclassified posts", () => {
    const parsed = parseCzNsSbirkaText(
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozhodnutí<br>1. První položka o dokazování<br>2. Druhá položka o řízení<br>3. Třetí položka o nákladech<br>4. Čtvrtá položka o příslušnosti<br>5. Pátá položka o opravném prostředku<br>6. Šestá položka o výkonu rozhodnutí<br>III. Závěr</p>` +
        `<p>Úvodní odstavec bez kapitol.</p>`,
      IDENTITY,
    );
    if (Result.isError(parsed)) {
      throw parsed.error;
    }
    expect(parsed.value.reportEdition).toBeUndefined();
    const obsahItems = parsed.value.documentAst.blocks.slice(5, 11);
    expect(
      obsahItems.map((block) => [
        block.type,
        block.type === "paragraph" ? (block.role ?? null) : null,
        block.type === "paragraph" ? (block.number ?? null) : null,
        block.plainText,
      ]),
    ).toEqual([
      ["paragraph", null, null, "1. První položka o dokazování"],
      ["paragraph", null, null, "2. Druhá položka o řízení"],
      ["paragraph", null, null, "3. Třetí položka o nákladech"],
      ["paragraph", null, null, "4. Čtvrtá položka o příslušnosti"],
      ["paragraph", null, null, "5. Pátá položka o opravném prostředku"],
      ["paragraph", null, null, "6. Šestá položka o výkonu rozhodnutí"],
    ]);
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

  test("edition posts keep main's reading for unclosed <em>, nested <ul>, and <caption> in both orders and alone-then-together", () => {
    const source = {
      id: "018f39de-0001-7000-8000-000000000099",
      adapterKey: "cz-ns-sbirka" as const,
      name: "Sbírka soudních rozhodnutí a stanovisek",
      allowsDerivedAi: true,
    };
    const editionHtml = (sectionBody: string) =>
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
      `<p>Č. 5</p>` +
      `<p>OBSAH<br>I. Úvod<br>II. Rozbor<br>1. Vznik<br>2. Zánik<br>III. Závěr</p>` +
      `<p>I. Úvod</p><p>Soud uvádí.</p>` +
      `<p>II. Rozbor</p>${sectionBody}` +
      `<p>III. Závěr</p><p>Konec.</p>`;

    const loadPost = (
      postId: string,
      html: string,
      legacyRead: boolean,
    ): LoadedCollectionPublication => {
      const parsed = parseCzNsSbirkaText(
        html,
        { ...IDENTITY, postId },
        legacyRead ? { legacyRead: true } : undefined,
      );
      if (Result.isError(parsed)) {
        throw parsed.error;
      }
      const edition = parsed.value.reportEdition;
      let documentPart: LoadedCollectionPublication["publication"]["documentPart"];
      if (edition?.extent === "section") {
        documentPart = {
          extent: "section",
          ...edition.sectionPart,
          keywords: [],
        };
      } else if (edition?.extent === "complete") {
        documentPart = { extent: "complete", keywords: [] };
      } else {
        documentPart = { extent: "unclassified", keywords: [] };
      }
      return {
        publication: {
          source,
          sourceDocumentId: postId,
          sourceUrl: `https://sbirka.nsoud.cz/sbirka/${postId}/`,
          retrievedAt: legacyRead
            ? "2026-11-20T12:00:00.000Z"
            : "2027-01-01T12:00:00.000Z",
          documentPart,
        },
        payload: {
          text: parsed.value.fulltext,
          sections: parsed.value.sections ?? [],
          ast: parsed.value.documentAst,
        },
      };
    };

    const composePair = (pair: readonly LoadedCollectionPublication[]) => {
      const composed = composeCollectionDocument({
        decisionId: "decision-9e",
        identity: {
          caseNumber: IDENTITY.caseNumber,
          court: IDENTITY.court,
          ecli: null,
          decisionDate: null,
          decisionType: null,
        },
        publications: pair,
      });
      if (Result.isError(composed)) {
        throw composed.error;
      }
      return composed.value;
    };

    const post1Html = editionHtml(`<p>1. Vznik</p><p>Text prvý.</p>`);
    const forms: readonly [string, string][] = [
      [
        "unclosed-em",
        `<p>2. Zánik</p><p><em>Právní věta zní takto.</p>\n<p>Platí toto.</p>\n<p>1. Kdo způsobí škodu, odpovídá.</p>\n<p>Lhůta je tříletá.</em></p>`,
      ],
      [
        "nested-ul",
        `<p>2. Zánik</p><ul>\n<li>Body:\n<ul>\n<li>1. Kdo způsobí škodu, odpovídá.</li>\n<li>2. Lhůta je tříletá.</li>\n</ul>\n</li>\n</ul>`,
      ],
      [
        "caption",
        `<p>2. Zánik</p><table><caption>1. Kdo způsobí škodu, odpovídá.</caption><tbody><tr><td>Údaj</td></tr></tbody></table>`,
      ],
    ];

    const extents = forms.map(([label, section2]) => {
      const alone2 = loadPost("901", editionHtml(section2), false);
      return { label, extent: alone2.publication.documentPart.extent };
    });
    expect(extents).toEqual([
      { label: "unclosed-em", extent: "section" },
      { label: "nested-ul", extent: "section" },
      { label: "caption", extent: "section" },
    ]);

    for (const [label, section2] of forms) {
      const post2Html = editionHtml(section2);
      const old1 = loadPost("900", post1Html, true);
      const old2 = loadPost("901", post2Html, true);
      // Read post 2 alone first, then later compose with post 1 (and vice versa).
      const alone2 = loadPost("901", post2Html, false);
      const alone1 = loadPost("900", post1Html, false);
      expect({ label, extent: alone2.publication.documentPart.extent }).toEqual(
        { label, extent: "section" },
      );
      expect(alone2.payload).toEqual(old2.payload);
      expect(alone1.payload).toEqual(old1.payload);

      const expected = composePair([old1, old2]);
      const expectedRev = composePair([old2, old1]);
      expect(expected.payload).toEqual(expectedRev.payload);

      for (const mixture of [
        [old1, alone2],
        [alone2, old1],
        [alone1, old2],
        [old2, alone1],
        [alone1, alone2],
        [alone2, alone1],
      ] as const) {
        const composed = composePair(mixture);
        expect(composed.plan.publications).toHaveLength(2);
        expect(composed.payload).toEqual(expected.payload);
      }

      // Fresh read of both together equals reading first alone and adding second later.
      const together = composePair([
        loadPost("900", post1Html, false),
        loadPost("901", post2Html, false),
      ]);
      expect(together.payload).toEqual(composePair([alone1, alone2]).payload);
    }

    // Complete edition keeps main's reading (including with nested forms) and wins over section/unclassified.
    const completeHtml =
      `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
      `<p>Č. 5</p>` +
      `<p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
      `<p>I. Úvod</p><p>1. Vznik</p><p>2. Zánik</p>` +
      `<p>II. Rozbor</p>` +
      `<p>1. Vznik</p><p>Text prvý.</p>` +
      `<p>2. Zánik</p><p><em>Právní věta.</p>\n<p>Platí toto.</p>\n<p>1. Kdo způsobí škodu, odpovídá.</p>\n<p>Lhůta je tříletá.</em></p>` +
      `<p>III. Závěr</p><p>Konec.</p>`;
    const oldComplete = loadPost("910", completeHtml, true);
    const newComplete = loadPost("910", completeHtml, false);
    expect(newComplete.publication.documentPart.extent).toBe("complete");
    expect(newComplete.payload).toEqual(oldComplete.payload);
    const oldSection = loadPost("900", post1Html, true);
    const newSection = loadPost("900", post1Html, false);
    expect(composePair([newComplete, newSection]).payload).toEqual(
      composePair([oldComplete, oldSection]).payload,
    );
    expect(composePair([newSection, newComplete]).payload).toEqual(
      composePair([oldSection, oldComplete]).payload,
    );

    // Unclassified post with a table cell starting "2. ..." stays unclassified (never promoted into section).
    const unclassifiedTableSectionHtml = editionHtml(
      `<p>1. Vznik</p><table><tbody><tr><td>2. Tabulkový řádek</td><td>Hodnota</td></tr></tbody></table>`,
    );
    const oldUnclassified = loadPost("920", unclassifiedTableSectionHtml, true);
    const newUnclassified = loadPost(
      "920",
      unclassifiedTableSectionHtml,
      false,
    );
    expect(oldUnclassified.publication.documentPart.extent).toBe(
      "unclassified",
    );
    expect(newUnclassified.publication.documentPart.extent).toBe(
      "unclassified",
    );
    expect(composePair([newSection, newUnclassified]).payload).toEqual(
      composePair([oldSection, oldUnclassified]).payload,
    );
    expect(composePair([newUnclassified, newSection]).payload).toEqual(
      composePair([oldUnclassified, oldSection]).payload,
    );
  });

  test("keeping main's reading logs source, postId and reason with no text", () => {
    const events: {
      message: string;
      attributes: Record<string, unknown> | undefined;
    }[] = [];
    const previous = getParserLogger();
    setParserLogger({
      info: (message, attributes) => {
        events.push({ message, attributes });
      },
      warn: () => undefined,
      error: () => undefined,
    });
    try {
      const sectionHtml =
        `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
        `<p>I. Úvod</p><p>Tajný text.</p>` +
        `<p>II. Rozbor</p><p>1. Vznik</p><p>Obsah.</p>` +
        `<p>III. Závěr</p><p>Konec.</p>`;
      const completeHtml =
        `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Č. 5</p>` +
        `<p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
        `<p>I. Úvod</p><p>1. Vznik</p><p>2. Zánik</p>` +
        `<p>II. Rozbor</p><p>1. Vznik</p><p>Obsah 1.</p><p>2. Zánik</p><p>Obsah 2.</p>` +
        `<p>III. Závěr</p><p>Konec.</p>`;
      const singleHtml =
        `<div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>` +
        `<p>Běžné rozhodnutí bez obsahu.</p>`;

      expect(
        Result.isOk(
          parseCzNsSbirkaText(sectionHtml, { ...IDENTITY, postId: "13945" }),
        ),
      ).toBe(true);
      expect(
        Result.isOk(
          parseCzNsSbirkaText(completeHtml, { ...IDENTITY, postId: "14000" }),
        ),
      ).toBe(true);
      expect(
        Result.isOk(
          parseCzNsSbirkaText(singleHtml, { ...IDENTITY, postId: "14001" }),
        ),
      ).toBe(true);
      expect(
        Result.isOk(
          parseCzNsSbirkaText(
            sectionHtml,
            { ...IDENTITY, postId: "13946" },
            { legacyRead: true },
          ),
        ),
      ).toBe(true);

      expect(events).toEqual([
        {
          message: CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
          attributes: {
            source: "cz-ns-sbirka",
            postId: "13945",
            reason: "section-edition",
          },
        },
        {
          message: CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
          attributes: {
            source: "cz-ns-sbirka",
            postId: "14000",
            reason: "complete-edition",
          },
        },
      ]);
    } finally {
      if (previous !== undefined) {
        setParserLogger(previous);
      }
    }
  });
});
