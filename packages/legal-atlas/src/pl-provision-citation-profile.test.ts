import { describe, expect, test } from "bun:test";

import { PROFILED_PROVISION_PROFILES } from "./provision-citation-profiles";
import {
  decodeProvisionSelectionWithProfile,
  encodeProvisionSelectionWithProfile,
  resolveActCitation,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";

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
    "art. 5 ust. 1 pkt 2 lit. a) o.p., w brzmieniu obowiązującym od 1.01.2020",
    "art. 5 ust. 1 pkt 2 lit. a Ordynacji podatkowej - w brzmieniu z 2020 r.",
    "art. 5 ust. 1 pkt 2 lit. a, zd. 2 o.p.",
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
  ])("%s is refused, never the act amended", (text) => {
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
