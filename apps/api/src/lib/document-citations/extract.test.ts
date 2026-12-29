import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { normalizeUnicode } from "@stll/text-normalize";

import { LIMITS } from "@/api/lib/limits";
import { replaceNulBytesWithSpace } from "@/api/lib/search/index-entity";

import {
  CITATION_CONTEXT_CHARS,
  extractDocumentCitations,
  extractDocumentCitationsInSlices,
  MAX_DOCUMENT_CITATION_CHARS,
} from "./extract";

const FIXED_CITED_ON = () => "2026-06-01";

describe("matter document citation occurrences", () => {
  test("retains repeated mentions and offsets in the original decomposed text", () => {
    const docket = normalizeUnicode("sen. zn. 29 NSČR 112/2013", "NFD");
    const prefix = "📄 Dossier — ";
    const text = `${prefix}${docket}; ${docket}`;
    const { occurrences: rows } = extractDocumentCitations({
      text,
      citedOn: FIXED_CITED_ON,
    });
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

  test("preserves UTF-16 offsets for NFD CJEU citation ranges", () => {
    const raw = normalizeUnicode(
      "ve věcech C-156/21 až C-157/21, EU:C:2022:97",
      "NFD",
    );
    expect(raw).not.toBe(normalizeUnicode(raw, "NFC"));
    const { occurrences } = extractDocumentCitations({
      text: raw,
      citedOn: FIXED_CITED_ON,
    });
    expect(occurrences.length).toBeGreaterThan(0);
    for (const row of occurrences) {
      expect(raw.slice(row.start, row.end)).toBe(row.rawText);
    }
  });

  test("a docket's ECLI is local to each mention", () => {
    const text = "C‑156/21, EU:C:2022:97 and C‑156/21, EU:C:2022:98";
    const rows = extractDocumentCitations({
      text,
      citedOn: FIXED_CITED_ON,
    }).occurrences.filter((row) => row.rawText === "C‑156/21");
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

  test("uses a practice jurisdiction to disambiguate bare dockets and leaves empty/multi ambiguous", () => {
    const text = "sp. zn. 21 Cdo 1234/2020";
    expect(
      extractDocumentCitations({ text, citedOn: FIXED_CITED_ON }).occurrences,
    ).toMatchObject([{ jurisdiction: null }]);
    expect(
      extractDocumentCitations({
        text,
        jurisdictions: ["SVK", "CZE"],
        citedOn: FIXED_CITED_ON,
      }).occurrences,
    ).toMatchObject([{ jurisdiction: null }]);
    expect(
      extractDocumentCitations({
        text,
        jurisdictions: ["CZ"],
        citedOn: FIXED_CITED_ON,
      }).occurrences,
    ).toMatchObject([
      {
        jurisdiction: "CZE",
        identifier: { type: "case-number", value: "21 Cdo 1234/2020" },
        key: "21cdo/1234/2020",
      },
    ]);
  });

  test("scopes abbreviated statutes to practice jurisdictions: CZ, SK, both, none, and EU", () => {
    const text =
      "Podle § 10 OZ a § 52 ZP a čl. 6 odst. 1 nařízení (EU) 2016/679.";

    // CZ only: Czech Civil Code 89/2012 and Czech Labour Code 262/2006, never Slovak.
    const cz = extractDocumentCitations({
      text,
      jurisdictions: ["CZ"],
      citedOn: FIXED_CITED_ON,
    }).occurrences;
    expect(cz.filter((row) => row.jurisdiction === "SVK")).toEqual([]);
    expect(cz).toMatchObject([
      {
        kind: "provision",
        jurisdiction: "CZE",
        rawText: "§ 10",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
        anchor: "par_10",
      },
      {
        kind: "provision",
        jurisdiction: "CZE",
        rawText: "§ 52",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2006/262",
        anchor: "par_52",
      },
      {
        kind: "provision",
        jurisdiction: "EU",
      },
    ]);

    // SK only: Slovak Civil Code 40/1964 and Slovak Labour Code 311/2001, never Czech.
    const sk = extractDocumentCitations({
      text,
      jurisdictions: ["SK"],
      citedOn: FIXED_CITED_ON,
    }).occurrences;
    expect(sk.filter((row) => row.jurisdiction === "CZE")).toEqual([]);
    expect(sk).toMatchObject([
      {
        kind: "provision",
        jurisdiction: "SVK",
        rawText: "§ 10",
        eli: "https://www.slov-lex.sk/eli/sk/zz/1964/40",
        anchor: "paragraf-10",
      },
      {
        kind: "provision",
        jurisdiction: "SVK",
        rawText: "§ 52",
        eli: "https://www.slov-lex.sk/eli/sk/zz/2001/311",
        anchor: "paragraf-52",
      },
      {
        kind: "provision",
        jurisdiction: "EU",
      },
    ]);

    // Both CZ and SK: shared abbreviations are ambiguous (one occurrence per span, no link); EU still resolves.
    const both = extractDocumentCitations({
      text,
      jurisdictions: ["CZ", "SK"],
      citedOn: FIXED_CITED_ON,
    }).occurrences;
    expect(both).toMatchObject([
      {
        kind: "provision",
        jurisdiction: null,
        rawText: "§ 10",
        eli: null,
        anchor: null,
      },
      {
        kind: "provision",
        jurisdiction: null,
        rawText: "§ 52",
        eli: null,
        anchor: null,
      },
      {
        kind: "provision",
        jurisdiction: "EU",
      },
    ]);

    // No practice jurisdictions: national abbreviations are ambiguous; EU still resolves.
    const none = extractDocumentCitations({
      text,
      jurisdictions: [],
      citedOn: FIXED_CITED_ON,
    }).occurrences;
    expect(none).toMatchObject([
      {
        kind: "provision",
        jurisdiction: null,
        rawText: "§ 10",
        eli: null,
        anchor: null,
      },
      {
        kind: "provision",
        jurisdiction: null,
        rawText: "§ 52",
        eli: null,
        anchor: null,
      },
      {
        kind: "provision",
        jurisdiction: "EU",
      },
    ]);

    // Explicit non-CZ/SK practice jurisdiction (e.g. DE): CZ/SK abbreviations are not scanned; EU still resolves.
    const de = extractDocumentCitations({
      text,
      jurisdictions: ["DE"],
      citedOn: FIXED_CITED_ON,
    }).occurrences;
    expect(de).toMatchObject([
      {
        kind: "provision",
        jurisdiction: "EU",
      },
    ]);
  });

  test("a full US reporter reference retains its pin, without guessing an antecedent for Id.", () => {
    const text = "See 347 U.S. 483, 490 (1954). Id. at 491.";
    expect(
      extractDocumentCitations({ text, citedOn: FIXED_CITED_ON }).occurrences,
    ).toMatchObject([
      {
        kind: "decision",
        jurisdiction: "USA",
        rawText: "347 U.S. 483, 490",
        identifier: { type: "reporter-citation", value: "347 U.S. 483" },
      },
    ]);
  });

  test("coordinates provisions sharing a gazette number and scopes abbreviated codes", () => {
    const text = "§ 3 a 5 zákona č. 1/2000 Sb. a § 17 odst. 1 s. ř. s.";
    const { occurrences: rows } = extractDocumentCitations({
      text,
      jurisdictions: ["CZ"],
      citedOn: FIXED_CITED_ON,
    });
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
        jurisdiction: "CZE",
        rawText: "5",
        anchor: "par_5",
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2000/1",
      },
      {
        kind: "provision",
        jurisdiction: "CZE",
        rawText: "§ 17 odst. 1",
        anchor: "par_17-odst_1",
        reference: { section: 17, subsection: "1" },
      },
    ]);
    for (const row of rows) {
      expect(text.slice(row.start, row.end)).toBe(row.rawText);
    }
  });

  test("scans past a window boundary without duplicating or truncating a spanning citation", () => {
    const citation = "§ 12 zákona č. 89/2012 Sb.";
    const prefix = "a".repeat(16_380);
    const text = `${prefix}${citation} end`;
    const { occurrences: rows } = extractDocumentCitations({
      text,
      citedOn: FIXED_CITED_ON,
    });
    expect(rows).toHaveLength(1);
    const hit = rows.at(0);
    expect(hit).toMatchObject({ start: prefix.length, rawText: "§ 12" });
    expect(hit && text.slice(hit.start, hit.end)).toBe("§ 12");
  });

  test("infers GBR for neutral citations like [2024] UKSC 1 regardless of practice jurisdictions", () => {
    const text = "See [2024] UKSC 1 for the principle.";
    for (const jurisdictions of [[], ["CZ"], ["GB"]] as const) {
      expect(
        extractDocumentCitations({
          text,
          jurisdictions,
          citedOn: FIXED_CITED_ON,
        }).occurrences,
      ).toMatchObject([
        {
          kind: "decision",
          jurisdiction: "GBR",
          rawText: "[2024] UKSC 1",
          identifier: { type: "neutral-citation", value: "[2024] UKSC 1" },
        },
      ]);
    }
  });

  test.each([
    ["č. 2018/2010 Sb. NSS", "CZE"],
    ["č. 4/2014 Sb. rozh. obč.", "CZE"],
    ["N 53/26 SbNU 73", "CZE"],
    ["3123/2019. (V. 30.) AB határozat", "HUN"],
  ] as const)(
    "a collection entry %s belongs to %s under any practice jurisdiction",
    (entry, jurisdiction) => {
      for (const jurisdictions of [[], ["CZ"], ["SK"], ["CZ", "HU"]] as const) {
        const { occurrences } = extractDocumentCitations({
          text: `Srov. ${entry}, bod 5.`,
          jurisdictions,
          citedOn: FIXED_CITED_ON,
        });
        expect(occurrences).toMatchObject([
          {
            kind: "decision",
            jurisdiction,
            identifier: { type: "reporter-citation" },
          },
        ]);
      }
    },
  );

  test("the text before a window never reads as a decision of its own", () => {
    const windowSize = 2048;
    // The second window starts reading 1024 characters before its own start,
    // inside the volume number.
    const before = `${"a ".repeat(511)} `;
    const text = `${before}347 U.S. 483 ${"a ".repeat(2000)}`;
    expect(before).toHaveLength(windowSize - 1024 - 1);
    expect(
      extractDocumentCitations({
        text,
        windowSize,
        citedOn: FIXED_CITED_ON,
      }).occurrences.map(({ rawText, start }) => ({ rawText, start })),
    ).toEqual([{ rawText: "347 U.S. 483", start: before.length }]);
  });

  test("a docket is one row, and never carries half of its ECLI, wherever a window ends", () => {
    const windowSize = 2048;
    const start = windowSize - 8;
    const docket = "C-156/21";
    const readings = new Set<string>();
    for (let gap = 1000; gap <= 1030; gap++) {
      const text = `${"a ".repeat(start / 2)}${docket},${" ".repeat(gap)}EU:C:2022:97 ${"a ".repeat(2000)}`;
      const rows = extractDocumentCitations({
        text,
        windowSize,
        citedOn: FIXED_CITED_ON,
      }).occurrences.filter((row) => row.start === start);
      expect(rows).toHaveLength(1);
      const row = rows.at(0);
      if (row?.kind === "decision") {
        readings.add(row.identifier.value);
      }
    }
    expect(readings).toEqual(new Set(["EU:C:2022:97", docket]));
  });

  test("document citations beyond the window context read the same in any window", async () => {
    const snippetArb = fc.constantFrom(
      "§ 1, § 2, § 3 a 5 zákona č. 89/2012 Sb.",
      "sp. zn. 21 Cdo 1234/2020",
      "21 Cdo 1234/2020",
      "See [2024] UKSC 1.",
      "č. 2018/2010 Sb. NSS",
      "C-156/21, EU:C:2022:97",
      "čl. 16 odst. 1 nařízení (EU) 2016/679",
    );
    const fillerArb = fc
      .integer({ min: 1, max: 900 })
      .map((length) => `${"slovo ".repeat(150).slice(0, length)} `);
    const read = (text: string, windowSize: number) =>
      extractDocumentCitations({
        text,
        jurisdictions: ["CZ"],
        citedOn: FIXED_CITED_ON,
        windowSize,
      }).occurrences.map((row) => ({
        start: row.start,
        rawText: row.rawText,
        jurisdiction: row.jurisdiction,
        target: row.kind === "decision" ? row.identifier : row.anchor,
      }));
    await assertProperty(
      "document citations beyond the window context read the same in any window",
      fc.property(
        fc.array(fc.tuple(fillerArb, snippetArb), {
          minLength: 4,
          maxLength: 10,
        }),
        fc.integer({ min: 512, max: 2048 }),
        (parts, windowSize) => {
          const text = parts.flat().join(" ");
          expect(read(text, windowSize)).toEqual(read(text, text.length + 1));
        },
      ),
      { numRuns: 40 },
    );
  });

  test("discovers standalone Austrian dockets such as 1 Ob 12/20a when AUT is configured", () => {
    const text = "Vgl. OGH 1 Ob 12/20a zur Haftung.";
    expect(
      extractDocumentCitations({
        text,
        jurisdictions: ["AT"],
        citedOn: FIXED_CITED_ON,
      }).occurrences,
    ).toMatchObject([
      {
        kind: "decision",
        jurisdiction: "AUT",
        rawText: "1 Ob 12/20a",
        identifier: { type: "case-number", value: "1 Ob 12/20a" },
      },
    ]);
    expect(
      extractDocumentCitations({
        text,
        jurisdictions: ["CZ"],
        citedOn: FIXED_CITED_ON,
      }).occurrences,
    ).toEqual([]);
  });

  test("document citation extraction is invariant to window size", async () => {
    const snippetArb = fc.constantFrom(
      "§ 1, § 2, § 3 a 5 zákona č. 89/2012 Sb.",
      "Podle § 10 OZ a § 52 ZP.",
      "sp. zn. 21 Cdo 1234/2020",
      "See [2024] UKSC 1.",
      "čl. 6 odst. 1 nařízení (EU) 2016/679",
      "běžný text dokumentu ",
    );
    await assertProperty(
      "document citation extraction is invariant to window size",
      fc.property(
        fc.array(snippetArb, { minLength: 2, maxLength: 6 }),
        fc.integer({ min: 64, max: 512 }),
        fc.constantFrom<readonly string[]>([], ["CZ"], ["SK"], ["CZ", "SK"]),
        (parts, windowSize, jurisdictions) => {
          const text = parts.join(" ");
          const whole = extractDocumentCitations({
            text,
            jurisdictions,
            citedOn: FIXED_CITED_ON,
            windowSize: text.length + 1,
          });
          const chunked = extractDocumentCitations({
            text,
            jurisdictions,
            citedOn: FIXED_CITED_ON,
            windowSize,
          });
          expect(chunked).toEqual(whole);
        },
      ),
      { numRuns: 50 },
    );
  });

  test("other work runs while a long text is read", async () => {
    // Close to the longest text stored whole: a longer one is cut, and lists
    // only the citations its cut leaves certain.
    const sentence = "Smlouva byla uzavřena platně. ";
    const text = sentence.repeat(
      Math.floor(LIMITS.extractedContentMaxChars / sentence.length) - 1,
    );
    const options = {
      text: `${text}Podle § 10 OZ a C-156/21.`,
      jurisdictions: ["CZ"],
      citedOn: FIXED_CITED_ON,
    };
    const reading = { isDone: false };
    let turns = 0;
    const work = () => {
      if (!reading.isDone) {
        turns += 1;
        setImmediate(work);
      }
    };
    setImmediate(work);
    const result = await extractDocumentCitationsInSlices(options);
    reading.isDone = true;
    expect(turns).toBeGreaterThan(1);
    expect(result.occurrences).toHaveLength(2);
    expect(result).toEqual(extractDocumentCitations(options));
  });

  test("texts handed in together are read one after another", async () => {
    const text = `${"Smlouva byla uzavřena platně. ".repeat(500)}Podle § 10 OZ. `;
    const order: string[] = [];
    const read = async (name: string) =>
      await extractDocumentCitationsInSlices({
        text: text.repeat(60),
        jurisdictions: ["CZ"],
        citedOn: () => {
          order.push(name);
          return FIXED_CITED_ON();
        },
      });
    await Promise.all([read("first"), read("second")]);
    expect(order.lastIndexOf("first")).toBeGreaterThan(0);
    expect(order.lastIndexOf("first")).toBeLessThan(order.indexOf("second"));
  });

  test("sets truncated when citations exceed limit", () => {
    const text = Array.from({ length: 12 }, () => "§ 10 OZ").join("; ");
    const result = extractDocumentCitations({
      text,
      jurisdictions: ["CZ"],
      limit: 5,
      citedOn: FIXED_CITED_ON,
    });
    expect(result.occurrences).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });

  test("a text as long as its extraction allows may cite more", () => {
    const text = `${"Smlouva byla uzavřena platně. ".repeat(50)}Podle § 10 OZ.`;
    const read = (textMaxChars: number) => {
      const { occurrences, truncated } = extractDocumentCitations({
        text,
        jurisdictions: ["CZ"],
        citedOn: FIXED_CITED_ON,
        textMaxChars,
      });
      return { count: occurrences.length, truncated };
    };
    expect(read(text.length + 1)).toEqual({ count: 1, truncated: false });
    expect(read(text.length)).toEqual({ count: 0, truncated: true });
  });

  test("a cut text cites what the whole text cites there", async () => {
    const pieceArb = fc.constantFrom(
      "rozsudek sp. zn. 21 Cdo 1234/2019, ",
      "č. j. 1 Afs 23/2015-123, ",
      "nález sp. zn. II. ÚS 2221/16 ",
      "podle § 588 odst. 12 písm. b) zákona č. 89/2012 Sb., ",
      "§ 2079 a § 2085 OZ, ",
      "§ 48 ods. 2 zákona č. 40/1964 Zb. ",
      "sp. zn. 5 Cdo 123/2018 ",
      "ve věcech C-156/21 až C-157/21, EU:C:2022:97, ",
      "Rs. T-123/19, ECLI:EU:T:2020:123, ",
      "ECLI:CZ:NS:2019:21.CDO.1234.2019.1 ",
      "ECLI:DE:BGH:2019:030519UVIIIZR123.18.0 ",
      "OGH 1 Ob 12/20a ",
      "sygn. akt II FSK 1234/18 ",
      "Article 101(1) TFEU and Article 6(1)(f) of Regulation (EU) 2016/679 ",
      "347 U.S. 483, 495 (1954); ",
      "123 F.3d 1234, 1240 (9th Cir. 1997) ",
      "28 U.S.C. § 1331(a)(12) and ",
      "[2024] EWCA Civ 1234 ",
      "běžný text dokumentu ",
    );
    await assertProperty(
      "a cut text cites what the whole text cites there",
      fc.property(
        fc.array(pieceArb, { minLength: 40, maxLength: 60 }),
        fc.nat(),
        fc.constantFrom<readonly string[]>([], ["CZ"], ["SK", "AT"], ["US"]),
        (pieces, position, jurisdictions) => {
          const text = pieces.join("");
          const read = (part: string, textMaxChars: number) =>
            extractDocumentCitations({
              text: part,
              jurisdictions,
              citedOn: FIXED_CITED_ON,
              textMaxChars,
            }).occurrences;
          const cut = position % text.length;
          expect(read(text.slice(0, cut), cut)).toEqual(
            read(text, text.length + 1).filter(
              ({ start }) => start < cut - CITATION_CONTEXT_CHARS,
            ),
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  test("document citations offsets match stored text across Unicode, NUL bytes, and window borders", async () => {
    const snippetArb = fc.constantFrom(
      "Podle § 10 OZ",
      "§ 52 ZP",
      "§ 3 a 5 zákona č. 89/2012 Sb.",
      "sp. zn. 21 Cdo 1234/2020",
      "ve věcech C-156/21 až C-157/21, EU:C:2022:97",
      "čl. 6 odst. 1 nařízení (EU) 2016/679",
      "See 347 U.S. 483, 490 (1954).",
      "📄 Příloha \u0000 ",
      "běžný text ",
    );
    const jurisdictionsArb = fc.constantFrom<readonly string[]>(
      [],
      ["CZ"],
      ["SK"],
      ["CZ", "SK"],
    );

    await assertProperty(
      "document citations offsets match stored text across Unicode, NUL bytes, and window borders",
      fc.property(
        fc.array(snippetArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 16_420 }),
        jurisdictionsArb,
        (parts, useNfd, padLen, jurisdictions) => {
          const pad =
            padLen > 16_360 ? "x".repeat(padLen) : "x".repeat(padLen % 40);
          const rawStored = `${pad}${parts.join(" ; ")}`;
          const stored = useNfd
            ? normalizeUnicode(rawStored, "NFD")
            : rawStored;
          const citationText = replaceNulBytesWithSpace(stored);
          const { occurrences } = extractDocumentCitations({
            text: citationText,
            jurisdictions,
            citedOn: FIXED_CITED_ON,
          });
          const seenSpans = new Map<
            string,
            (typeof occurrences)[number]["jurisdiction"]
          >();
          for (const row of occurrences) {
            expect(row.start).toBeGreaterThanOrEqual(0);
            expect(row.end).toBeGreaterThan(row.start);
            expect(row.end).toBeLessThanOrEqual(stored.length);
            expect(row.rawText.length).toBeLessThanOrEqual(
              MAX_DOCUMENT_CITATION_CHARS,
            );
            expect(row.rawText).not.toContain("\u0000");
            expect(citationText.slice(row.start, row.end)).toBe(row.rawText);
            // When no NUL byte sits inside the matched citation itself, stored text matches identically.
            if (!stored.slice(row.start, row.end).includes("\u0000")) {
              expect(stored.slice(row.start, row.end)).toBe(row.rawText);
            }
            // Two jurisdictions never both own one span.
            const spanKey = `${row.kind}:${String(row.start)}:${String(row.end)}`;
            const prev = seenSpans.get(spanKey);
            if (
              prev !== undefined &&
              prev !== null &&
              row.jurisdiction !== null
            ) {
              expect(row.jurisdiction).toBe(prev);
            } else {
              seenSpans.set(spanKey, row.jurisdiction);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
