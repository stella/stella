import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { parseCzNsSbirkaText as uncheckedParseCzNsSbirkaText } from "@stll/case-law-parsers/cz-ns-sbirka";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

const parseCzNsSbirkaText = guardParser(uncheckedParseCzNsSbirkaText);

const IDENTITY = {
  postId: "property",
  sourceUrl: "https://sbirka.nsoud.cz/sbirka/property/",
  caseNumber: "1 Cdo 1/2020",
  ecli: undefined,
  court: "Nejvyšší soud",
  decisionDate: undefined,
  decisionType: undefined,
  keywords: [],
  statutes: [],
} as const;

const INDEPENDENT_BLOCK_TAGS = new Set([
  "caption",
  "div",
  "p",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
]);

/**
 * Independent reading of visible words and their order directly from the
 * parsed HTML DOM: block borders and `<br>` always separate words, inline
 * elements (`span`, `em`, `strong`) never split adjacent characters.
 */
const independentWords = (html: string): string[] => {
  const $ = load(`<body>${html}</body>`);
  const parts: string[] = [];
  const walk = (node: AnyNode): void => {
    if (isText(node)) {
      parts.push(node.data);
      return;
    }
    if (!isTag(node)) {
      return;
    }
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style") {
      return;
    }
    if (tag === "br") {
      parts.push(" ");
      return;
    }
    const block = INDEPENDENT_BLOCK_TAGS.has(tag);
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
  for (const node of $("body").contents().toArray()) {
    walk(node);
  }
  const joined = parts.join("").replace(/\s+/gu, " ").trim();
  return joined === "" ? [] : joined.split(" ");
};

const ownTableCellsHaveText = (
  $: cheerio.CheerioAPI,
  table: cheerio.Cheerio<AnyNode>,
): boolean => {
  const rows = table
    .children("tr")
    .add(table.children("thead, tbody, tfoot").children("tr"));
  for (const row of rows.toArray()) {
    for (const cell of $(row).children("td, th").toArray()) {
      if ($(cell).text().trim() !== "") {
        return true;
      }
    }
  }
  return false;
};

/**
 * Independent browser-level top-level block count: every non-empty inline run
 * bounded by block borders or `<br>` is one block, and every non-empty
 * top-level `<table>` (plus any non-empty blocks in its `<caption>`) is one
 * block whose nested tables stay inside their cells.
 */
const independentBrowserBlockCount = (html: string): number => {
  const $ = load(`<body>${html}</body>`);
  let blocks = 0;
  let hasInlineText = false;
  const closeInlineRun = (): void => {
    if (hasInlineText) {
      blocks += 1;
      hasInlineText = false;
    }
  };
  const walk = (node: AnyNode): void => {
    if (isText(node)) {
      if (node.data.trim() !== "") {
        hasInlineText = true;
      }
      return;
    }
    if (!isTag(node)) {
      return;
    }
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style") {
      return;
    }
    if (tag === "br") {
      closeInlineRun();
      return;
    }
    if (tag === "table") {
      closeInlineRun();
      const element = $(node);
      for (const caption of element.children("caption").toArray()) {
        for (const child of caption.children) {
          walk(child);
        }
        closeInlineRun();
      }
      if (ownTableCellsHaveText($, element)) {
        blocks += 1;
      }
      return;
    }
    if (INDEPENDENT_BLOCK_TAGS.has(tag)) {
      closeInlineRun();
      for (const child of node.children) {
        walk(child);
      }
      closeInlineRun();
      return;
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  for (const node of $("body").contents().toArray()) {
    walk(node);
  }
  closeInlineRun();
  return blocks;
};

const wordToken = fc.constantFrom(
  "soud",
  "dovolání",
  "věta",
  "odstavec",
  "článek",
  "zákon",
  "řízení",
  "nález",
  "právo",
  "smlouva",
);

const separator = fc.constantFrom("", " ", "  ", "\n");

const nestedHtml: fc.Arbitrary<string> = fc.letrec<{ node: string }>((tie) => ({
  node: fc.oneof(
    { maxDepth: 4, depthSize: "small" },
    fc
      .tuple(separator, wordToken, separator)
      .map(([a, w, b]) => `${a}${w}${b}`),
    fc.constantFrom("<br>", " ", "\n"),
    fc
      .tuple(
        fc.constantFrom("p", "div", "span", "em", "strong"),
        fc.array(tie("node"), { maxLength: 3 }),
      )
      .map(([tag, children]) => `<${tag}>${children.join("")}</${tag}>`),
    fc
      .tuple(
        fc.option(fc.array(tie("node"), { maxLength: 2 }), { nil: undefined }),
        fc.array(
          fc.array(
            fc.tuple(
              fc.constantFrom("td", "th"),
              fc.array(tie("node"), { maxLength: 2 }),
            ),
            { minLength: 1, maxLength: 2 },
          ),
          { minLength: 1, maxLength: 2 },
        ),
      )
      .map(([caption, rows]) => {
        const cap =
          caption === undefined ? "" : `<caption>${caption.join("")}</caption>`;
        const body = rows
          .map(
            (cells) =>
              `<tr>${cells
                .map(
                  ([cellTag, content]) =>
                    `<${cellTag}>${content.join("")}</${cellTag}>`,
                )
                .join("")}</tr>`,
          )
          .join("");
        return `<table>${cap}${body}</table>`;
      }),
  ),
})).node;

test(
  "random nesting of p, div, br, span, em, strong, table keeps words, order, and browser block count",
  async () => {
    await assertProperty(
      "cz-ns-sbirka random nesting preserves words, order, and browser block count",
      fc.property(
        fc.array(nestedHtml, { minLength: 1, maxLength: 5 }),
        (nodes) => {
          const html = nodes.join("");
          const expectedWords = independentWords(html);
          const expectedBlockCount = independentBrowserBlockCount(html);
          const parsed = parseCzNsSbirkaText(html, IDENTITY);
          if (expectedWords.length === 0) {
            expect(Result.isError(parsed)).toBe(true);
            expect(expectedBlockCount).toBe(0);
            return;
          }
          expect(Result.isOk(parsed)).toBe(true);
          if (Result.isError(parsed)) {
            throw parsed.error;
          }
          const actualText = parsed.value.documentAst.blocks
            .map((block) => block.plainText)
            .join("\n")
            .replace(/\s+/gu, " ")
            .trim();
          const actualWords = actualText === "" ? [] : actualText.split(" ");
          expect(actualWords).toEqual(expectedWords);
          expect(parsed.value.documentAst.blocks).toHaveLength(
            expectedBlockCount,
          );
        },
      ),
      { numRuns: 200 },
    );
  },
  propertyTestTimeout(30_000),
);
