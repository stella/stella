import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  isPolishActWorkEli,
  POLISH_CODES,
  POLISH_GAZETTE_SEGMENTS,
  type PolishAct,
  polishActCitation,
  polishActWorkEli,
  readPolishActAddress,
  readPolishActMentions,
  readPolishArticle,
  readPolishGazetteCitations,
} from "./statute-identity";

const actArb: fc.Arbitrary<PolishAct> = fc.record({
  gazette: fc.constantFrom(...POLISH_GAZETTE_SEGMENTS),
  year: fc.integer({ min: 1918, max: 2100 }),
  // Positions pass 2000 every year, so many read as a year themselves.
  position: fc.oneof(
    fc.integer({ min: 1, max: 99_999 }),
    fc.integer({ min: 1918, max: 2100 }),
  ),
});

describe("the stored Work identifier", () => {
  test.each([
    [
      "https://eli.gov.pl/eli/DU/1964/93",
      { gazette: "DU", year: 1964, position: 93 },
    ],
    [
      "https://eli.gov.pl/eli/DU/2024/1061",
      { gazette: "DU", year: 2024, position: 1061 },
    ],
    [
      "https://eli.gov.pl/eli/MP/2005/1219",
      { gazette: "MP", year: 2005, position: 1219 },
    ],
  ] as const)("%s names one act and is minted from it", (eli, act) => {
    expect(readPolishActAddress(eli)).toEqual(act);
    expect(polishActWorkEli(act)).toBe(eli);
  });

  test("every spelling of an act's address reads back to it", () => {
    const spellings = [
      polishActWorkEli,
      (act: PolishAct) => `${polishActWorkEli(act)}/`,
      (act: PolishAct) => polishActWorkEli(act).toLowerCase(),
      (act: PolishAct) => polishActWorkEli(act).replace("https://", ""),
      (act: PolishAct) => new URL(polishActWorkEli(act)).pathname,
      (act: PolishAct) => new URL(polishActWorkEli(act)).pathname.slice(1),
      ({ gazette, year, position }: PolishAct) =>
        ` ${gazette}/${String(year)}/${String(position)} `,
    ] as const;
    assertProperty(
      "polish act address round trip",
      fc.property(actArb, fc.constantFrom(...spellings), (act, spell) => {
        expect(readPolishActAddress(spell(act))).toEqual(act);
        expect(isPolishActWorkEli(polishActWorkEli(act))).toBe(true);
      }),
    );
  });

  test.each([
    "https://eli.gov.pl/eli/DU/1964/93/ogl",
    "https://eli.gov.pl/eli/DU/93/1964",
    "https://eli.gov.pl/eli/DU/1964/093",
    "https://example.org/eli/DU/1964/93",
    "https://eli.gov.pl/eli/WDU/1964/93",
    "/eli/cz/sb/2012/89",
    "",
  ])("%p names no act", (text) => {
    expect(readPolishActAddress(text)).toBeNull();
  });

  test("another spelling is read but is not the stored identifier", () => {
    expect(isPolishActWorkEli("/eli/DU/1964/93")).toBe(false);
    expect(isPolishActWorkEli("https://eli.gov.pl/eli/du/1964/93")).toBe(false);
  });
});

describe("gazette citations", () => {
  test("every printed form of a position reads back to its act", () => {
    const forms = [
      polishActCitation,
      ({ gazette, year, position }: PolishAct) =>
        `${gazette === "DU" ? "Dz.U." : "M. P."} ${String(year)} poz. ${String(position)}`,
      ({ gazette, year, position }: PolishAct) =>
        `${gazette === "DU" ? "Dz. U." : "M.P."} z ${String(year)}\u00a0r. Nr 16, poz. ${String(position)} ze zm.`,
      ({ gazette, year, position }: PolishAct) =>
        `${gazette === "DU" ? "Dz.U." : "M.P."}${String(year)}.${String(position)} t.j.`,
      ({ gazette, year, position }: PolishAct) =>
        `${gazette === "DU" ? "Dz.U." : "M.P."}${String(year)}.16.${String(position)}`,
    ] as const;
    assertProperty(
      "polish gazette citation round trip",
      fc.property(actArb, fc.constantFrom(...forms), (act, print) => {
        expect(readPolishGazetteCitations(`ustawa (${print(act)})`)).toEqual([
          act,
        ]);
      }),
    );
  });

  test("a list names every position, whatever separates or closes it", () => {
    const separators = [
      ", ",
      ",",
      " i ",
      " oraz ",
      ", oraz ",
      " lub ",
      "; ",
      " i poz. ",
      ", poz. ",
      " i Nr 17, poz. ",
      "–",
    ] as const;
    const heads = ["Dz.U. z 2024 r. poz. ", "Dz. U. 2024 poz. ", "Dz.U.2024."];
    const closings = ["", ".", ",", ";", ")", ").", "?", ". Dalej", " ze zm."];
    assertProperty(
      "polish gazette position list",
      fc.property(
        fc.constantFrom(...heads),
        fc.uniqueArray(fc.integer({ min: 1, max: 99_999 }), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.array(fc.constantFrom(...separators), {
          minLength: 5,
          maxLength: 5,
        }),
        fc.constantFrom(...closings),
        (head, positions, between, closing) => {
          const list = positions
            .map((position, index) =>
              index === 0
                ? String(position)
                : `${between[index - 1] ?? ""}${String(position)}`,
            )
            .join("");
          expect(
            readPolishGazetteCitations(`${head}${list}${closing}`).map(
              ({ year, position }) => [year, position],
            ),
          ).toEqual(positions.map((position) => [2024, position]));
        },
      ),
    );
  });

  test("a further year names a further act, and a bare year names none", () => {
    const read = (text: string) =>
      readPolishGazetteCitations(text).map(({ year, position }) => [
        year,
        position,
      ]);
    for (const text of [
      "Dz. U. z 2023 r. poz. 1610, 2024 r. poz. 5",
      "Dz. U. z 2023 r. poz. 1610 oraz z 2024 r. poz. 5.",
      "Dz. U. z 2023 r. Nr 3, poz. 1610, z 2024 r. Nr 1, poz. 5",
    ]) {
      expect(read(text)).toEqual([
        [2023, 1610],
        [2024, 5],
      ]);
    }
    expect(read("Dz. U. z 2023 r. poz. 1610, 2024 r.")).toEqual([[2023, 1610]]);
  });
});

describe("codes", () => {
  // Written out from the acts' own gazette citations, not from the table.
  const CODES = [
    ["Kodeks cywilny", "k.c.", "Dz.U. 1964 poz. 93"],
    ["Kodeks postępowania cywilnego", "k.p.c.", "Dz.U. 1964 poz. 296"],
    ["Kodeks karny", "k.k.", "Dz.U. 1997 poz. 553"],
    ["Kodeks postępowania karnego", "k.p.k.", "Dz.U. 1997 poz. 555"],
    ["Kodeks pracy", "k.p.", "Dz.U. 1974 poz. 141"],
    ["Kodeks spółek handlowych", "k.s.h.", "Dz.U. 2000 poz. 1037"],
    ["Kodeks postępowania administracyjnego", "k.p.a.", "Dz.U. 1960 poz. 168"],
    ["Kodeks rodzinny i opiekuńczy", "k.r.o.", "Dz.U. 1964 poz. 59"],
    ["Konstytucja RP", null, "Dz.U. 1997 poz. 483"],
  ] as const;
  const citationsOf = (text: string) =>
    readPolishActMentions(text).map(
      ({ act }) => `Dz.U. ${String(act.year)} poz. ${String(act.position)}`,
    );

  test("the table holds these codes and no others", () => {
    expect(
      Object.values(POLISH_CODES)
        .map(({ label }) => label)
        .toSorted(),
    ).toEqual(CODES.map(([label]) => label).toSorted());
  });

  test.each(CODES)("%s (%s) is %s", (title, initials, citation) => {
    expect(citationsOf(`zob. ${title}`)).toEqual([citation]);
    if (initials === null) {
      return;
    }
    const bare = initials.replaceAll(".", "");
    for (const spelling of [
      initials,
      initials.replaceAll(".", ". ").trim(),
      bare,
    ].flatMap((form) => [form, form.toUpperCase()])) {
      for (const text of [
        spelling,
        ` ${spelling} `,
        `art. 5 ${spelling}`,
        `na podstawie art.  22[1] § 1 pkt 2 lit. a ${spelling} i dalej`,
        `§ 2 ${spelling}`,
      ]) {
        expect({ text, citations: citationsOf(text) }).toEqual({
          text,
          citations: [citation],
        });
      }
    }
  });

  test.each([
    "100 KČ",
    "100 Kč",
    "cena 100 KC",
    "500 kpa",
    "500 kPa",
    "art. 5 dotyczy 500 kpa",
    "zob. k.c.",
    "k. k. c.",
    "art. 5 k. k. c.",
    "k.k.s.",
    "art. 5 k. k. s.",
    "art. 5 k.k.w.",
    "kks",
    "art. 5 kks",
    "Kodeks karny skarbowy",
    "kodeksu karnego wykonawczego",
  ])("%s names none of them", (text) => {
    expect(readPolishActMentions(text)).toEqual([]);
  });

  test("codes listed after one provision are all named", () => {
    expect(citationsOf("art. 5 k.c. i k.p.c.")).toEqual([
      "Dz.U. 1964 poz. 93",
      "Dz.U. 1964 poz. 296",
    ]);
    // The second code is not in the table, so neither is picked for both.
    expect(citationsOf("art. 5 k.k. i k.k.s.")).toEqual([]);
  });
});

describe("the article an entry names", () => {
  test("a raised index never joins the number it is raised over", () => {
    const PRINTED = { 1: "¹", 2: "²", 3: "³", 4: "⁴", 10: "¹⁰", 27: "²⁷" };
    assertProperty(
      "polish raised article index",
      fc.property(
        fc.integer({ min: 1, max: 1999 }),
        fc.constantFrom(...Object.entries(PRINTED)),
        fc.constantFrom("", "a", "zb"),
        fc.constantFrom(" ", "  ", "\u00a0 ", ""),
        (number, [index, printed], suffix, gap) => {
          const expected = `Art. ${String(number)}${printed}${suffix}`;
          for (const typed of [printed, `^${index}`, `[${index}]`]) {
            expect(
              readPolishArticle(
                `art.${gap}${String(number)}${typed}${suffix} k.c.`,
              ),
            ).toBe(expected);
          }
          expect(
            readPolishArticle(`art. ${String(number)}${index}${suffix} k.c.`),
          ).toBe(`Art. ${String(number)}${index}${suffix}`);
        },
      ),
    );
  });
});
