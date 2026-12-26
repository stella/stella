import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { raisedDigits } from "@stll/legal-ast/provision-numbering";
import { assertProperty } from "@stll/property-testing";

import { CZ_PROFILE } from "./cz-provision-citation-profile";
import { provisionProfileProblems } from "./provision-citation-profile";
import { PROFILED_PROVISION_PROFILES } from "./provision-citation-profiles";
import {
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
  readAnchorCitation,
  resolveActCitation,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";
import {
  decodeProvisionSelectionWire,
  encodeProvisionSelectionWire,
} from "./provision-path-schema";

const { CZE, POL, SVK } = PROFILED_PROVISION_PROFILES;
const TODAY = "2026-12-24";

const read = (text: string, citedOn = TODAY, profile = POL): string => {
  const result = resolveProvisionCitationWithProfile({
    text,
    profile,
    citedOn,
  });
  return result.status === "resolved"
    ? `${result.anchor} of ${result.workIdentifier}`
    : result.status;
};

describe("a footnote call and a raised index beside an article's number", () => {
  test.each([
    ["art. 54²⁾ k.c.", "arti_54 of 93/1964 Dz. U."],
    ["art. 54² k.c.", "arti_54_2 of 93/1964 Dz. U."],
    ["art. 22¹ ²⁾ k.c.", "arti_22_1 of 93/1964 Dz. U."],
    ["art. 22¹ k.c.", "arti_22_1 of 93/1964 Dz. U."],
    ["art. 98²⁾ § 1³⁾ k.p.c.", "arti_98-para_1 of 296/1964 Dz. U."],
    ["art. 54*⁾ k.c.", "arti_54 of 93/1964 Dz. U."],
    ["art. 54 k.c.²⁾", "arti_54 of 93/1964 Dz. U."],
    ["art. 479¹⁰⁰ k.p.c.", "arti_479_100 of 296/1964 Dz. U."],
  ])("%s is %s", (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  test("a profile that reads no raised index reads the mark as before", () => {
    expect(read("§ 54²⁾ o. s. ř.", TODAY, CZE)).toBe("no_provision");
    expect(read("§ 54²⁾ OSP", TODAY, SVK)).toBe("no_provision");
  });
});

describe("units inserted among inserted ones", () => {
  test.each([
    ["art. 30da o.p.", "arti_30da of 926/1997 Dz. U."],
    ["art. 119zfma § 1 o.p.", "arti_119zfma-para_1 of 926/1997 Dz. U."],
    ["art. 22ł o.p.", "arti_22ł of 926/1997 Dz. U."],
    // An article, though a sentence is abbreviated so too.
    ["art. 119zd o.p.", "arti_119zd of 926/1997 Dz. U."],
    ["art. 119zd ust. 1 o.p.", "arti_119zd-pass_1 of 926/1997 Dz. U."],
    ["art. 130¹a k.p.c.", "arti_130_1a of 296/1964 Dz. U."],
    ["art. 18³ca²⁾ k.p.", "arti_18_3ca of 141/1974 Dz. U."],
    ["art. 15 ust. 1hba o.p.", "arti_15-pass_1hba of 926/1997 Dz. U."],
    ["art. 12 pkt 8ba o.p.", "arti_12-pint_8ba of 926/1997 Dz. U."],
  ])("%s is %s", (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  test("a term or a connector run into the number is no suffix", () => {
    for (const text of [
      "art. 5ust. 2 o.p.",
      "art. 5pkt a o.p.",
      "art. 5oraz 6 o.p.",
      "art. 5zd. 2 o.p.",
      "art. 5zd. pierwsze o.p.",
    ]) {
      expect(read(text)).toBe("no_provision");
    }
    expect(read("art. 5 ust. 2lit. a o.p.")).toBe("multiple_provisions");
  });

  test("their paths are stored and read back", () => {
    for (const [sectionSuffix, sectionSuperscript] of [
      ["zfma", undefined],
      ["ł", undefined],
      ["ca", "3"],
    ] as const) {
      const selection = {
        unit: "article" as const,
        section: 18,
        sectionSuffix,
        ...(sectionSuperscript === undefined ? {} : { sectionSuperscript }),
        paragraph: "1hba",
        subsection: null,
        letter: null,
        point: null,
        sentence: null,
        openEnded: false,
      };
      const stored = encodeProvisionSelectionWithProfile(POL, selection).unwrap(
        "the Polish profile spells this path",
      );
      const { value } = decodeProvisionSelectionWithProfile(POL, stored).unwrap(
        "the Polish profile reads what it stored",
      );
      expect(value).toEqual(selection);
    }
  });
});

/** What each step makes of one value, given to every numbered level at once. */
const stepsOf = (value: string) => {
  const text = `art. 98 § ${value} ust. ${value} pkt ${value} k.p.c.`;
  const resolved = resolveProvisionCitationWithProfile({
    text,
    profile: POL,
    citedOn: TODAY,
  });
  if (resolved.status !== "resolved") {
    return panic(`${text} is ${resolved.status}`);
  }
  const { paragraph, subsection, letter, point, anchor } = resolved;
  const selection = {
    unit: resolved.unit,
    section: resolved.section,
    sectionSuffix: resolved.sectionSuffix,
    paragraph,
    subsection,
    letter,
    point,
    sentence: null,
    openEnded: false,
  };
  const stored = encodeProvisionSelectionWithProfile(POL, selection).unwrap(
    "the Polish profile spells this path",
  );
  const wire = encodeProvisionSelectionWire(selection).unwrap(
    "the path is in a stored form",
  );
  return {
    read: [paragraph, subsection, point].join(" "),
    stored,
    wire,
    restored: JSON.stringify(
      decodeProvisionSelectionWithProfile(POL, stored).unwrap(
        "the Polish profile reads what it stored",
      ).value,
    ),
    restoredFromWire: JSON.stringify(
      decodeProvisionSelectionWire(wire).unwrap("the stored form reads back"),
    ),
    anchor,
    printed: resolved.citation,
    printedFromAnchor: readAnchorCitation(POL, {
      anchor,
      workIdentifier: resolved.workIdentifier,
    }),
  };
};

/** The steps in which two of the readings hold the same value. */
const stepsThatFold = (readings: readonly ReturnType<typeof stepsOf>[]) => {
  const values = new Map<string, Set<unknown>>();
  for (const [step, value] of readings.flatMap((reading) =>
    Object.entries(reading),
  )) {
    values.set(step, (values.get(step) ?? new Set<unknown>()).add(value));
  }
  return [...values]
    .filter(([, { size }]) => size !== readings.length)
    .map(([step]) => step);
};

describe("a raised index below an article's number", () => {
  test.each([
    ["art. 98 § 1¹ k.p.c.", "arti_98-para_1_1 of 296/1964 Dz. U."],
    ["art. 477⁹ § 2¹ k.p.c.", "arti_477_9-para_2_1 of 296/1964 Dz. U."],
    ["art. 328⁸ § 1 pkt 2¹ k.s.h.", "arti_328_8-para_1-pint_2_1"],
    ["art. 98 § 2¹a k.p.c.", "arti_98-para_2_1a of 296/1964 Dz. U."],
    ["art. 98 § 1¹² k.p.c.", "arti_98-para_1_12 of 296/1964 Dz. U."],
    ["art. 98 § 1¹ ²⁾ k.p.c.", "arti_98-para_1_1 of 296/1964 Dz. U."],
    ["art. 98 § 1²⁾ k.p.c.", "arti_98-para_1 of 296/1964 Dz. U."],
    ["art. 5 ust. 3¹ lit. a o.p.", "arti_5-pass_3_1-lett_a"],
  ])("%s is %s", (text, expected) => {
    expect(read(text)).toStartWith(expected);
  });

  test("1¹, 11 and 1 stay three provisions through every step", () => {
    const raised = stepsOf("1¹");
    const level = stepsOf("11");
    const first = stepsOf("1");
    expect(raised).toMatchObject({
      read: "1¹ 1¹ 1¹",
      anchor: "arti_98-para_1_1-pass_1_1-pint_1_1",
      printed: "art. 98 § 1¹ ust. 1¹ pkt 1¹ 296/1964 Dz. U.",
      printedFromAnchor: "art. 98 § 1¹ ust. 1¹ pkt 1¹ 296/1964 Dz. U.",
    });
    expect(raised.stored).toContain('"paragraph":"1¹","subsection":"1¹"');
    expect(stepsThatFold([raised, level, first])).toEqual([]);
  });

  test("a raised index is never read as the number's own digits", async () => {
    await assertProperty(
      "a raised index is never read as the number's own digits",
      fc.property(
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 99 }),
        (number, index) => {
          const raised = stepsOf(
            `${String(number)}${raisedDigits(String(index))}`,
          );
          const level = stepsOf(`${String(number)}${String(index)}`);
          const alone = stepsOf(String(number));
          expect(stepsThatFold([raised, level, alone])).toEqual([]);
        },
      ),
    );
  });

  test.each(["1^1", "1[1]"])(
    "typed as %s it is 1¹; in prose it is refused, never § 1 or § 11",
    (typed) => {
      const text = `art. 98 § ${typed} k.p.c.`;
      expect(
        resolveProvisionCitationWithProfile({
          text,
          profile: POL,
          citedOn: TODAY,
          context: "typed-citation",
        }),
      ).toMatchObject({
        status: "resolved",
        citation: "art. 98 § 1¹ 296/1964 Dz. U.",
      });
      expect(read(text)).toBe("multiple_provisions");
    },
  );

  test.each(["1^1^2", "1^1[2]", "1[1][2]", "1[1]^2", "1¹^2", "1^1²", "1[1]²"])(
    "typed as %s it is two indices, and refused",
    (typed) => {
      for (const text of [
        `art. 98 § ${typed} k.p.c.`,
        `art. 38${typed} k.c.`,
      ]) {
        expect(
          resolveProvisionCitationWithProfile({
            text,
            profile: POL,
            citedOn: TODAY,
            context: "typed-citation",
          }).status,
        ).not.toBe("resolved");
      }
    },
  );

  test("only the anchor holds the anchor's spelling", () => {
    for (const paragraph of ["1_1", "1^1", "1[1]", "1⁰¹"]) {
      expect(
        encodeProvisionSelectionWithProfile(POL, {
          unit: "article",
          section: 98,
          sectionSuffix: null,
          paragraph,
          subsection: null,
          letter: null,
          point: null,
          sentence: null,
          openEnded: false,
        }).isErr(),
      ).toBe(true);
    }
  });

  test("a list or a range of them is refused", () => {
    for (const text of [
      "art. 98 § 1¹ i 1² k.p.c.",
      "art. 98 § 1¹–1³ k.p.c.",
      "art. 98 § 1 i § 1¹ k.p.c.",
    ]) {
      expect(read(text)).toBe("multiple_provisions");
    }
  });

  test("a level reads one only where the anchor scheme spells it", () => {
    expect(
      provisionProfileProblems({
        ...CZ_PROFILE,
        levelValues: { subsection: { shape: "digits-raised-letter-run" } },
      }),
    ).toContain("levelValues: a raised index the anchor scheme cannot spell");
    expect(read("§ 5 odst. 2¹ o. s. ř.", TODAY, CZE)).toBe(
      "multiple_provisions",
    );
  });
});

describe("the path below an article", () => {
  test.each([
    [
      "art. 226 ust. 1 pkt 2 lit. a o.p.",
      "arti_226-pass_1-pint_2-lett_a of 926/1997 Dz. U.",
    ],
    ["art. 209 § 1a k.k.", "arti_209-para_1a of 553/1997 Dz. U."],
    [
      "art. 194 § 1 pkt 10 p.p.s.a.",
      "arti_194-para_1-pint_10 of 1270/2002 Dz. U.",
    ],
    ["art. 385¹ § 1 zd. 2 k.c.", "arti_385_1-para_1 of 93/1964 Dz. U."],
    [
      "§ 14 ust. 3 Regulaminu urzędowania sądów powszechnych",
      "para_14-pass_3 of 1141/2019 Dz. U.",
    ],
  ])("%s is %s", (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  test.each([
    ["art. 5 i 6 k.c.", "multiple_provisions"],
    ["art. 5 k.c. w zw. z art. 6 k.c.", "multiple_provisions"],
    ["art. 415 i nast. k.c.", "multiple_provisions"],
    ["§ 5 k.c.", "unit_mismatch"],
    ["art. 5 ustawy o czymś", "no_act"],
  ])("%s is refused: %s", (text, status) => {
    expect(read(text)).toBe(status);
  });
});

describe("a citation whose nearest reading is another provision", () => {
  test.each([
    "art. 5 ust. 1 pkt 2 lit. aa o.p.",
    "art. 5 lit. aa) o.p.",
    "art. 5 lit. ł o.p.",
    "art. 5 o.p. lit. zb",
    "art. 5 lit. a i aa o.p.",
    "art. 5 lit. a, zb o.p.",
    "art. 5 lit. a–zc o.p.",
    "o.p. art. 5 lit. a i aa.",
    "art. 5 lit. a o.p. i aa.",
    "art. 5 lit. a o.p. i b",
    "art. 5 lit. a o.p. i aa, z późn. zm.",
    "art. 5 lit. a o.p. i b, ze zm.",
    "art. 5 lit. a o.p. oraz aa (ze zmianami)",
    "art. 5 lit. a o.p. i z, z późn. zm.",
    "art. 5 lit. a o.p. i ze, ze zm.",
    "art. 5 lit. a o.p., ze zm., i aa",
    "art. 5 lit. a o.p. i aa w brzmieniu obowiązującym od 1.01.2020",
    "art. 5 lit. a o.p. i aa - w brzmieniu z 2020 r.",
    "art. 5 lit. a o.p. i z w brzmieniu z 2020 r.",
    "art. 5 lit. a o.p. i r w brzmieniu z 2020 r.",
    "art. 5 lit. a o.p. i z z 2020 r.",
    "art. 5 lit. a o.p. i b w roku 2020",
    "art. 5 ust. 1 pkt 2 lit. ś o.p.",
    "art. 5 ust. 1 pkt 2 lit. zaaaa o.p.",
  ])("%s is refused, never read without its letters", (text) => {
    expect(read(text)).toBe("multiple_provisions");
  });

  test("an act's name after a letter is no further letter", () => {
    expect(read("art. 5 § 1 pkt 2 lit. a, KPA")).toBe(
      "arti_5-para_1-pint_2-lett_a of 168/1960 Dz. U.",
    );
  });

  test.each([
    "art. 5 ust. 1 pkt 2 lit. a o.p., z późn. zm.",
    "art. 5 ust. 1 pkt 2 lit. a o.p., ze zm.",
    "art. 5 ust. 1 pkt 2 lit. a o.p. (ze zm.)",
    "art. 5 ust. 1 pkt 2 lit. a o.p. z późn. zm.",
    "art. 5 ust. 1 pkt 2 lit. a) o.p., w brzmieniu obowiązującym od 1.01.2020",
    "art. 5 ust. 1 pkt 2 lit. a Ordynacji podatkowej - w brzmieniu z 2020 r.",
    "art. 5 ust. 1 pkt 2 lit. a, zd. 2 o.p.",
    "art. 5 ust. 1 pkt 2 lit. a o.p., w roku 2020",
    "art. 5 ust. 1 pkt 2 lit. a o.p., od roku 2020",
    "art. 5 ust. 1 pkt 2 lit. a o.p. - do roku 2020",
    "art. 5 ust. 1 pkt 2 lit. a o.p., w r. 2020",
    "art. 5 ust. 1 pkt 2 lit. a o.p., z roku 2020",
  ])("%s names one letter: the words after it are none", (text) => {
    expect(read(text)).toBe("arti_5-pass_1-pint_2-lett_a of 926/1997 Dz. U.");
  });

  test("a word that begins as the letter's term is no letter", () => {
    for (const word of ["prawa", "aktu"]) {
      expect(read(`art. 5 o.p. według litery ${word}`)).toBe(
        "arti_5 of 926/1997 Dz. U.",
      );
    }
  });

  test.each([
    "art. 1 ustawy o zmianie ustawy - Kodeks karny",
    "art. 1 ustawy o zmianie ustawy – Kodeks karny oraz niektórych innych ustaw",
    "art. 1 ustawy o zmianie k.k.",
    "art. 2 ustawy zmieniającej ustawę - Kodeks cywilny",
    "art. 2 nowelizacji Kodeksu karnego",
    "ustawa o zmianie ustawy - Kodeks karny, art. 1",
    "art. 1 ustawy o zmianie niektórych przepisów Kodeksu postępowania cywilnego",
    "art. 1 ustawy z 20.02.2015 r. o zmianie Prawa o ustroju sądów powszechnych oraz k.p.c.",
    "art. 1 ustawy z 20.02.2015 r. zmieniającej niektóre przepisy k.k.",
    "art. 1 nowelizacji z 20.02.2015 r. Kodeksu karnego",
    "art. 3 noweli k.p.c.",
    "art. 3 noweli do k.p.c.",
    "art. 3 noweli z 2019 r. do k.p.c.",
    "art. 2 nowelizacji niektórych przepisów Kodeksu karnego",
    "art. 2 nowelizacji przepisów k.p.k. i k.k.",
    "art. 2 ustawy nowelizacyjnej do k.k.",
  ])("%s is refused, never the act amended", (text) => {
    expect(read(text)).toBe("no_act");
  });

  test.each([
    ["art. 98 § 1²⁾ po noweli do k.p.c.", "arti_98-para_1 of 296/1964"],
    ["art. 5 § 1 po noweli do o.p. i b ze zm.", "arti_5-para_1 of 926/1997"],
    ["art. 5 ust. 2 po noweli do Kodeksu karnego", "arti_5-pass_2 of 553"],
    ["art. 98 po noweli do o.p. i aa ze zm.", "arti_98 of 926/1997"],
    ["art. 98 po nowelizacji k.p.c.", "arti_98 of 296/1964"],
    ["po nowelizacji k.p.c. art. 98", "arti_98 of 296/1964"],
    ["art. 98 przed nowelizacją k.p.c.", "arti_98 of 296/1964"],
    ["przed nowelą do k.p.c. art. 98", "arti_98 of 296/1964"],
    ["art. 98 sprzed nowelizacji k.p.c.", "arti_98 of 296/1964"],
    ["sprzed noweli do k.p.c., art. 98", "arti_98 of 296/1964"],
    ["art. 98 (przed nowelami) k.p.c.", "arti_98 of 296/1964"],
    ["art. 98 po nowelizacji z 2019 r. k.p.c.", "arti_98 of 296/1964"],
    ["art. 98 po noweli z dnia 4.07.2019 r. do k.p.c.", "arti_98 of 296"],
    ["art. 148 po nowelizacji ustawy - Kodeks karny", "arti_148 of 553"],
  ])("%s tells a time: the act is the one amended", (text, expected) => {
    expect(read(text)).toStartWith(expected);
  });

  test.each([
    "art. 5 noweli do k.p.c.",
    "art. 5 na podstawie noweli do k.p.c.",
    "na podstawie nowelizacji k.p.c. art. 5",
    "art. 5 noweli po nowelizacji k.p.c.",
    "art. 5 w wyniku nowelizacji k.p.c.",
    "art. 5 w związku z nowelizacją k.p.c.",
    "art. 5 od nowelizacji k.p.c.",
    "art. 5 po ostatniej nowelizacji k.p.c.",
    "art. 5 po nowelizacji ustawą o zmianie k.p.c.",
    // Another act may stand between, which no name here identifies.
    "art. 5 ustawy po nowelizacji k.p.c.",
    "art. 5 ustawy o kosztach sądowych po nowelizacji k.p.c.",
    "art. 5 po nowelizacji ustawy o kosztach w zw. z k.p.c.",
    "art. 5 po nowelizacji z 2019 r. ustawy o kosztach k.p.c.",
  ])("%s tells no time of the act amended, and is refused", (text) => {
    expect(read(text)).toBe("no_act");
  });

  test("the day of a date in words counts as another number", () => {
    expect(
      read("art. 1 nowelizacji z dnia 20 lutego 2015 r. Kodeksu karnego"),
    ).toBe("multiple_provisions");
  });

  test("an amending act keeps its own name for a search by name", () => {
    expect(
      resolveActCitation({
        text: "art. 1 ustawy o zmianie ustawy - Kodeks karny",
        profile: POL,
        citedOn: TODAY,
      }),
    ).toEqual({
      status: "no_act",
      actName: "ustawy o zmianie ustawy - Kodeks karny",
    });
  });

  test("an act cited beside its amendment is still the act", () => {
    expect(read("art. 148 k.k. po nowelizacji")).toBe(
      "arti_148 of 553/1997 Dz. U.",
    );
    expect(read("w wyniku noweli stosuje się art. 5 k.c.")).toBe(
      "arti_5 of 93/1964 Dz. U.",
    );
    expect(
      read("art. 148 k.k. zmieniony ustawą o zmianie ustawy - Kodeks karny"),
    ).toBe("arti_148 of 553/1997 Dz. U.");
    expect(
      read("wyrok o zmianie orzeczenia na podstawie art. 386 § 1 k.p.c."),
    ).toBe("arti_386-para_1 of 296/1964 Dz. U.");
    expect(
      read("art. 5 k.c. zmieniony ustawą o zmianie ustawy - Kodeks karny"),
    ).toBe("ambiguous_act");
  });
});

describe("the act a citation names", () => {
  test.each([
    ["art. 1 k. k.", "arti_1 of 553/1997 Dz. U."],
    ["art. 1 k. k. s.", "arti_1 of 930/1999 Dz. U."],
    ["art. 1 k. k. w.", "arti_1 of 557/1997 Dz. U."],
    ["art. 1 k. p.", "arti_1 of 141/1974 Dz. U."],
    ["art. 1 k. p. w.", "arti_1 of 1148/2001 Dz. U."],
    ["art. 1 k. p. s. w.", "arti_1 of 1148/2001 Dz. U."],
    ["art. 1 KPA", "arti_1 of 168/1960 Dz. U."],
    ["art. 1 ustawy Kodeks karny skarbowy", "arti_1 of 930/1999 Dz. U."],
    ["art. 1 Kodeksu postępowania cywilnego", "arti_1 of 296/1964 Dz. U."],
    ["art. 45 ust. 1 Konstytucji RP", "arti_45-pass_1 of 483/1997 Dz. U."],
    ["art. 45 ust. 1 Konstytucji", "arti_45-pass_1 of 483/1997 Dz. U."],
  ])("%s is %s", (text, expected) => {
    expect(read(text)).toBe(expected);
  });

  test("an introducing act is never read as the code it introduces", () => {
    expect(read("art. 5 Przepisów wprowadzających Kodeks cywilny")).toBe(
      "arti_5 of 94/1964 Dz. U.",
    );
    expect(read("art. 5 przepisów wprowadzających k.p.k.")).toBe(
      "arti_5 of 556/1997 Dz. U.",
    );
  });

  test("an act that introduced an earlier code is not listed: no act", () => {
    for (const code of ["Kodeks karny", "k.p.k.", "k.p.w."]) {
      expect(
        read(`art. 5 przepisów wprowadzających ${code}`, "1995-01-01"),
      ).toBe("no_act");
    }
  });

  test("a name an earlier act bore is read by the citing day", () => {
    expect(read("art. 148 § 1 k.k.", "1998-08-31")).toBe(
      "arti_148-para_1 of 94/1969 Dz. U.",
    );
    expect(read("art. 148 § 1 k.k.", "1998-09-01")).toBe(
      "arti_148-para_1 of 553/1997 Dz. U.",
    );
    // The earlier constitution is not listed: no act, never the later one.
    expect(read("art. 67 Konstytucji RP", "1996-05-01")).toBe("no_act");
  });
});
