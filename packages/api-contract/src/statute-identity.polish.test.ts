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

  test("several positions of one year are several acts", () => {
    expect(
      readPolishGazetteCitations("Dz. U. z 2024 r. poz. 1061, 1237 i 1907").map(
        ({ position }) => position,
      ),
    ).toEqual([1061, 1237, 1907]);
  });

  test("a year after a position is not another position", () => {
    expect(
      readPolishGazetteCitations("Dz. U. z 2023 r. poz. 1610, 2024 r. poz. 5"),
    ).toEqual([{ gazette: "DU", year: 2023, position: 1610 }]);
  });
});

describe("codes", () => {
  test.each(Object.values(POLISH_CODES))(
    "$label is read by its title and its initials",
    ({ act, initials, label }) => {
      const spellings =
        initials === null
          ? [label]
          : [
              label,
              initials,
              initials.toUpperCase(),
              [...initials].map((letter) => `${letter}.`).join(""),
              [...initials].map((letter) => `${letter}.`).join(" "),
            ];
      for (const spelling of spellings) {
        expect({
          spelling,
          mentions: readPolishActMentions(`zob. ${spelling}`),
        }).toEqual({ spelling, mentions: [{ act, label }] });
      }
    },
  );

  test.each([
    "k.k.s.",
    "k.k.w.",
    "kks",
    "Kodeks karny skarbowy",
    "kodeksu karnego wykonawczego",
    "Kc",
  ])("%s names none of them", (text) => {
    expect(readPolishActMentions(text)).toEqual([]);
  });
});

describe("the article an entry names", () => {
  test("a raised index never joins the number it is raised over", () => {
    const digits = "⁰¹²³⁴⁵⁶⁷⁸⁹";
    assertProperty(
      "polish raised article index",
      fc.property(
        fc.integer({ min: 1, max: 1999 }),
        fc.integer({ min: 1, max: 99 }),
        fc.constantFrom("", "a", "zb"),
        (number, index, suffix) => {
          const printed = String(index).replace(/\d/gu, (digit) =>
            digits.charAt(Number(digit)),
          );
          const expected = `Art. ${String(number)}${printed}${suffix}`;
          for (const typed of [
            printed,
            `^${String(index)}`,
            `[${String(index)}]`,
          ]) {
            expect(
              readPolishArticle(`art. ${String(number)}${typed}${suffix} k.c.`),
            ).toBe(expected);
          }
          expect(expected).not.toBe(
            readPolishArticle(
              `art. ${String(number)}${String(index)}${suffix} k.c.`,
            ),
          );
        },
      ),
    );
  });
});
