import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { formatProvisionKey } from "@stll/api-contract/provision-key";
import { assertProperty } from "@stll/property-testing";

import {
  EU_ACT_ALIASES,
  EU_PRIMARY_WORKS,
  EU_PROVISION_PARAGRAPH_LABELS,
  EU_PROVISION_POINT_LABELS,
  euProvisionAnchor,
  euProvisionSourceUrl,
  inspectEuInstrumentReferences,
  inspectEuProvisionCitations as legacyInspect,
  locateEuInstrumentReferences,
  locateEuProvisionCitations as legacyLocate,
  parseEuWorkIdentifier,
} from "./eu-provision-citations";
import { assertInstrumentAdditivity } from "./instrument-provision-additivity.test-support";
import { parseProvisionKey, provisionRefOf } from "./provision-key";

const locateEuProvisionCitations: typeof legacyLocate = (text, options) => {
  assertInstrumentAdditivity(text, options);
  return legacyLocate(text, options);
};

const inspectEuProvisionCitations: typeof legacyInspect = (text, options) => {
  assertInstrumentAdditivity(text, options);
  return legacyInspect(text, options);
};

const fixtures = [
  "Article 6(1)(a) of Regulation (EU) 2016/679",
  "čl. 6 odst. 1 písm. a) nařízení (EU) 2016/679",
  "čl. 6 ods. 1 písm. a) nariadenia (EÚ) 2016/679",
  "art. 6 ust. 1 lit. a) rozporządzenia (UE) 2016/679",
  "6. cikk (1) bekezdés a) pont 2016/679/EU rendelet",
  "Artikel 6 Abs. 1 Buchst. a) der Verordnung (EU) 2016/679",
  "Article 6 paragraphe 1 lettre a) du règlement (UE) 2016/679",
] as const;

/**
 * Text before an article that names no unit of it: any text closed by a clause
 * boundary (a unit word such as `odst.` cannot reach past it), or running words
 * and initials straight before the article.
 */
const prefixBeforeArticle = fc.oneof(
  fc.string({ maxLength: 40 }).map((text) => `${text};`),
  fc
    .array(
      fc.constantFrom(
        "soud",
        "podle",
        "strona",
        "court",
        "Herr",
        "pan",
        "and",
        "N.",
        "J.",
        "Š.",
        "(dále",
        "jen)",
        "(žalobce)",
        "v",
        "w",
        "dle",
      ),
      { maxLength: 8 },
    )
    .map((words) => words.join(" ")),
);

describe("EU provision citations", () => {
  test.each([
    "článek 6 GDPR",
    "článku 6 GDPR",
    "článkem 6 GDPR",
    "článok 6 GDPR",
    "článkom 6 GDPR",
    "článek 6 odst. 1 nařízení (EU) 2016/679",
  ])("reads the full Czech and Slovak article word in %s", (text) => {
    const citation = locateEuProvisionCitations(text).at(0);
    expect(citation?.act.celex).toBe("32016R0679");
    expect(citation?.reference).toMatchObject({ unit: "article", section: 6 });
  });

  test("does not read an article marker from the end of a word", () => {
    expect(locateEuProvisionCitations("Part 6 GDPR")).toEqual([]);
  });

  test("never truncates a longer act number into another instrument", () => {
    expect(
      locateEuProvisionCitations("Article 1 of Regulation (EU) 2024/12345"),
    ).toEqual([]);
    expect(
      locateEuProvisionCitations("Article 1 of Regulation (EU) 12024/123"),
    ).toEqual([]);
  });

  for (const sentence of fixtures) {
    test(`reads ${sentence}`, () => {
      const citation = locateEuProvisionCitations(sentence).at(0);
      expect(citation?.act.celex).toBe("32016R0679");
      expect(citation?.source).toBe("number");
      expect(citation?.act.eli).toBe(
        "http://data.europa.eu/eli/reg/2016/679/oj",
      );
      expect(citation?.reference).toMatchObject({
        letter: "a",
        section: 6,
        subsection: "1",
        unit: "article",
      });
    });
  }

  test("reads old directive numbering and common aliases", () => {
    expect(
      locateEuProvisionCitations("Article 7 of Directive 95/46/EC").at(0)?.act
        .celex,
    ).toBe("31995L0046");
    for (const alias of [
      "GDPR",
      "RODO",
      "obecné nařízení o ochraně osobních údajů",
    ]) {
      expect(
        locateEuProvisionCitations(`čl. 6 odst. 1 ${alias}`).at(0)?.act.celex,
      ).toBe("32016R0679");
      expect(
        locateEuProvisionCitations(`čl. 6 odst. 1 ${alias}`).at(0)?.source,
      ).toBe("alias");
    }
  });

  test("applies the numbering order for each act kind and era", () => {
    const cases = [
      ["Article 7 of Directive 95/46/EC", "31995L0046"],
      ["Article 5 of Regulation (EC) No 1/2003", "32003R0001"],
      ["Artikel 5 der Verordnung (EHS) Nr. 17/1962", "31962R0017"],
      ["Article 6 of Regulation (EU) 2016/679", "32016R0679"],
      ["Article 2 of Directive (EU) 2019/1937", "32019L1937"],
    ] as const;
    for (const [printed, celex] of cases) {
      expect(locateEuProvisionCitations(printed).at(0)?.act.celex).toBe(celex);
    }
  });

  test("eu-citation-spans-resolve-one-celex", async () => {
    await assertProperty(
      "eu-citation-spans-resolve-one-celex",
      fc.property(
        fc.constantFrom(...fixtures),
        prefixBeforeArticle,
        fc.string({ maxLength: 40 }),
        (fixture, prefix, suffix) => {
          // `2016/679 Sb.` is an act of a national collection.
          fc.pre(!/^\s*\(?\s*(?:sb|zb|z\.?\s*z|dz|coll)/iu.test(suffix));
          const text = `${prefix} ${fixture} ${suffix}`;
          const citations = locateEuProvisionCitations(text);
          expect(citations).toHaveLength(1);
          const citation = citations.at(0);
          expect(citation).toBeDefined();
          if (citation === undefined) {
            return;
          }
          expect(text.slice(citation.start, citation.end)).toContain("6");
          expect(citation.act.celex).toMatch(/^3\d{4}[LR]\d{4}$/u);
        },
      ),
    );
  });

  test("aliases cannot shadow a printed act number", () => {
    const aliasPatterns = Object.values(EU_ACT_ALIASES).flatMap(
      ({ patterns }) => patterns,
    );
    for (const pattern of aliasPatterns) {
      expect(pattern).not.toMatch(/\d{2,4}\s*\/\s*\d/u);
    }
    expect(
      locateEuProvisionCitations("Article 6 GDPR Regulation (EU) 2016/679"),
    ).toHaveLength(1);
  });
});

describe("EU primary-law work identity", () => {
  const primaryFixtures = [
    ["Article 6 TEU", "teu"],
    ["Article 267 TFEU", "tfeu"],
    ["čl. 267 SFEU", "tfeu"],
    ["čl. 267 ZFEÚ", "tfeu"],
    ["art. 267 TFUE", "tfeu"],
    ["267. cikk EUMSZ", "tfeu"],
    ["Artikel 267 AEUV", "tfeu"],
    ["Article 267 TFUE", "tfeu"],
    [
      "Article 47 Charter of Fundamental Rights of the European Union",
      "charter",
    ],
  ] as const;
  test.each(primaryFixtures)("reads primary law %s", (printed, kind) => {
    expect(locateEuProvisionCitations(printed).at(0)?.act).toEqual(
      EU_PRIMARY_WORKS[kind],
    );
  });

  test("a stated treaty edition changes version evidence while the work key stays fixed", () => {
    for (const edition of ["2008", "2010", "2012", "2016"]) {
      const printed = `Article 267 TFEU (${edition})`;
      const citation = locateEuProvisionCitations(printed).at(0);
      expect(citation?.act.celex).toBe("12016E/TXT");
      expect(citation?.appliedVersion).toEqual({
        type: "stated_version",
        amendmentWorkIdentifier: `1${edition}E/TXT`,
        evidence: { start: 0, end: printed.length, kind: "stated_version" },
      });
    }
    expect(
      locateEuProvisionCitations("Article 267 TFEU").at(0)?.appliedVersion,
    ).toEqual({ type: "not_stated" });
  });

  test("eu-provision-celex-key-roundtrip", async () => {
    await assertProperty(
      "eu-provision-celex-key-roundtrip",
      fc.property(
        fc.constantFrom(
          ...primaryFixtures,
          ...fixtures.map((printed) => [printed, "gdpr"] as const),
        ),
        ([printed]) => {
          const citation = locateEuProvisionCitations(printed).at(0);
          expect(citation).toBeDefined();
          if (citation === undefined) {
            return;
          }
          const result = provisionRefOf({
            jurisdiction: "EU",
            workIdentifier: citation.act.celex,
            reference: citation.reference,
          });
          expect(result.status).toBe("resolved");
          if (result.status !== "resolved") {
            return;
          }
          expect(result.provision.workEli).toBe(citation.act.eli);
          expect(result.provision.anchor).toBe(
            euProvisionAnchor(citation.reference),
          );
          expect(
            parseProvisionKey(formatProvisionKey(result.provision)),
          ).toMatchObject({
            jurisdiction: "EU",
            workIdentifier: citation.act.celex,
            anchor: result.provision.anchor,
          });
          expect(
            euProvisionSourceUrl(citation.act.celex, citation.reference),
          ).toContain("eur-lex.europa.eu");
        },
      ),
    );
  });

  test("invalid work identities and zero articles are refused", () => {
    for (const value of [
      "32016R0000",
      "30000R0679",
      "12012E/TXT",
      "GDPR",
      "https://evil.test",
    ]) {
      expect(parseEuWorkIdentifier(value)).toBeNull();
      expect(euProvisionSourceUrl(value)).toBeNull();
    }
    expect(locateEuProvisionCitations("Article 0 TFEU")).toEqual([]);
  });
});

const legacyRegulationSpellings = {
  en: "Article 5 of Regulation (EC) {number}/{year}",
  cs: "čl. 5 nařízení (ES) {number}/{year}",
  sk: "čl. 5 nariadenia (ES) {number}/{year}",
  pl: "art. 5 rozporządzenia (WE) {number}/{year}",
  hu: "5. cikk {number}/{year}/EK rendelet",
  de: "Artikel 5 der Verordnung (EG) {number}/{year}",
  fr: "Article 5 du règlement (CE) {number}/{year}",
} as const;

describe("EU act numbering with a citing date", () => {
  for (const [language, spelling] of Object.entries(
    legacyRegulationSpellings,
  )) {
    test(`unmarked pre-2015 regulations keep number/year order in ${language}`, () => {
      for (const [number, year, celex] of [
        [44, 2001, "32001R0044"],
        [1, 2003, "32003R0001"],
        [2201, 2003, "32003R2201"],
        [1408, 1971, "31971R1408"],
      ] as const) {
        const printed = spelling
          .replace("{number}", () => String(number))
          .replace("{year}", () => String(year));
        expect(
          locateEuProvisionCitations(printed, { citedOn: "2020-01-01" }).map(
            ({ act }) => act.celex,
          ),
        ).toEqual([celex]);
      }
    });
  }

  test("eu-secondary-law-year-never-follows-citing-date", async () => {
    await assertProperty(
      "eu-secondary-law-year-never-follows-citing-date",
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 1950, max: 2020 }),
        fc.integer({ min: 1950, max: 2020 }),
        (number, year, citingYear) => {
          // With a legacy marker `2015/1950` and `2015/10` state number 2015 of
          // 1950 and of 2010, whatever identity was generated.
          const swappedYears =
            year < 2015 || number < 10
              ? []
              : [number, 1900 + number, 2000 + number].filter(
                  (candidate) => candidate >= 1950 && candidate <= citingYear,
                );
          for (const spelling of Object.values(legacyRegulationSpellings)) {
            const printed = spelling
              .replace("{number}", () => String(year < 2015 ? number : year))
              .replace("{year}", () => String(year < 2015 ? year : number));
            const citations = locateEuProvisionCitations(printed, {
              citedOn: `${citingYear}-12-31`,
            });
            for (const { act } of citations) {
              expect(Number(act.celex.slice(1, 5))).toBeLessThanOrEqual(
                citingYear,
              );
              if (swappedYears.length === 0) {
                expect(act).toMatchObject({ year, number });
              } else {
                expect(act.number).toBe(year);
                expect(
                  swappedYears.some((swapped) => swapped === act.year),
                ).toBe(true);
              }
            }
            if (year > citingYear && swappedYears.length === 0) {
              expect(citations).toEqual([]);
            }
            if (year <= citingYear && citations.length === 0) {
              expect(
                inspectEuProvisionCitations(printed, {
                  citedOn: `${citingYear}-12-31`,
                }).some((item) => item.status === "unbound"),
              ).toBe(true);
            }
          }
        },
      ),
    );
  });

  test("future and implausible identities are refused instead of reinterpreted", () => {
    for (const printed of [
      "Article 5 of Regulation (EU) 2021/44",
      "Article 5 of Regulation (EC) 44/2021",
      "Article 5 of Regulation (EC) 0/2001",
      "Article 5 of Regulation (EC) 44/1800",
      "Article 5 GDPR",
    ]) {
      expect(
        locateEuProvisionCitations(printed, { citedOn: "2010-01-01" }),
      ).toEqual([]);
    }
    expect(
      locateEuProvisionCitations("Article 5 of Regulation 2016/2001", {
        citedOn: "2020-01-01",
      }),
    ).toEqual([]);
    expect(
      locateEuProvisionCitations("Article 5 of Regulation (EC) No 2016/2001", {
        citedOn: "2020-01-01",
      }).at(0)?.act.celex,
    ).toBe("32001R2016");
  });

  test("two-digit years use the act kind and explicit number marker", () => {
    const cases = [
      ["Article 5 of Regulation (EC) 44/01", "32001R0044"],
      ["Article 5 of Directive 95/46/EC", "31995L0046"],
      ["Article 5 of Directive No 95/46/EC", "31995L0046"],
    ] as const;
    for (const [printed, celex] of cases) {
      expect(
        locateEuProvisionCitations(printed, { citedOn: "2020-01-01" }).at(0)
          ?.act.celex,
      ).toBe(celex);
    }
  });

  test("an unmarked four-digit regulation number keeps an unambiguous legacy year", () => {
    expect(
      locateEuProvisionCitations("Article 6 of Regulation (EEC) 1408/71", {
        citedOn: "2020-01-01",
      }).map(({ act }) => act.celex),
    ).toEqual(["31971R1408"]);
    expect(
      locateEuProvisionCitations("Article 6 of Regulation (EEC) 2001/01", {
        citedOn: "2020-01-01",
      }).map(({ act }) => act.celex),
    ).toEqual(["32001R2001"]);
  });
});

test("eu-number-labels-preserve-the-unlabelled-interpretation", async () => {
  await assertProperty(
    "eu-number-labels-preserve-the-unlabelled-interpretation",
    fc.property(
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1950, max: 2020 }),
      fc.constantFrom("No", "Nr.", "č.", "n."),
      (number, year, label) => {
        for (const kind of ["Directive", "Regulation"]) {
          const identifier =
            kind === "Regulation" && year < 2015
              ? `${number}/${year}`
              : `${year}/${number}`;
          const plain = `Article 5 of ${kind} (EU) ${identifier}`;
          const labelled = `Article 5 of ${kind} (EU) ${label} ${identifier}`;
          expect(
            locateEuProvisionCitations(labelled).map(({ act, reference }) => ({
              act,
              reference,
            })),
          ).toEqual(
            locateEuProvisionCitations(plain).map(({ act, reference }) => ({
              act,
              reference,
            })),
          );
        }
      },
    ),
  );
});

describe("shared numbered EU instrument grammar", () => {
  const numberedForms = [
    [
      "Podle čl. 7 odst. 4 směrnice Evropského parlamentu a Rady 2005/29/ES se posuzuje opomenutí.",
      "32005L0029",
      "čl. 7 odst. 4",
      "směrnice Evropského parlamentu a Rady 2005/29/ES",
    ],
    [
      "Podľa článku 3 ods. 1 Nariadenia Európskeho parlamentu a Rady (EÚ) 2015/848 má súd právomoc.",
      "32015R0848",
      "článku 3 ods. 1",
      "Nariadenia Európskeho parlamentu a Rady (EÚ) 2015/848",
    ],
    [
      "článku 11 ods. 1 nariadenia (ES) Európskeho parlamentu a Rady č. 883/2004",
      "32004R0883",
      "článku 11 ods. 1",
      "nariadenia (ES) Európskeho parlamentu a Rady č. 883/2004",
    ],
    [
      "art. 6 ust. 1 Dyrektywy Rady 93/13/EWG",
      "31993L0013",
      "art. 6 ust. 1",
      "Dyrektywy Rady 93/13/EWG",
    ],
    [
      "art 6 ust. 1 dyrektywy 93/13/UE",
      "31993L0013",
      "art 6 ust. 1",
      "dyrektywy 93/13/UE",
    ],
    [
      "art. 2 rozporządzenia Rady (EWG) nr 1408/71",
      "31971R1408",
      "art. 2",
      "rozporządzenia Rady (EWG) nr 1408/71",
    ],
    [
      "az (EU) 2016/679 rendelet 6. cikk (1) bekezdés c) pont",
      "32016R0679",
      "6. cikk (1) bekezdés c) pont",
      "(EU) 2016/679 rendelet",
    ],
    [
      "a 2016/679/EU rendelet 6. cikke",
      "32016R0679",
      "6. cikke",
      "2016/679/EU rendelet",
    ],
    [
      "6. cikk (1) bekezdés c) pont 2016/679/EU rendelet",
      "32016R0679",
      "6. cikk (1) bekezdés c) pont",
      "2016/679/EU rendelet",
    ],
    [
      "Article 5 ( 5 ) of Regulation ( EEC ) No 816/70",
      "31970R0816",
      "Article 5 ( 5 )",
      "Regulation ( EEC ) No 816/70",
    ],
    [
      "article 6, paragraphe 1, du règlement (UE) 2016/679",
      "32016R0679",
      "article 6, paragraphe 1",
      "règlement (UE) 2016/679",
    ],
    [
      "l’art. 9 del regolamento (CE) n. 659/1999",
      "31999R0659",
      "art. 9",
      "regolamento (CE) n. 659/1999",
    ],
  ] as const;

  test.each(numberedForms)(
    "keeps identity and both spans in %s",
    (text, celex, provision, instrument) => {
      const citations = locateEuProvisionCitations(text, {
        citedOn: "2025-01-08",
      });
      expect(citations).toHaveLength(1);
      const citation = citations.at(0);
      expect(citation?.act.celex).toBe(celex);
      expect(citation?.source).toBe("number");
      expect(citation).toBeDefined();
      if (citation === undefined) {
        return;
      }
      expect(
        text.slice(citation.provisionSpan.start, citation.provisionSpan.end),
      ).toBe(provision);
      expect(
        text.slice(citation.instrumentSpan.start, citation.instrumentSpan.end),
      ).toBe(instrument);
      expect(
        locateEuInstrumentReferences(text).some(
          (entry) =>
            entry.act.celex === celex &&
            entry.start === citation.instrumentSpan.start &&
            entry.end === citation.instrumentSpan.end,
        ),
      ).toBe(true);
    },
  );

  test.each([
    "čl. 2 odst. 1 nařízení vlády č. 21/2003 Sb.",
    "čl. 2 nařízení č. 21/2003 Sb.",
    "čl. 2 nariadenia č. 21/2003 Z. z.",
    "čl. 2 nariadenia č. 21/1990 Zb.",
    "čl. 2 nariadenia č. 21/2003 Zbierky zákonov",
    "čl. 2 nařízení č. 21/1990 Sbírky zákonů",
    "art. 2 rozporządzenia Rady Ministrów z dnia 1 stycznia 2016 r. (Dz. U. z 2016 r. poz. 679)",
    "art. 2 rozporządzenia Ministra Finansów nr 1/2003",
    "§ 4 ust. 1 pkt 2 rozporządzenia Rady Ministrów nr 123/2015",
    "art. 5 del regolamento n. 12/2010 del Comune di Milano",
    "art. 2 rozporządzenia Prezesa Rady Ministrów 2016/679",
    "6. cikk 2016/679 Kormányrendelet",
    "Article 6 in Case C-679/16, ECLI:EU:C:2016:679",
    "Article 87 EC (now Article 107 TFEU)",
  ])(
    "does not assign a national act, docket or historic treaty article in %s",
    (text) => {
      const citations = locateEuProvisionCitations(text);
      if (text.startsWith("Article 87 EC")) {
        expect(citations.map(({ reference }) => reference.section)).toEqual([
          107,
        ]);
      } else {
        expect(citations).toEqual([]);
        expect(locateEuInstrumentReferences(text)).toEqual([]);
      }
    },
  );

  test("a national provision does not bind to later amending EU instruments", () => {
    const text =
      "Art. 8(1) of national Regulation No 1437/70; Commission Regulation (EEC) No 176/72 amends Regulation (EEC) No 1437/70";
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(
      locateEuInstrumentReferences(text).map(({ act }) => act.celex),
    ).toEqual(["31972R0176", "31970R1437"]);
  });

  test.each([
    "(EU) 2016/679 rendelet 6. cikk 95/46/EK irányelv",
    "GDPR 6. cikk TFEU",
  ])("refuses two instruments claiming the same provision in %s", (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(locateEuInstrumentReferences(text)).toHaveLength(2);
  });

  test("an instrument before a different explicitly named instrument cannot take its article", () => {
    const citations = locateEuProvisionCitations(
      "Regulation (EU) 2016/679 Article 7 of Directive 95/46/EC",
    );
    expect(
      citations.map(({ act, reference }) => [act.celex, reference.section]),
    ).toEqual([["31995L0046", 7]]);
    expect(
      locateEuProvisionCitations("(EU) 2016/679 rendelet 6. cikkely"),
    ).toEqual([]);
  });

  test("an initial before a citation is never a unit of its article", () => {
    for (const initial of "ABCDEFGHIJKLMNOPQRSTUVWXYZÁČĎÉÍŁŇÓŘŚŠŤÚÝŽ") {
      for (const prefix of [`${initial}. `, `${initial}. ${initial}. `]) {
        for (const [printed, celex] of numberedForms) {
          expect(
            locateEuProvisionCitations(`${prefix}${printed}`, {
              citedOn: "2025-01-08",
            }).map(({ act }) => act.celex),
            `${prefix}${printed}`,
          ).toEqual([celex]);
        }
      }
    }
    for (const value of ["3", "(a)", "a)", "i)", "ii", "(iv)", "[3]", "I"]) {
      expect(
        locateEuProvisionCitations(
          `n. ${value} of Article 5 of Regulation (EC) 44/2001`,
        ),
        value,
      ).toEqual([]);
    }
  });

  test("eu-instrument-and-provision-spans-are-prefix-invariant", async () => {
    await assertProperty(
      "eu-instrument-and-provision-spans-are-prefix-invariant",
      fc.property(
        fc.constantFrom(...numberedForms),
        prefixBeforeArticle,
        ([printed, celex, provision, instrument], prefix) => {
          const text = `${prefix} ${printed}`;
          const citations = locateEuProvisionCitations(text, {
            citedOn: "2025-01-08",
          });
          expect(citations).toHaveLength(1);
          const citation = citations.at(0);
          expect(citation?.act.celex).toBe(celex);
          if (citation === undefined) {
            return;
          }
          expect(
            text.slice(
              citation.provisionSpan.start,
              citation.provisionSpan.end,
            ),
          ).toBe(provision);
          expect(
            text.slice(
              citation.instrumentSpan.start,
              citation.instrumentSpan.end,
            ),
          ).toBe(instrument);
        },
      ),
    );
  });
});

describe("EU evidence and complete provision paths", () => {
  test.each([
    ["Article 6 of Directive No 93/13/EEC", "31993L0013"],
    ["Artikel 6 der Richtlinie Nr. 93/13/EWG", "31993L0013"],
    ["art. 5 del regolamento (UE) n. 2016/67", "32016R0067"],
    ["Art. 5 Verordnung (EU) Nr. 2020/14", "32020R0014"],
    ["Article 5 of Regulation (EU) No 2016/679", "32016R0679"],
    ["Article 5 of Regulation (EEC) No 1408/71", "31971R1408"],
  ])(
    "number labels leave type and era evidence intact in %s",
    (text, celex) => {
      expect(
        locateEuProvisionCitations(text, { citedOn: "2025-01-08" }).map(
          ({ act }) => act.celex,
        ),
      ).toEqual([celex]);
    },
  );

  test.each([
    "Article 5 of Regulation (EU) No 2016/1999",
    "Article 5 of Regulation (EU) 2016/2014",
  ])("two plausible numbering eras remain unbound in %s", (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuProvisionCitations(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "ambiguous-numbering",
      }),
    );
  });

  test.each([
    "čl. 2 nařízení č. 12/2019",
    "čl. 2 nariadenia č. 12/2019",
    "art. 2 rozporządzenia nr 12/2019",
    "Article 2 of Regulation No 12/2019 of the municipality",
    "Artikel 2 der Verordnung Nr. 12/2019 der Gemeinde",
    "Verordnung Nr. 12/2019 der Gemeinde",
    "article 2 du règlement No 12/2019 de la commune",
    "art. 2 del regolamento n. 12/2019 comunale",
    "čl. 2 nařízení 361/2007",
    "art. 5 del regolamento n. 12/2019 della Provincia di Trento",
    "art. 5 del regolamento n. 12/2019 del Ministero dell'Interno",
    "Art. 5 Abs. 1 Verordnung Nr. 12/2019 des Bundesministers",
    "art. 5 rozporządzenia nr 6/2002 z dnia 14 lutego 2002 r.",
    "čl. 5 nařízení č. 361/2007 ze dne 12. prosince 2007",
    "article 5 du règlement n. 12/2019 du ministre de l'intérieur",
    "art. 5 del regolamento n. 12/2019 del\u00a0Comune di Milano",
    "art 6 ust. 1 dyrektywy 93/13",
    "l’art. 9 del regolamento n. 659/1999",
  ])("a shared instrument noun needs positive EU evidence in %s", (text) => {
    expect(locateEuInstrumentReferences(text)).toEqual([]);
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuInstrumentReferences(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "missing-eu-evidence",
      }),
    );
  });

  test.each([
    "as defined in Article 6, Regulation (EU) 2016/679 does not apply",
    "Article 6, Regulation (EU) 2016/679",
  ])(
    "a comma separates independent provision and instrument clauses in %s",
    (text) => {
      expect(locateEuProvisionCitations(text)).toEqual([]);
    },
  );

  test.each([
    ["Article 6(1), point a, of Regulation (EU) 2016/679", "a", null],
    ["Art. 6 Abs. 1 Buchst. a der Verordnung (EU) 2016/679", "a", null],
    ["art. 6 ust. 1 lit. a rozporządzenia (UE) 2016/679", "a", null],
    ["Article 3 point 1 of Regulation (EU) 2016/679", null, "1"],
    ["art. 3 pkt 1 rozporządzenia (UE) 2016/679", null, "1"],
    ["článku 3 bodu 3 nariadenia (EÚ) 2018/1725", null, "3"],
    ["(EU) 2016/679 rendelet 6. cikk (1) bekezdésének a) pontja", "a", null],
  ])(
    "every printed supported sub-unit is represented in %s",
    (text, letter, point) => {
      const citations = locateEuProvisionCitations(text);
      expect(citations).toHaveLength(1);
      expect(citations.at(0)?.reference).toMatchObject({ letter, point });
      expect(citations.at(0)?.provisionSpan.end).toBeDefined();
    },
  );

  test.each([
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdésének a) pontjaival",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdésének 2. pontja",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdésének második albekezdése",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdés első mondata",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdés a) pontja első mondata",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdés első és második albekezdése",
    "(EU) 2016/679 rendelet 6. cikk I. melléklete",
    "(EU) 2016/679 rendelet 6. cikk melléklet 1",
    "(EU) 2016/679 rendelet 6. cikk recital 2",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezdésének a) pontja subparagraph 2",
  ])("an unparsed sub-unit stays typed and unbound in %s", (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuProvisionCitations(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "unsupported-path",
      }),
    );
  });

  test.each([
    "Commission Regulation (EEC) No 176/72",
    "Regulation (EEC) No 176/72 of the Commission",
    "nariadenia Európskeho parlamentu a Rady (EÚ) 2015/848",
    "rozporządzenia Rady (WE) nr 6/2002",
  ])("the instrument span includes every issuer word in %s", (text) => {
    for (const printed of [
      text,
      text.replaceAll(" ", "\u00a0"),
      text.replaceAll(" ", "\t"),
    ]) {
      const references = locateEuInstrumentReferences(printed);
      expect(references).toHaveLength(1);
      const reference = references.at(0);
      expect(reference?.start).toBe(0);
      expect(reference?.end).toBe(printed.length);
    }
  });

  test("ASCII and typographic apostrophes identify the same treaty", () => {
    for (const quote of ["’", "'"]) {
      expect(
        locateEuProvisionCitations(
          `article 267 du traité sur le fonctionnement de l${quote}Union européenne`,
        ).at(0)?.act.celex,
      ).toBe("12016E/TXT");
    }
  });
});

test.each([
  "čl. 2 nařízení Rady č. 21/2003 Sb.",
  "art. 2 rozporządzenia Rady 2016/679 Dz. U. 2016 poz. 679",
])(
  "explicit collection evidence remains distinct from EU issuer evidence in %s",
  (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuInstrumentReferences(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "contradictory-collection",
      }),
    );
  },
);

test.each([
  "C-415/11",
  "ECLI:EU:C:2016:679",
  "2 As 16/2019",
  "12/2019 Sb.",
  "nařízení vlády č. 361/2007 Sb.",
  "rozporządzenie Ministra Finansów nr 6/2002",
  "32/2003. (VIII. 22.) IM rendelet",
])("non-EU forms remain outside the EU instrument grammar in %s", (text) => {
  expect(locateEuInstrumentReferences(text)).toEqual([]);
  expect(locateEuProvisionCitations(text)).toEqual([]);
});

test("unit labels end before the designator starts", () => {
  expect(
    locateEuProvisionCitations("Article 6 pointa of Regulation (EU) 2016/679"),
  ).toEqual([]);
  expect(
    locateEuProvisionCitations("čl. 6 písm.a) nařízení (EU) 2016/679").at(0)
      ?.reference.letter,
  ).toBe("a");
});

describe("EU-qualified issuers and evidence ownership", () => {
  test.each([
    "art. 5 rozporządzenia nr 12/2014 Rady Ministrów",
    "art. 5 rozporządzenia nr 12/2014 Rady Miasta Krakowa",
    "čl. 5 nařízení č. 12/2014 Rady města Brna",
    "čl. 5 nariadenia č. 12/2014 Rady mesta Bratislavy",
    "art. 5 del regolamento n. 12/2014 del Consiglio comunale di Milano",
    "article 5 du règlement n. 12/2014 du Conseil d'État",
    "article 5 du règlement n. 12/2014 du Conseil d Etat",
    "Article 5 of Regulation 2019/12 of the Council of Ministers",
    "Article 2 of Regulation 12/2010 of the Council of York",
    "Artikel 2 der Verordnung Nr. 12/2014 des Rates der Gemeinde",
    "Tanács rendelet 12/2014",
    "Bizottság rendelet 12/2014",
    "rozporządzenia nr 12/2014 Komisji",
    "Commission Regulation 12/2010",
  ])("bare institution fragments remain typed unbound in %s", (text) => {
    expect(locateEuInstrumentReferences(text)).toEqual([]);
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuInstrumentReferences(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "missing-eu-evidence",
      }),
    );
  });

  test.each([
    "nařízení Rady Evropské unie č. 12/2010",
    "nariadenia Rady Európskej únie č. 12/2010",
    "rozporządzenia Rady Unii Europejskiej nr 12/2010",
    "Európai Bizottság rendelet 12/2010",
    "European Commission Regulation 12/2010",
    "Regulation 12/2010 of the Council of the European Union",
    "Regulation 12/2010 of the Council of the European Communities",
    "Directive of the European Parliament and of the Council 2005/29",
    "Verordnung des Rates der Europäischen Union Nr. 12/2010",
    "règlement du Conseil de l'Union européenne n. 12/2010",
    "regolamento del Consiglio dell'Unione europea n. 12/2010",
  ])("an issuer naming the EU supplies owned evidence in %s", (text) => {
    const references = locateEuInstrumentReferences(text);
    expect(references).toHaveLength(1);
    expect(references.at(0)?.evidence).toBe("eu-issuer");
    expect(references.at(0)?.start).toBe(0);
    expect(references.at(0)?.end).toBe(text.length);
  });

  test.each([
    "Regulation 12/2010 of the European Commission of York",
    "rozporządzenia nr 12/2010 Rady Unii Europejskiej Miasta Krakowa",
    "regolamento n. 12/2010 del Consiglio dell'Unione europea comunale",
  ])(
    "an extended national issuer phrase is not a closed EU issuer in %s",
    (text) => {
      expect(locateEuInstrumentReferences(text)).toEqual([]);
    },
  );

  test.each([
    "\nCommission ",
    "\nEuropean Commission ",
    " European Commission ",
    "\u2028European Commission ",
  ])(
    "issuer words before the next instrument do not belong to the first: %s",
    (between) => {
      const text = `Article 2 of Regulation 12/2010${between}Regulation (EU) 2016/679`;
      expect(locateEuProvisionCitations(text)).toEqual([]);
      expect(
        locateEuInstrumentReferences(text).map(({ act }) => act.celex),
      ).toEqual(["32016R0679"]);
      expect(inspectEuInstrumentReferences(text)).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "missing-eu-evidence",
          start: 13,
        }),
      );
    },
  );
});

describe("legacy numbering and complete article qualification", () => {
  test.each([
    ["Article 1 of Regulation (EC) No 2001/01", "32001R2001"],
    ["Article 1 of Regulation (EEC) No 1983/83", "31983R1983"],
    ["Article 1 of Regulation (EEC) No 1984/83", "31983R1984"],
    ["čl. 1 nařízení (EHS) č. 2001/01", "32001R2001"],
    ["čl. 1 nařízení (ES) č. 2001/01", "32001R2001"],
    ["Art. 1 Verordnung (EWG) Nr. 1983/83", "31983R1983"],
    ["art. 1 rozporządzenia (WE) nr 1984/83", "31983R1984"],
    ["Article 6 of Regulation(EU)2016/679", "32016R0679"],
    ["Article 6 of Regulation(EU)No2016/679", "32016R0679"],
  ])(
    "legacy marker and type evidence determine numbering in %s",
    (text, celex) => {
      expect(
        locateEuProvisionCitations(text).map(({ act }) => act.celex),
      ).toEqual([celex]);
    },
  );

  test.each([
    "6. cikk (1) bekezd a) pont 2016/679/EU rendelet",
    "6. cikk (1) bekezd. a) pont 2016/679/EU rendelet",
    "(EU) 2016/679 rendelet 6. cikk (1) bekezd",
  ])(
    "the abbreviated Hungarian paragraph remains a complete unit in %s",
    (text) => {
      expect(locateEuProvisionCitations(text)).toHaveLength(1);
      expect(locateEuProvisionCitations(text).at(0)?.reference.subsection).toBe(
        "1",
      );
    },
  );

  test.each([
    "second subparagraph of Article 6 GDPR",
    "paragraph 2 of Article 6 GDPR",
    "subparagraph (2) of Article 6 GDPR",
    "subparagraphs 2 and 3 of Article 6 GDPR",
    "paragraph II of Article 6 GDPR",
    "first sentence of Article 6 GDPR",
    "věty druhé čl. 6 GDPR",
    "Satz 2 in Artikel 6 GDPR",
    "second sentence in Article 6 GDPR",
    "zweiter Unterabsatz des Art. 6 GDPR",
    "druhého pododstavce čl. 6 GDPR",
    "deuxième alinéa de l'article 6 GDPR",
  ])("a preceding subdivision is not reduced to its article in %s", (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
    expect(inspectEuProvisionCitations(text)).toContainEqual(
      expect.objectContaining({
        status: "unbound",
        reason: "unsupported-path",
      }),
    );
  });
});

test("an explicitly named historical EU issuer supplies legacy era evidence", () => {
  expect(
    locateEuProvisionCitations(
      "Article 2 of Regulation 2016/99 of the Council of the European Communities",
    ).at(0)?.act.celex,
  ).toBe("31999R2016");
});

describe("pre-2015 year-first pairs", () => {
  const pairs = ["2014/12", "2013/10", "1999/14"] as const;
  test.each([...pairs, "2014/2010"])(
    "modern regulation %s remains ambiguous",
    (pair) => {
      const text = `Article 5 of Regulation (EU) ${pair}`;
      expect(locateEuProvisionCitations(text)).toEqual([]);
      expect(inspectEuProvisionCitations(text)).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "ambiguous-numbering",
        }),
      );
    },
  );
  test.each([...pairs, "2014/2010"])(
    "a number label cannot decide modern regulation %s",
    (pair) => {
      expect(
        inspectEuProvisionCitations(`Article 5 of Regulation (EU) No ${pair}`),
      ).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "ambiguous-numbering",
        }),
      );
    },
  );
  test.each([
    ["2014/12", "32012R2014"],
    ["2013/10", "32010R2013"],
    ["1999/14", "32014R1999"],
  ])("legacy evidence decides regulation %s", (pair, celex) => {
    expect(
      locateEuProvisionCitations(`Article 5 of Regulation (EC) No ${pair}`).at(
        0,
      )?.act.celex,
    ).toBe(celex);
  });
  test.each([
    ["2014/12", "32014L0012"],
    ["2013/10", "32013L0010"],
    ["1999/14", "31999L0014"],
  ])("the directive kind decides year-first order in %s", (pair, celex) => {
    for (const label of ["", "No "]) {
      expect(
        locateEuProvisionCitations(
          `Article 5 of Directive (EU) ${label}${pair}`,
        ).at(0)?.act.celex,
      ).toBe(celex);
    }
  });
  test.each(pairs)(
    "unsupported decision %s produces no regulation identity",
    (pair) => {
      expect(
        locateEuProvisionCitations(`Article 5 of Decision (EU) ${pair}`),
      ).toEqual([]);
    },
  );
});

describe("qualified aliases and preceding subunits", () => {
  test.each([
    "Charter of Fundamental Rights of the European Union",
    "Listiny základních práv Evropské unie",
    "Charty základných práv Európskej únie",
    "Karty Praw Podstawowych Unii Europejskiej",
    "Charta der Grundrechte der Europäischen Union",
    "Charte des droits fondamentaux de l'Union européenne",
    "Carta dei diritti fondamentali dell'Unione europea",
    "Európai Unió Alapjogi Chartája",
    "EU Charter of Fundamental Rights",
    "Charter of Fundamental Rights (EU)",
    "EU-GRCh",
    "GRCh (EU)",
  ])("the Charter evidence span includes EU qualification in %s", (title) => {
    const text = `Article 5 of ${title}`;
    const citation = locateEuProvisionCitations(text).at(0);
    expect(citation?.act.celex).toBe("12016P/TXT");
    expect(citation?.evidenceSpan).toEqual({ start: 13, end: text.length });
  });
  test.each([
    "Charter of Fundamental Rights",
    "Charter of Fundamental Rights and Basic Freedoms",
    "Charter of Fundamental Rights and Freedoms",
    "Listiny základních práv a svobod",
    "Listiny základných práv a slobôd",
    "Karty Praw Podstawowych",
    "Charta der Grundrechte",
    "Charte des droits fondamentaux",
    "GRCh",
    "EU Charter of Fundamental Rights and Basic Freedoms",
    "Charter of Fundamental Rights of the European Union and Basic Freedoms",
    "Listiny základních práv Evropské unie a svobod",
    "Charty základných práv Európskej únie a slobôd",
  ])("a national or unqualified Charter title does not bind in %s", (title) => {
    expect(locateEuProvisionCitations(`Article 5 of ${title}`)).toEqual([]);
  });
  test.each([
    "Article 6 GDPR Act",
    "Article 6 RODO Act",
    "Article 6 obecné nařízení o ochraně osobních údajů zákona",
    "Article 6 TEU Ratification Act",
    "Article 6 Treaty on European Union Act",
    "Article 6 TFEU Act",
    "Article 6 Treaty on the Functioning of the European Union Act",
    "UK GDPR 6. cikke",
    "UK-GDPR 6. cikke",
    "UK’s GDPR 6. cikke",
    "Article 6 GDPR (UK)",
    "Article 6 GDPR UK",
    "Article 6 GDPR-UK",
    "Article 6 GDPR-Act",
  ])("an alias is not a prefix of a different qualified work in %s", (text) => {
    expect(locateEuProvisionCitations(text)).toEqual([]);
  });
  test.each(["GDPR", "RODO"])(
    "bare closed acronym %s retains its identity",
    (alias) => {
      expect(
        locateEuProvisionCitations(`Article 6 ${alias}`).at(0)?.act.celex,
      ).toBe("32016R0679");
    },
  );
  const supportedUnits = [
    ...EU_PROVISION_PARAGRAPH_LABELS,
    ...EU_PROVISION_POINT_LABELS,
  ];
  test.each(supportedUnits)(
    "every supported subunit vocabulary item $example refuses a preposed path",
    ({ example }) => {
      expect(
        inspectEuProvisionCitations(`${example} (a) of Article 6 GDPR`),
      ).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "unsupported-path",
        }),
      );
    },
  );
  test.each([
    "letter (a) of Article 6 GDPR",
    "number (2) of Article 6 GDPR",
    "Unterabsatzes 2 des Artikels 6 GDPR",
    "punktu 2 Article 6 GDPR",
    "letter [a] of Article 6 GDPR",
    "letter a. of Article 6 GDPR",
    "Buchstabe a des Artikels 6 GDPR",
    "písmeno a článku 6 GDPR",
    "písm.a) čl. 6 GDPR",
    "odseku 2 článku 6 GDPR",
    "ustępu 2 Article 6 GDPR",
    "pontjának a 6. cikke GDPR",
    "lettera a dell'Article 6 GDPR",
    "phrase 2 de l'Article 6 GDPR",
    "clause (a) of Article 6 GDPR",
  ])(
    "a known unit before the article is not silently dropped in %s",
    (text) => {
      expect(inspectEuProvisionCitations(text)).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "unsupported-path",
        }),
      );
    },
  );
  test.each([
    "*",
    "a*",
    "(a + b)",
    "1, 2, 3 and 4 and 5 and 6",
    "[opaque-designator]",
  ])(
    "an unknown preposed designator %s cannot become a bare article",
    (value) => {
      expect(
        inspectEuProvisionCitations(`letter ${value} of Article 6 GDPR`),
      ).toContainEqual(
        expect.objectContaining({
          status: "unbound",
          reason: "unsupported-path",
        }),
      );
    },
  );
  test.each([
    [
      "V článku 16 ods. 1 ZFEÚ a v článku 8 ods. 1 Charty základných práv Európskej únie",
      "12016P/TXT",
      8,
      "1",
      null,
    ],
    [
      "art. 3 ust. 1, art. 4 ust. 1 i 2 oraz art. 6 ust. 1 Dyrektywy Rady 93/13/EWG",
      "31993L0013",
      6,
      "1",
      null,
    ],
    [
      "Artykuł 6 ust. 1 i art. 7 ust. 1 dyrektywy Rady 93/13/EWG",
      "31993L0013",
      7,
      "1",
      null,
    ],
    [
      "art. 14 ust. 1 lit. a) i art. 14 ust. 2 lit. b) rozporządzenia Rady (EWG) nr 1408/71",
      "31971R1408",
      14,
      "2",
      "b",
    ],
    [
      "6. cikk (1) bekezdés a) pontja és a 7. cikke GDPR",
      "32016R0679",
      7,
      null,
      null,
    ],
  ] as const)(
    "coordinated earlier articles own their units in %s",
    (text, celex, section, subsection, letter) => {
      expect(locateEuProvisionCitations(text)).toContainEqual(
        expect.objectContaining({
          act: expect.objectContaining({ celex }),
          reference: expect.objectContaining({ section, subsection, letter }),
        }),
      );
      expect(
        inspectEuProvisionCitations(text).filter(
          (entry) =>
            entry.status === "unbound" && entry.reason === "unsupported-path",
        ),
      ).toEqual([]);
    },
  );
  test.each([
    "See Article 5. Letter i Article 6 GDPR",
    "Article 5 letter i Article 6 GDPR",
    "Article 5 and letter (a) of Article 6 GDPR",
    "second subparagraph of Article 5 and Article 6 GDPR",
    "Article 4 and letter (a) of Article 5 and Article 6 GDPR",
  ])(
    "a designator or preposed qualifier is not an article coordinator in %s",
    (text) => {
      expect(locateEuProvisionCitations(text)).toEqual([]);
    },
  );
  test("unit words in a completed preceding sentence are not qualifiers", () => {
    expect(
      locateEuProvisionCitations("The letter was posted. Article 6 GDPR"),
    ).toHaveLength(1);
    expect(
      locateEuProvisionCitations(
        "The letter was posted. By virtue of Article 6 GDPR",
      ),
    ).toHaveLength(1);
  });
});
