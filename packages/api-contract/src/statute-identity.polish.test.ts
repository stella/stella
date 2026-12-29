import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  isPolishActWorkEli,
  POLISH_CODES,
  POLISH_GAZETTE_SEGMENTS,
  type PolishAct,
  polishActCitation,
  type PolishActReading,
  polishActWorkEli,
  readPolishActAddress,
  readPolishActs,
  readPolishArticle,
} from "./statute-identity";

/** Every act a reading holds, whether or not it selects one. */
const mentionsOf = (reading: PolishActReading) => {
  switch (reading.type) {
    case "none":
      return [];
    case "one":
      return [reading.mention];
    case "several":
    case "unread":
      return reading.mentions;
    default:
      reading satisfies never;
      throw new TypeError("Unhandled Polish act reading");
  }
};
const actsOf = (text: string) =>
  mentionsOf(readPolishActs(text)).map(({ act }) => act);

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

  test("every spelling of an act's address reads back to it", async () => {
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
    await assertProperty(
      "every spelling of an act's address reads back to it",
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
  test("every printed form of a position reads back to its act", async () => {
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
    await assertProperty(
      "every printed form of a position reads back to its act",
      fc.property(actArb, fc.constantFrom(...forms), (act, print) => {
        expect(readPolishActs(`ustawa (${print(act)})`)).toEqual({
          type: "one",
          mention: { act, label: null, namedBy: ["gazette"] },
        });
      }),
    );
  });

  test("a list names every position, whatever separates or closes it", async () => {
    const separators = [
      ", ",
      ",",
      " i ",
      " oraz ",
      ", oraz ",
      " lub ",
      "; ",
      " i poz. ",
      " i Nr 17, poz. ",
      "–",
    ] as const;
    const heads = ["Dz.U. z 2024 r. poz. ", "Dz. U. 2024 poz. ", "Dz.U.2024."];
    const closings = ["", ".", ",", ";", ")", ").", "?", ". Dalej", " ze zm."];
    await assertProperty(
      "a list names every position, whatever separates or closes it",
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
            actsOf(`${head}${list}${closing}`).map(({ year, position }) => [
              year,
              position,
            ]),
          ).toEqual(positions.map((position) => [2024, position]));
        },
      ),
    );
  });

  test.each([
    ["Dz.U. 2024 poz. 725 – 2 pozwolenia na budowę", "unread", "DU/2024/725"],
    [
      "Prawo budowlane, Dz.U. 2024 poz. 725 – 2 pozwolenia na budowę",
      "unread",
      "DU/2024/725",
    ],
    ["Dz. U. z 2020 r. poz. 100, 202 poz. 50", "unread", "DU/2020/100"],
    ["Dz. U. z 2010 r. Nr 10, poz. 50, 123 poz. 45", "unread", "DU/2010/50"],
    [
      "Dz. U. z 2010 r. Nr 10, poz. 50, 123 nr. 5, poz. 45",
      "unread",
      "DU/2010/50",
    ],
    [
      "Dz. U. z 2004 r. Nr 54, poz. 535, Nr 96, poz. 959, 960, Nr 173, poz. 1808",
      "several",
      "DU/2004/535 DU/2004/959 DU/2004/960 DU/2004/1808",
    ],
    [
      "Dz.U. 2008 Nr 3, poz. 1, 1237, Nr 8, poz. 56",
      "several",
      "DU/2008/1 DU/2008/1237 DU/2008/56",
    ],
    [
      "M.P. z 1999 r. Nr 1, poz. 8, Nr 2, poz. 99, Nr 3, poz. 123",
      "several",
      "MP/1999/8 MP/1999/99 MP/1999/123",
    ],
    [
      "Dz.U. z 2024 r. poz. 1061 i 1237, poz. 1717",
      "several",
      "DU/2024/1061 DU/2024/1237 DU/2024/1717",
    ],
    ["Dz.U. z 2024 r. poz. 1061 i 2019, poz. 1717", "unread", "DU/2024/1061"],
    [
      "Dz.U. z 2018 r. poz. 1000 oraz 2019, poz. 1061",
      "unread",
      "DU/2018/1000",
    ],
    ["Dz.U. 2018, poz. 1, 2, 1918, poz. 3", "unread", "DU/2018/1 DU/2018/2"],
    ["M.P. 2020 poz. 7; 2100, poz. 8", "unread", "MP/2020/7"],
    ["Dz.U.2020.7–1999,poz.8", "unread", "DU/2020/7"],
    [
      "Dz.U. 2020 poz. 7, poz. 2019, poz. 8",
      "several",
      "DU/2020/7 DU/2020/2019 DU/2020/8",
    ],
    [
      "Dz.U. 2020 poz. 7, poz. 1237, poz. 8",
      "several",
      "DU/2020/7 DU/2020/1237 DU/2020/8",
    ],
    [
      "M.P. 2020 poz. 9, 1917, poz. 10 z późn. zm.",
      "several",
      "MP/2020/9 MP/2020/1917 MP/2020/10",
    ],
    [
      "Dz.U. 2020 poz. 9, 2101, poz. 12345",
      "several",
      "DU/2020/9 DU/2020/2101 DU/2020/12345",
    ],
    [
      "Dz.U. 2020 poz. 9, 12345, poz. 10",
      "several",
      "DU/2020/9 DU/2020/12345 DU/2020/10",
    ],
    [
      "Dz.U. 2020 poz. 9, 2019 z późn. zm.",
      "several",
      "DU/2020/9 DU/2020/2019",
    ],
    [
      "Dz.U. 2018 poz. 9, 2019 poz. 10, 11",
      "several",
      "DU/2018/9 DU/2019/10 DU/2019/11",
    ],
    [
      "Dz.U. 2018 poz. 9, z 2019, poz. 10, 2020 r., poz. 11",
      "several",
      "DU/2018/9 DU/2019/10 DU/2020/11",
    ],
    [
      "Dz.U. 2000 poz. 1, 2001 Nr 2, poz. 3, Nr 4, poz. 5",
      "several",
      "DU/2000/1 DU/2001/3 DU/2001/5",
    ],
    ["M.P. 2000 poz. 1, 2001, Nr 2, poz. 3", "several", "MP/2000/1 MP/2001/3"],
    ["Dz.U. 2000 poz. 1, 1237, poz. 4/2", "unread", "DU/2000/1 DU/2000/1237"],
    ["Dz.U. 2000 poz. 1, 2019, poz. 4/2", "unread", "DU/2000/1"],
    ["Dz.U. 2000 poz. 1, 1237, poz.", "unread", "DU/2000/1 DU/2000/1237"],
    ["Dz.U. 2000 poz. 1, 1237 poza tym", "unread", "DU/2000/1"],
    ["Dz.U. 2000 poz. 1, 2019, poza tym", "unread", "DU/2000/1 DU/2000/2019"],
    ["Dz.U. 2000 poz. 1, 2019", "several", "DU/2000/1 DU/2000/2019"],
  ])(
    "%s names the listed acts up to the first uncertainty",
    (text, type, paths) => {
      const reading = readPolishActs(text);
      expect(type).toBe(reading.type);
      expect(
        mentionsOf(reading).map(({ act }) => polishActWorkEli(act)),
      ).toEqual(
        paths.split(" ").map((path) => `https://eli.gov.pl/eli/${path}`),
      );
    },
  );

  test("every text keeps the acts named by main up to ambiguity and adds only numbers directly followed by “, poz.” or “, Nr”", async () => {
    const year = fc.integer({ min: 1918, max: 2100 });
    const outside = fc.oneof(
      fc.integer({ min: 1, max: 1917 }),
      fc.integer({ min: 2101, max: 99_999 }),
    );
    const position = fc.oneof(year, outside);
    const item = fc.oneof(
      fc
        .tuple(fc.constantFrom("poz. ", "Nr 17, poz. "), position)
        .map(([prefix, n]) => ({
          text: prefix + String(n),
          positions: [n],
        })),
      outside.map((n) => ({ text: String(n), positions: [n] })),
      fc
        .tuple(
          outside,
          fc.constantFrom(", poz. ", ",POZ", ", Nr 2, poz. ", ",nr2,poz."),
          position,
        )
        .map(([a, marker, b]) => ({
          text: String(a) + marker + String(b),
          positions: [a, b],
        })),
      fc.tuple(year, position).map(([a, b]) => ({
        text: `${String(a)}, poz. ${String(b)}`,
        positions: [a, b],
        ambiguous: true,
      })),
      fc
        .tuple(
          year,
          fc.constantFrom(" poz. ", " r. poz. ", " Nr 3, poz. "),
          position,
        )
        .map(([y, marker, n]) => ({
          text: String(y) + marker + String(n),
          year: y,
          positions: [n],
        })),
    );
    await assertProperty(
      "every text keeps the acts named by main up to ambiguity and adds only numbers directly followed by “, poz.” or “, Nr”",
      fc.property(
        actArb,
        fc.array(
          fc.tuple(
            fc.constantFrom(", ", "; ", " i ", " oraz ", ", albo ", "–"),
            item,
          ),
          { minLength: 1, maxLength: 4 },
        ),
        outside,
        fc.constantFrom(
          { suffix: "", namesCount: true },
          { suffix: " § 5", namesCount: true },
          { suffix: " pozwolenia na budowę", namesCount: false },
          { suffix: " poza tym", namesCount: false },
          { suffix: " poz. 50", namesCount: false },
          { suffix: " nr. 5, poz. 45", namesCount: false },
          { suffix: " r.", namesCount: false },
        ),
        (first, rest, count, { suffix, namesCount }) => {
          let text = polishActCitation(first);
          let current = first.year;
          const expected = new Map([[polishActWorkEli(first), first]]);
          let stopped = false;
          for (const [join, part] of rest) {
            text += join + part.text;
            if ("ambiguous" in part) {
              stopped = true;
            }
            if (stopped) {
              continue;
            }
            if ("year" in part) {
              current = part.year;
            }
            for (const n of part.positions) {
              const act = {
                gazette: first.gazette,
                year: current,
                position: n,
              };
              expected.set(polishActWorkEli(act), act);
            }
          }
          text += ` – ${String(count)}${suffix}`;
          if (!stopped && namesCount) {
            const act = {
              gazette: first.gazette,
              year: current,
              position: count,
            };
            expected.set(polishActWorkEli(act), act);
          }
          const reading = readPolishActs(text);
          const complete = expected.size === 1 ? "one" : "several";
          expect(reading.type).toBe(
            stopped || !namesCount ? "unread" : complete,
          );
          expect(mentionsOf(reading).map(({ act }) => act)).toEqual([
            ...expected.values(),
          ]);
        },
      ),
    );
  });

  test("a further year names a further act, and a bare year is left unread", () => {
    const read = (text: string) =>
      actsOf(text).map(({ year, position }) => [year, position]);
    for (const text of [
      "Dz. U. z 2023 r. poz. 1610, 2024 r. poz. 5",
      "Dz.U. 2023 poz. 1610, 2024 poz. 5",
      "Dz.U. 2023 poz. 1610 oraz z 2024 poz. 5",
      "Dz. U. z 2023 r. poz. 1610 oraz z 2024 r. poz. 5.",
      "Dz. U. z 2023 r. Nr 3, poz. 1610, z 2024 r. Nr 1, poz. 5",
    ]) {
      expect(read(text)).toEqual([
        [2023, 1610],
        [2024, 5],
      ]);
    }
    expect(readPolishActs("Dz. U. z 2023 r. poz. 1610, 2024 r.").type).toBe(
      "unread",
    );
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
    actsOf(text).map(
      (act) => `Dz.U. ${String(act.year)} poz. ${String(act.position)}`,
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
    expect(readPolishActs(text)).toEqual({ type: "none" });
  });

  test("codes listed after one provision are all named", () => {
    expect(citationsOf("art. 5 k.c. i k.p.c.")).toEqual([
      "Dz.U. 1964 poz. 93",
      "Dz.U. 1964 poz. 296",
    ]);
    // The second code is not in the table, so the first is not the only act.
    expect(readPolishActs("art. 5 k.k. i k.k.s.").type).toBe("unread");
  });
});

const POLISH_LETTERS = "aąbcćdeęfghijklłmnńoóprsśtuwyzźż".split("");

describe("an act is selected only when all of the text is accounted for", () => {
  type Reference = {
    eli: string;
    /** The act's number in the gazette; null when a code names the act. */
    position: number | null;
    texts: readonly string[];
  };

  const gazetteReference = fc
    .tuple(
      fc.integer({ min: 1918, max: 2100 }),
      fc.integer({ min: 1, max: 9999 }),
    )
    .map(([year, position]): Reference => {
      const at = String(year);
      const n = String(position);
      return {
        eli: `https://eli.gov.pl/eli/DU/${at}/${n}`,
        position,
        texts: [
          `Dz. U. z ${at} r. poz. ${n}`,
          `Dz.U. ${at} poz. ${n}`,
          `Dz. U. z ${at} r. Nr 16, poz. ${n}`,
          `Dz.U.${at}.${n}`,
          `(Dz. U. z ${at} r. poz. ${n} z późn. zm.)`,
          `na podstawie ustawy (t.j. Dz. U. z ${at} r. poz. ${n} ze zm.)`,
          `ustawa z dnia 7 lipca ${at} r. - Prawo budowlane (Dz. U. z ${at} r. poz. ${n})`,
          `art. 5 ust. 2 Dz.U. ${at} poz. ${n}`,
        ],
      };
    });
  const codeReference = fc
    .tuple(
      fc.constantFrom(
        ["k.c.", "Kodeks cywilny", "DU/1964/93"] as const,
        ["k.p.c.", "Kodeks postępowania cywilnego", "DU/1964/296"] as const,
        ["KSH", "Kodeks spółek handlowych", "DU/2000/1037"] as const,
        ["k. p.", "Kodeks pracy", "DU/1974/141"] as const,
      ),
      fc.integer({ min: 1, max: 1999 }),
    )
    .map(([[initials, title, path], article]): Reference => {
      const n = String(article);
      return {
        eli: `https://eli.gov.pl/eli/${path}`,
        position: null,
        texts: [
          `art. ${n} ${initials}`,
          `${initials} art. ${n}`,
          `art. ${n} § 1 pkt 2 ${initials}`,
          `§ ${n} ${initials}`,
          title,
          `art. ${n} ${title}`,
        ],
      };
    });
  // What a list drops from its second reference on.
  const shortened = (text: string): readonly string[] => [
    text,
    text.replace(/^(?:art\. |§ )/u, ""),
    text.replace(/^Dz\. ?U\. ?/u, ""),
    text.replace(/^Dz\. ?U\. ?(?:z )?/u, "").replace(" r.", ""),
    text.replace(/^Dz\. ?U\. ?(?:z )?/u, "").replace(/ poz\./u, ""),
    text.replace(/^Dz\. ?U\..*poz\. /u, "poz. "),
    text.replace(/^Dz\. ?U\..*poz\. /u, ""),
  ];
  /** The last two forms: "poz. 6" and "6". */
  const POSITION_FORM = 5;
  const BARE_NUMBER_FORM = 6;
  const referenceArb = fc
    .oneof(gazetteReference, codeReference)
    .chain(({ eli, position, texts }) =>
      fc.record({
        eli: fc.constant(eli),
        position: fc.constant(position),
        text: fc.constantFrom(...texts),
        form: fc.nat({ max: 6 }),
      }),
    );

  test("one well-formed reference selects its act", async () => {
    await assertProperty(
      "one well-formed reference selects its act",
      fc.property(
        referenceArb,
        fc.constantFrom("", ".", ","),
        ({ eli, text }, closing) => {
          const reading = readPolishActs(`${text}${closing}`);
          expect({
            text,
            selected:
              reading.type === "one"
                ? polishActWorkEli(reading.mention.act)
                : reading.type,
          }).toEqual({ text, selected: eli });
        },
      ),
    );
  });

  test("a word beside a reference never leaves an act selected", async () => {
    // The neutral words, and the initials that name an act themselves.
    const READ_WORDS = new Set(
      "i oraz lub albo ustawa ustawy kc kpc kk kpk kp ksh kpa kro".split(" "),
    );
    const wordArb = fc
      .oneof(
        fc.constantFrom(
          "nie",
          "projekt",
          "zmiana",
          "uchylony",
          "dawny",
          "wprowadzające",
          "wykonawczy",
          "skarbowy",
          "ustawie",
          "rozporządzenie",
        ),
        fc
          .array(fc.constantFrom(...POLISH_LETTERS), {
            minLength: 1,
            maxLength: 12,
          })
          .map((letters) => letters.join("")),
      )
      .filter((word) => !READ_WORDS.has(word));
    await assertProperty(
      "a word beside a reference never leaves an act selected",
      fc.property(
        referenceArb,
        wordArb,
        fc.constantFrom(" ", ", ", " - ", " ("),
        fc.boolean(),
        ({ text }, word, gap, isBefore) => {
          const entry = isBefore
            ? `${word}${gap}${text}`
            : `${text}${gap}${word}`;
          expect({ entry, type: readPolishActs(entry).type }).not.toEqual({
            entry,
            type: "one",
          });
        },
      ),
    );
  });

  // Dates and positions written out from the acts' gazette entries.
  test.each([
    ["Ustawa z dnia 23 kwietnia 1964 r. – Kodeks cywilny", "DU/1964/93"],
    ["art. 5 zdanie pierwsze k.c.", "DU/1964/93"],
    ["art. 5 zdanie piąte Kodeks cywilny", "DU/1964/93"],
    [
      "art. 367 ustawy z dnia 17 listopada 1964 r. - Kodeks postępowania cywilnego",
      "DU/1964/296",
    ],
    ["Ustawa z dnia 6 czerwca 1997 r. – Kodeks karny", "DU/1997/553"],
    [
      "ustawy z dnia 6 czerwca 1997 r. Kodeks postępowania karnego",
      "DU/1997/555",
    ],
    ["Ustawa z dnia 26 czerwca 1974 r. Kodeks pracy", "DU/1974/141"],
    [
      "ustawa z dnia 15 września 2000 r. - Kodeks spółek handlowych",
      "DU/2000/1037",
    ],
    [
      "ustawa z 14 czerwca 1960 r. - Kodeks postępowania administracyjnego",
      "DU/1960/168",
    ],
    [
      "ustawa z dnia 25 lutego 1964 r. - Kodeks rodzinny i opiekuńczy (Dz. U. Nr 9, poz. 59)",
      null,
    ],
    [
      "ustawa z dnia 25 lutego 1964 r. - Kodeks rodzinny i opiekuńczy",
      "DU/1964/59",
    ],
    [
      "Konstytucja Rzeczypospolitej Polskiej z dnia 2 kwietnia 1997 r. (Dz. U. z 1997 r. Nr 78, poz. 483)",
      "DU/1997/483",
    ],
    [
      "art. 28 ust. 1 ustawy z dnia 7 lipca 1994 r. - Prawo budowlane (t.j. Dz. U. z 1994 r. Nr 89, poz. 414 ze zm.)",
      "DU/1994/414",
    ],
    [
      "ustawa z dnia 29 sierpnia 1997 r. o ochronie danych osobowych (Dz. U. Nr 133, poz. 883)",
      null,
    ],
    [
      "art. 5 pzp i ustawa z dnia 7 lipca 1994 r. - Prawo budowlane (Dz. U. z 1994 r. poz. 414)",
      null,
    ],
    [
      "ustawa z dnia 4 lutego 1994 r. o prawie autorskim i prawach pokrewnych (Dz. U. z 1994 r. Nr 24, poz. 83)",
      null,
    ],
    [
      "ustawa z dnia 29 września 1994 r. o rachunkowości (Dz. U. z 1994 r. Nr 121, poz. 591)",
      "DU/1994/591",
    ],
    [
      "ustawa z dnia 7 lipca 1917 r. - Prawo budowlane (Dz. U. z 1994 r. poz. 414)",
      "DU/1994/414",
    ],
    [
      "ustawa z dnia 7 lipca 1994 r. - Prawo budowlane (Dz. U. z 1964 r. Nr 16, poz. 93)",
      null,
    ],
    // Earlier acts of the same title, and acts about a code.
    [
      "ustawa z dnia 19 kwietnia 1969 r. - Kodeks karny (Dz. U. z 1997 r. Nr 88, poz. 553)",
      null,
    ],
    [
      "ustawa z dnia 23 kwietnia 1964 r. - Przepisy wprowadzające Kodeks cywilny (Dz. U. z 1964 r. Nr 16, poz. 94)",
      null,
    ],
    ["Ustawa z dnia 19 kwietnia 1969 r. – Kodeks karny", null],
    ["Ustawa z dnia 19 kwietnia 1969 r. – Kodeks postępowania karnego", null],
    ["Kodeks karny z dnia 19 kwietnia 1969 r.", null],
    ["Kodeks karny z 1969 r.", null],
    ["Konstytucja RP z dnia 17 marca 1921 r.", null],
    ["Przepisy wprowadzające Kodeks cywilny", null],
    ["ustawa o zmianie ustawy - Kodeks cywilny", null],
  ])("%s selects %p", (text, path) => {
    const reading = readPolishActs(text);
    expect(
      reading.type === "one" ? polishActWorkEli(reading.mention.act) : null,
    ).toBe(path === null ? null : `https://eli.gov.pl/eli/${path}`);
  });

  test("a dated title never hides a second act", async () => {
    await assertProperty(
      "a dated title never hides a second act",
      fc.property(
        fc.constantFrom(
          " i ",
          " oraz ",
          " lub ",
          " albo ",
          " a także ",
          " a ",
          " bądź ",
          " czy ",
          " względnie ",
          " tudzież ",
          " jak również ",
          " wraz z ",
          " w związku z ",
          " - ",
          " – ",
          ", ",
        ),
        fc.oneof(
          fc.constantFrom("KC", "pzp", "UPZP", "Prawa wodnego", "ustawa"),
          fc
            .array(fc.constantFrom(...POLISH_LETTERS), {
              minLength: 1,
              maxLength: 12,
            })
            .map((letters) => letters.join("")),
        ),
        fc.integer({ min: 1994, max: 2024 }),
        fc.integer({ min: 1, max: 2000 }),
        (join, second, year, position) => {
          const entry = `art. 28 ustawy z dnia 7 lipca 1994 r. - Prawo budowlane${join}${second} (Dz. U. z ${year} r. poz. ${position})`;
          expect({ entry, type: readPolishActs(entry).type }).not.toEqual({
            entry,
            type: "one",
          });
        },
      ),
    );
  });

  test("references to different acts never select one", async () => {
    await assertProperty(
      "references to different acts never select one",
      fc.property(
        fc.uniqueArray(referenceArb, {
          minLength: 2,
          maxLength: 3,
          selector: ({ eli }) => eli,
        }),
        fc.array(fc.constantFrom(", ", " i ", " oraz ", "; ", ", a także "), {
          minLength: 2,
          maxLength: 2,
        }),
        (references, separators) => {
          const text = references
            .map(({ form, position, text: full }, index) => {
              const before = references[index - 1];
              if (before === undefined) {
                return full;
              }
              // Without its year a position names the same act again after a
              // reference that has it, and a number alone after a code is
              // another article ("KSH art. 5 i 6").
              const isSameAct =
                form >= POSITION_FORM && before.position === position;
              const isArticle =
                form === BARE_NUMBER_FORM && before.position === null;
              const listed =
                isSameAct || isArticle ? full : shortened(full)[form];
              return `${separators[index - 1] ?? ""}${listed ?? ""}`;
            })
            .join("");
          expect({ text, type: readPolishActs(text).type }).not.toEqual({
            text,
            type: "one",
          });
        },
      ),
    );
  });

  test.each([
    ["art. 5 k.c. i 6 k.p.c.", ["DU/1964/93", "DU/1964/296"]],
    ["Dz.U. 2023 poz. 1610, 2024 poz. 5", ["DU/2023/1610", "DU/2024/5"]],
    ["Dz.U. 2023 poz. 1610 oraz z 2024 poz. 5", ["DU/2023/1610", "DU/2024/5"]],
    ["Dz.U. 1964 poz. 93 oraz art. 5 k.p.c.", ["DU/1964/93", "DU/1964/296"]],
  ])("%s names both acts", (text, paths) => {
    expect(readPolishActs(text).type).toBe("several");
    expect(actsOf(text).map(polishActWorkEli)).toEqual(
      paths.map((path) => `https://eli.gov.pl/eli/${path}`),
    );
  });

  test.each([
    "art. 5 k.c. i art. 3 pzp",
    "k.c., art. 3 pzp",
    "art. 5 k.c. i p.z.p.",
    "Dz.U. 1964 poz. 93 i Kodeks karny skarbowy",
    "Dz.U. 1964 poz. 93, 2024 r.",
  ])("%s leaves an act unread", (text) => {
    expect(readPolishActs(text).type).toBe("unread");
  });

  test("a word that numbers no sentence is no part of a provision", () => {
    expect(readPolishActs("art. 5 zdanie projekt k.c.").type).toBe("none");
    expect(readPolishActs("art. 5 zdanie jedenaste k.c.").type).toBe("one");
  });
});

describe("the article an entry names", () => {
  test("a raised index never joins the number it is raised over", async () => {
    const PRINTED = {
      1: "¹",
      2: "²",
      3: "³",
      4: "⁴",
      10: "¹⁰",
      27: "²⁷",
      100: "¹⁰⁰",
    };
    await assertProperty(
      "a raised index never joins the number it is raised over",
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

  test("a footnote call beside the number is not its raised index", () => {
    expect(readPolishArticle("art. 54²⁾ k.c.")).toBe("Art. 54");
    expect(readPolishArticle("art. 54² k.c.")).toBe("Art. 54²");
    expect(readPolishArticle("art. 22¹ ²⁾ k.c.")).toBe("Art. 22¹");
    expect(readPolishActs("art. 54²⁾ § 1³⁾ k.c.")).toEqual(
      readPolishActs("art. 54 § 1 k.c."),
    );
  });

  test("full-width digits read as plain ones", () => {
    expect(readPolishArticle("art. ５ k.c.")).toBe("Art. 5");
    expect(readPolishArticle("art. ３８５¹ k.c.")).toBe("Art. 385¹");
  });
});
