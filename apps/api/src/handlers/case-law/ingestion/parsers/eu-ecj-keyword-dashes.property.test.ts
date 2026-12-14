import { expect, test } from "bun:test";
import fc from "fast-check";

import { parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml } from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { assertProperty } from "@stll/property-testing";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const keywordsOf = (chain: string): string[] =>
  parseEcjDecisionHtml({
    caseNumber: "T-691/14",
    ecli: undefined,
    court: "General Court",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    celex: "62014TJ0691",
    html: `<body><p class='coj-sum-title-1'>HOTĂRÂRE</p><p class='coj-index'>${chain}</p><p class='coj-normal'>Body.</p></body>`,
  }).keywords;

/** Hyphen, non-breaking hyphen, figure dash, en dash, em dash, horizontal bar. */
const KEYWORD_DASHES = ["‐", "‑", "‒", "–", "—", "―"] as const;

/** Keywords as the Court prints them: no dash of their own. */
const keyword = fc.oneof(
  fc.constantFrom(
    "Concurență",
    "Înțelegeri",
    "Abuz de poziție dominantă",
    "Decizie prin care se constată o încălcare a articolelor 101 și 102 TFUE",
    "Article 7(1)(e)(ii) of Regulation No 40/94",
    "Principle of impartiality",
  ),
  fc
    .stringMatching(
      /^[A-Za-zĂÂÎȘȚăâîșț(][A-Za-zĂÂÎȘȚăâîșț0-9 ,.()/]{0,30}[A-Za-zăâîșț.]$/u,
    )
    .map((text) => text.replaceAll(/\s+/gu, " ")),
);

test("every typographic dash between keywords splits the chain, in either spacing, and a hyphen-minus never does", () => {
  // T-691/14 in Romanian sets a no-break space, a non-breaking hyphen and a
  // space between its keywords; the English chain uses an em dash.
  expect(
    keywordsOf(
      "„Concurență ‑ Înțelegeri ‑ Abuz de poziție dominantă ‑ Amenzi”",
    ),
  ).toEqual([
    "Concurență",
    "Înțelegeri",
    "Abuz de poziție dominantă",
    "Amenzi",
  ]);
  assertProperty(
    "every typographic dash between keywords splits the chain, in either spacing, and a hyphen-minus never does",
    fc.property(
      fc.array(keyword, { minLength: 2, maxLength: 6 }),
      fc.constantFrom(...KEYWORD_DASHES),
      fc.constantFrom(" ", " "),
      fc.constantFrom(["„", "”"], ["(", ")"], ["«", "»"]),
      (keywords, dash, before, [open = "", close = ""]) => {
        const expected = keywords.map((text) => text.trim());
        expect(
          keywordsOf(`${open}${keywords.join(`${before}${dash} `)}${close}`),
        ).toEqual(expected);
        expect(
          keywordsOf(`${open}${keywords.join(`${before}- `)}${close}`),
        ).toEqual([expected.join(" - ")]);
      },
    ),
  );
});
