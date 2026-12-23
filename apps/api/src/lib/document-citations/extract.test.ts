import { describe, expect, test } from "bun:test";

import { normalizeUnicode } from "@stll/text-normalize";

import { extractDocumentCitations } from "./extract";

describe("matter document citation occurrences", () => {
  test("retains repeated mentions and offsets in the original decomposed text", () => {
    const docket = normalizeUnicode("sen. zn. 29 NSČR 112/2013", "NFD");
    const prefix = "📄 Dossier — ";
    const text = `${prefix}${docket}; ${docket}`;
    const rows = extractDocumentCitations({ text });
    expect(rows.map(({ start }) => start)).toEqual([
      prefix.length,
      text.lastIndexOf(docket),
    ]);
    for (const row of rows) {
      expect(text.slice(row.start, row.end)).toBe(docket);
      expect(row.rawText).toBe(docket);
      expect(row).toMatchObject({
        kind: "decision",
        citation: { sectionIndex: null },
      });
    }
  });

  test("a docket's ECLI is local to each mention", () => {
    const text = "C‑156/21, EU:C:2022:97 and C‑156/21, EU:C:2022:98";
    const rows = extractDocumentCitations({ text }).filter(
      (row) => row.rawText === "C‑156/21",
    );
    expect(rows).toMatchObject([
      {
        kind: "decision",
        jurisdiction: "EU",
        identifier: { type: "ecli", value: "EU:C:2022:97" },
      },
      {
        kind: "decision",
        jurisdiction: "EU",
        identifier: { type: "ecli", value: "EU:C:2022:98" },
      },
    ]);
  });

  test("uses a practice jurisdiction to disambiguate and never takes the first grammar by accident", () => {
    const text = "sp. zn. 21 Cdo 1234/2020";
    expect(extractDocumentCitations({ text })).toMatchObject([
      { jurisdiction: null },
    ]);
    expect(
      extractDocumentCitations({ text, jurisdictions: ["SVK", "CZE"] }),
    ).toMatchObject([{ jurisdiction: null }]);
    expect(
      extractDocumentCitations({ text, jurisdictions: ["CZ"] }),
    ).toMatchObject([
      {
        jurisdiction: "CZE",
        identifier: { type: "case-number", value: "21 Cdo 1234/2020" },
        key: "21cdo/1234/2020",
      },
    ]);
  });

  test("a full US reporter reference retains its pin, without guessing an antecedent for Id.", () => {
    const text = "See 347 U.S. 483, 490 (1954). Id. at 491.";
    expect(extractDocumentCitations({ text })).toMatchObject([
      {
        kind: "decision",
        jurisdiction: "USA",
        rawText: "347 U.S. 483, 490",
        identifier: { type: "reporter-citation", value: "347 U.S. 483" },
      },
    ]);
  });

  test("coordinates provisions sharing a gazette number and keeps each target's own printed span", () => {
    const text = "§ 3 a 5 zákona č. 1/2000 Sb. a § 17 odst. 1 s. ř. s.";
    const rows = extractDocumentCitations({ text });
    expect(rows).toMatchObject([
      {
        kind: "provision",
        jurisdiction: "CZE",
        rawText: "§ 3",
        anchor: "par_3",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2000/1",
      },
      {
        kind: "provision",
        rawText: "5",
        anchor: "par_5",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2000/1",
      },
      {
        kind: "provision",
        rawText: "§ 17 odst. 1",
        anchor: "par_17-odst_1",
        reference: { section: 17, subsection: "1" },
      },
    ]);
    for (const row of rows) {
      expect(text.slice(row.start, row.end)).toBe(row.rawText);
    }
  });

  test("merges grammar results in printed order, then applies the limit", () => {
    const text = "Article 6(1)(a) GDPR; ECLI:EU:C:2020:123; 42 U.S.C. § 1983.";
    const rows = extractDocumentCitations({ text, jurisdictions: ["USA"] });
    expect(rows).toMatchObject([
      {
        kind: "provision",
        jurisdiction: "EU",
        anchor: "art_6-par_1-pt_a",
        eli: "http://data.europa.eu/eli/reg/2016/679/oj",
      },
      { kind: "decision", jurisdiction: "EU", key: "euc2020123" },
      { kind: "provision", jurisdiction: "USA", eli: "/us/usc/t42/s1983" },
    ]);
    expect(extractDocumentCitations({ text, limit: 2 })).toEqual(
      rows.slice(0, 2),
    );
    expect(extractDocumentCitations({ text, limit: 0 })).toEqual([]);
  });

  test("window edges neither drop nor duplicate a citation", () => {
    const first = "ECLI:EU:C:2020:123";
    const second = "Article 6(1)(a) GDPR";
    const text = `${" ".repeat(16_379)}${first}; ${" ".repeat(16_365)}${second}`;
    const rows = extractDocumentCitations({ text });
    expect(rows.map(({ rawText }) => rawText)).toEqual([first, second]);
    for (const row of rows) {
      expect(text.slice(row.start, row.end)).toBe(row.rawText);
    }
  });
});
