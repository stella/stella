import { describe, expect, test } from "bun:test";

import { UI_LANGUAGES } from "@stll/locales";
import type { UiLanguageCode } from "@stll/locales";

import {
  PREVIEW_QUOTE_CHARS,
  previewQuotation,
  quotationMarksFor,
  quoteIn,
} from "@/components/legal-reader/citation-copy.logic";
import {
  punctuateCitation,
  selectionCopyText,
} from "@/components/selection-toolbar-copy.logic";

const CITATION =
  "nález Ústavního soudu ze dne 15. 4. 2026, sp. zn. III.ÚS 2429/24, bod 22";
const QUOTE = "Rozhodování samosoudcem lze akceptovat pouze tam";

const EXPECTED_QUOTATION_BY_LANGUAGE = {
  ar: "«text»",
  cs: "„text“",
  de: "„text“",
  en: "“text”",
  es: "«text»",
  et: "„text“",
  fr: "«\u202Ftext\u202F»",
  hu: "„text”",
  it: "«text»",
  lt: "„text“",
  lv: "„text“",
  pl: "„text”",
  pt: "“text”",
  sk: "„text“",
} as const satisfies Record<UiLanguageCode, string>;

describe("quotation marks follow the source's language", () => {
  test("a Czech decision is quoted „…“ whatever the interface language", () => {
    const marks = quotationMarksFor({ country: "CZE", language: "cs" });
    expect(
      selectionCopyText({
        citation: punctuateCitation(CITATION),
        marks,
        mode: "quoteWithCitation",
        quote: QUOTE,
      }).plain,
    ).toBe(`„${QUOTE}“ ${CITATION}.`);
    expect(
      selectionCopyText({
        citation: punctuateCitation(CITATION),
        marks,
        mode: "citationWithQuote",
        quote: QUOTE,
      }).plain,
    ).toBe(`${CITATION} („${QUOTE}“).`);
  });

  test("the document's language wins over its court's country", () => {
    expect(quotationMarksFor({ country: "CZE", language: "en" })).toEqual({
      close: "”",
      open: "“",
    });
    expect(quotationMarksFor({ country: "EU", language: "fr" })).toEqual({
      close: " »",
      open: "« ",
    });
  });

  test("without a language, the court's country decides", () => {
    expect(quotationMarksFor({ country: "svk", language: null })).toEqual({
      close: "“",
      open: "„",
    });
    expect(quotationMarksFor({ country: "POL", language: null })).toEqual({
      close: "”",
      open: "„",
    });
    expect(quotationMarksFor({ country: "USA", language: null })).toEqual({
      close: "”",
      open: "“",
    });
  });

  test("forms without a quotation carry no marks", () => {
    const marks = quotationMarksFor({ country: "CZE", language: "cs" });
    expect(
      selectionCopyText({
        citation: punctuateCitation(CITATION),
        marks,
        mode: "blockQuoteWithCitation",
        quote: QUOTE,
      }).plain,
    ).toBe(`${QUOTE}\n\n${CITATION}.`);
    expect(
      selectionCopyText({
        citation: punctuateCitation(CITATION),
        marks,
        mode: "textOnly",
        quote: QUOTE,
      }).plain,
    ).toBe(QUOTE);
  });
});

describe("every UI language has its own quotation marks", () => {
  test.each(UI_LANGUAGES)(
    "$code text is quoted in its marks, by base code or UI locale",
    ({ code, uiLocale }) => {
      for (const language of [code, uiLocale, uiLocale.toUpperCase()]) {
        const marks = quotationMarksFor({ country: null, language });
        expect(`${marks.open}text${marks.close}`).toBe(
          EXPECTED_QUOTATION_BY_LANGUAGE[code],
        );
      }
    },
  );
});

describe("a copy preview trims a long quotation after a whole word", () => {
  const word = "Rozhodování";
  const long = Array.from({ length: 40 }, () => word).join(" ");

  test("a quotation within the budget is shown whole", () => {
    expect(previewQuotation(QUOTE)).toBe(QUOTE);
  });

  test("a long quotation ends on a whole word and an ellipsis", () => {
    const preview = previewQuotation(long);
    expect(preview.endsWith(`${word}…`)).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(PREVIEW_QUOTE_CHARS + 1);
    expect(long.startsWith(preview.slice(0, -1))).toBe(true);
  });

  test("a break right at the budget keeps the full budget", () => {
    const exact = `${"a".repeat(PREVIEW_QUOTE_CHARS)} tail`;
    expect(previewQuotation(exact)).toBe(`${"a".repeat(PREVIEW_QUOTE_CHARS)}…`);
  });

  test("one unbroken token is cut at the budget", () => {
    const token = `ab ${"x".repeat(PREVIEW_QUOTE_CHARS * 2)}`;
    expect(previewQuotation(token)).toBe(
      `${token.slice(0, PREVIEW_QUOTE_CHARS)}…`,
    );
  });

  test("whitespace before the cut stays out of the preview", () => {
    const body = "b".repeat(PREVIEW_QUOTE_CHARS - 20);
    const spaced = `${word}\n\n${body}  ${word.repeat(3)}`;
    expect(previewQuotation(spaced)).toBe(`${word}\n\n${body}…`);
  });
});

describe("a passage selected with its own quotation marks is quoted once", () => {
  const PASSAGE = "Zadavatel u posuzované nabídky posoudil cenu";
  // Every way a source in any language opens and closes a quotation; a
  // typographic double mark alone on one edge is the passage's own too, a
  // single mark alone may be an apostrophe and a straight one an inch sign.
  const SOURCE_QUOTATIONS = [
    { open: "„", close: "“", lone: true },
    { open: "„", close: "”", lone: true },
    { open: "“", close: "”", lone: true },
    { open: "«", close: "»", lone: true },
    { open: "« ", close: " »", lone: true },
    { open: "»", close: "«", lone: true },
    { open: '"', close: '"', lone: false },
    { open: "‚", close: "‘", lone: false },
    { open: "‚", close: "’", lone: false },
    { open: "‘", close: "’", lone: false },
    { open: "‹", close: "›", lone: false },
    { open: "'", close: "'", lone: false },
  ] as const;

  test.each(UI_LANGUAGES)(
    "$code marks replace the source's own outer pair, edge mark or none",
    ({ code }) => {
      const marks = quotationMarksFor({ country: null, language: code });
      const once = `${marks.open}${PASSAGE}${marks.close}`;
      expect(quoteIn(marks, PASSAGE)).toBe(once);
      for (const { open, close, lone } of SOURCE_QUOTATIONS) {
        const selected = `${open}${PASSAGE}${close}`;
        expect(selected).not.toBe(PASSAGE);
        expect(quoteIn(marks, selected)).toBe(once);
        if (lone) {
          expect(quoteIn(marks, `${open}${PASSAGE}`)).toBe(once);
          expect(quoteIn(marks, `${PASSAGE}${close}`)).toBe(once);
        }
      }
    },
  );

  test("marks the passage still opens or closes inside it stay", () => {
    const marks = quotationMarksFor({ country: null, language: "cs" });
    for (const passage of [
      "„nabídková cena“ a „mimořádně nízká nabídka“",
      "„nabídková cena“ podle § 113",
      "podle § 113 „nabídková cena“",
      "the parties’",
      "'tis the season",
      // A mark with no words inside it, and an inch sign, quote nothing.
      "„",
      "“",
      'a 12" display',
      'a display of 12"',
      "a display of 5.5”",
    ]) {
      expect(quoteIn(marks, passage)).toBe(`„${passage}“`);
    }
  });

  test("a mixed outer pair goes together, and an apostrophe inside stays", () => {
    const marks = quotationMarksFor({ country: null, language: "cs" });
    for (const passage of [
      '„nabídková cena"',
      '"nabídková cena“',
      "«nabídková cena”",
    ]) {
      expect(quoteIn(marks, passage)).toBe("„nabídková cena“");
    }
    expect(quoteIn(marks, "‘don’t’")).toBe("„don’t“");
    expect(quoteIn(marks, "'don't'")).toBe("„don't“");
    expect(quoteIn(marks, "„the parties’ offer“")).toBe("„the parties’ offer“");
  });
});

describe("a quotation closed before the sentence's punctuation is quoted once", () => {
  const marks = quotationMarksFor({ country: null, language: "cs" });

  // Czech practice sets the surrounding sentence's punctuation outside the
  // closing mark; in a copied citation that sentence is no longer around the
  // quotation, so its punctuation goes with it.
  test.each(["„", ""])(
    "the punctuation after a closing mark goes with the source's marks (opening %p)",
    (open) => {
      for (const tail of ["“.", "“,", "“;", "“:", "“)", "“).", "“?"]) {
        expect(quoteIn(marks, `${open}nabídková cena${tail}`)).toBe(
          "„nabídková cena“",
        );
      }
    },
  );

  test("the quotation's own closing punctuation stays inside it", () => {
    expect(quoteIn(marks, "zadavatel posoudil cenu.")).toBe(
      "„zadavatel posoudil cenu.“",
    );
    expect(quoteIn(marks, "„zadavatel posoudil cenu.“")).toBe(
      "„zadavatel posoudil cenu.“",
    );
    expect(quoteIn(marks, "„zadavatel posoudil cenu.")).toBe(
      "„zadavatel posoudil cenu.“",
    );
  });
});
