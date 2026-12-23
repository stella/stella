import { describe, expect, test } from "bun:test";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import { copyTextFor } from "@/components/legal-reader/annotations/reader-copy-text.logic";

for (const { decisionDate, caseNumber, inlineCitation, citation } of [
  {
    decisionDate: "2019-03-21",
    caseNumber: "Pfv.21.123/2019/5.",
    inlineCitation: "Kúria, Pfv.21.123/2019/5., 2019. március 21.",
    citation: "Kúria, Pfv.21.123/2019/5., 2019. március 21.",
  },
  {
    decisionDate: null,
    caseNumber: "Pfv.21.123/2019/5.",
    inlineCitation: "Kúria, Pfv.21.123/2019/5.",
    citation: "Kúria, Pfv.21.123/2019/5.",
  },
  {
    decisionDate: null,
    caseNumber: "Pfv.21.123/2019/5",
    inlineCitation: "Kúria, Pfv.21.123/2019/5",
    citation: "Kúria, Pfv.21.123/2019/5.",
  },
]) {
  describe(`Hungarian copy modes (${decisionDate ?? "undated"}, ${caseNumber})`, () => {
    const target = {
      type: "decision",
      id: "00000000-0000-4000-8000-000000000891",
      country: "HUN",
      court: "Kúria",
      caseNumber,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      decisionDate,
      decisionType: "ítélet",
      ecli: null,
      name: null,
      paragraphNumberByAnchorId: new Map(),
    } satisfies ReaderAnnotationTarget;

    for (const locator of [null, "12", "13"]) {
      const selected = { cleanText: "teljesítés", locator, spans: [] };
      const locatedInline =
        locator === null ? inlineCitation : `${inlineCitation} [${locator}]`;
      const locatedSentence = locator === null ? citation : `${locatedInline}.`;
      const expected = {
        quoteWithCitation: `„teljesítés” ${locatedSentence}`,
        citationWithQuote: `${locatedInline} („teljesítés”).`,
        blockQuoteWithCitation: `teljesítés\n\n${locatedSentence}`,
        textOnly: "teljesítés",
        citationOnly: locatedSentence,
      } satisfies Record<ReaderCopyMode, string>;

      test.each(READER_COPY_MODES)(
        `%s formats the passage with locator ${locator ?? "none"}`,
        (mode) => {
          const text = copyTextFor({
            mode,
            selected,
            style: NATIONAL_CITATION_STYLE,
            target,
          });
          expect(text.plain).toBe(expected[mode]);
          expect(text.plain).not.toContain("..");
          if (mode === "citationOnly") {
            expect(text.html).not.toContain("<em>");
          } else {
            expect(text.html).toContain("<em>");
          }
        },
      );
    }
  });
}

describe("rich reader copy", () => {
  const statute = {
    type: "statute",
    id: "00000000-0000-4000-8000-000000000892",
    country: "cze",
    documentType: "zákon",
    eli: "eli/cz/sb/2012/89",
    officialTitle: "89/2012 Sb., občanský zákoník",
    provisionByAnchorId: new Map<string, string>(),
    title: "Občanský zákoník",
    versionValidFrom: null,
  } satisfies ReaderAnnotationTarget;
  const selected = {
    cleanText: `<tag> & "double" and 'single'`,
    locator: "§ 1",
    spans: [],
  };

  test.each(READER_COPY_MODES)(
    "%s derives matching plain and HTML forms",
    (mode) => {
      const text = copyTextFor({
        mode,
        selected,
        style: NATIONAL_CITATION_STYLE,
        target: statute,
      });
      expect(text.plain).not.toContain("&lt;");
      expect(text.html).not.toContain("<tag>");
      if (mode !== "citationOnly") {
        expect(text.html).toContain(
          "&lt;tag&gt; &amp; &quot;double&quot; and &#39;single&#39;",
        );
        expect(text.html).toContain("<em>");
      }
      if (mode === "blockQuoteWithCitation") {
        expect(text.html).toStartWith("<blockquote><p><em>");
        expect(text.html).toContain("</em></p></blockquote><p>");
      }
    },
  );

  test("uses Czech marks for alpha-2 decisions and statutes", () => {
    const statuteText = copyTextFor({
      style: NATIONAL_CITATION_STYLE,
      mode: "textOnly",
      selected: { cleanText: "ustanovení", locator: null, spans: [] },
      target: statute,
    });
    const decisionText = copyTextFor({
      style: NATIONAL_CITATION_STYLE,
      mode: "textOnly",
      selected: { cleanText: "ustanovení", locator: null, spans: [] },
      target: {
        type: "decision",
        id: "00000000-0000-4000-8000-000000000893",
        country: "CZ",
        court: "Ústavní soud",
        caseNumber: "I. ÚS 1/26",
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        decisionDate: null,
        decisionType: null,
        ecli: null,
        name: null,
        paragraphNumberByAnchorId: new Map(),
      },
    });
    expect(statuteText.plain).toBe("ustanovení");
    expect(statuteText.html).toBe("<em>ustanovení</em>");
    expect(decisionText.html).toBe("<em>ustanovení</em>");
    expect(
      copyTextFor({
        style: NATIONAL_CITATION_STYLE,
        mode: "quoteWithCitation",
        selected: { cleanText: "ustanovení", locator: null, spans: [] },
        target: statute,
      }).plain,
    ).toStartWith("„ustanovení“");
    expect(
      copyTextFor({
        style: NATIONAL_CITATION_STYLE,
        mode: "quoteWithCitation",
        selected: { cleanText: "provision", locator: null, spans: [] },
        target: { ...statute, country: "unknown" },
      }).plain,
    ).toStartWith("“provision”");
  });

  test.each([
    "quoteWithCitation",
    "citationWithQuote",
    "blockQuoteWithCitation",
    "textOnly",
  ] satisfies ReaderCopyMode[])(
    "%s preserves paragraph and line boundaries in rich passages",
    (mode) => {
      const text = copyTextFor({
        style: NATIONAL_CITATION_STYLE,
        mode,
        selected: {
          cleanText: "first line\nsecond line\n\nthird line",
          locator: "§ 1",
          spans: [],
        },
        target: statute,
      });

      expect(text.plain).toContain("first line\nsecond line\n\nthird line");
      expect(text.html).not.toContain("\n");
      expect(text.html).toContain("<em>");
      expect(text.html.match(/<em>/gu)).toHaveLength(2);
      expect(text.html.match(/<\/em>/gu)).toHaveLength(2);
      expect(text.html).toContain("first line<br>second line");
      expect(text.html).toContain("third line");
      expect(text.html.match(/<p>/gu)).toHaveLength(
        mode === "blockQuoteWithCitation" ? 3 : 2,
      );
    },
  );
});

describe("a Czech decision passage cites the paragraph the court numbered", () => {
  const target = {
    type: "decision",
    id: "00000000-0000-4000-8000-000000000894",
    country: "CZE",
    court: "Úřad pro ochranu hospodářské soutěže",
    caseNumber: "ÚOHS-S0412/2025/VZ",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    decisionDate: "2025-11-04",
    decisionType: null,
    ecli: null,
    name: null,
    paragraphNumberByAnchorId: new Map([
      ["p-115", 115],
      ["p-116", 116],
    ]),
  } satisfies ReaderAnnotationTarget;

  const CITATION =
    "rozhodnutí Úřadu pro ochranu hospodářské soutěže ze dne 4. 11. 2025, sp. zn. ÚOHS-S0412/2025/VZ";
  const citationOver = (blockAnchorIds: readonly string[]) =>
    copyTextFor({
      style: NATIONAL_CITATION_STYLE,
      mode: "citationOnly",
      selected: {
        cleanText: "nabídková cena",
        locator: null,
        spans: blockAnchorIds.map((blockAnchorId) => ({ blockAnchorId })),
      },
      target,
    }).plain;

  test("a passage in one numbered paragraph carries its number, quoted once", () => {
    expect(
      copyTextFor({
        style: NATIONAL_CITATION_STYLE,
        mode: "citationWithQuote",
        selected: {
          cleanText: "„Zadavatel u posuzované nabídky posoudil nabídkovou cenu",
          locator: null,
          spans: [{ blockAnchorId: "p-115" }],
        },
        target,
      }).plain,
    ).toBe(
      `${CITATION}, bod 115 („Zadavatel u posuzované nabídky posoudil nabídkovou cenu“).`,
    );
  });

  test("a passage over several numbered paragraphs cites their range", () => {
    expect(citationOver(["p-115", "p-116"])).toBe(`${CITATION}, body 115–116.`);
  });

  test("an unnumbered block the passage also covers adds nothing", () => {
    expect(citationOver(["heading-1", "p-115"])).toBe(`${CITATION}, bod 115.`);
    expect(citationOver(["p-115", "list-1"])).toBe(`${CITATION}, bod 115.`);
    expect(citationOver(["heading-1", "list-1"])).toBe(`${CITATION}.`);
  });
});

test.each(READER_COPY_MODES)(
  "a source-only decision copies only the selected words in %s",
  (mode) => {
    const copied = copyTextFor({
      style: NATIONAL_CITATION_STYLE,
      mode,
      selected: { cleanText: "Petition denied.", locator: null, spans: [] },
      target: {
        type: "decision",
        id: "00000000-0000-4000-8000-000000000891",
        country: "USA",
        court: "Supreme Court of the United States",
        caseNumber: "CourtListener #9114912",
        caseNumberType: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
        decisionDate: null,
        decisionType: null,
        ecli: null,
        name: null,
        paragraphNumberByAnchorId: new Map(),
      },
    });
    expect(copied.plain).toBe("Petition denied.");
    expect(copied.html).not.toContain("9114912");
  },
);
