import { describe, expect, test } from "bun:test";

import { CITATION_COURT_COUNTRY } from "@/api/handlers/case-law/citation-court-country";
import type { CitationCourtCountry } from "@/api/handlers/case-law/citation-court-country";
import {
  detectCitationCourtCountry,
  detectCitationCourtHint,
} from "@/api/handlers/case-law/citation-court-hint";

const hintFor = (sentence: string, number: string): string | null => {
  const index = sentence.indexOf(number);
  expect(index).toBeGreaterThan(0);
  return detectCitationCourtHint(sentence, index);
};

describe("detectCitationCourtHint", () => {
  test("keeps the court a regional judgment is cited with", () => {
    expect(
      hintFor(
        "(srov. rozsudek Krajského soudu v Českých Budějovicích ze dne 21. 5. 2025, č. j. 65 A 3/2025-226, body 99 a 100)",
        "65 A 3/2025",
      ),
    ).toBe("Krajského soudu v Českých Budějovicích");
  });

  test("keeps a supreme court cited without a date", () => {
    expect(
      hintFor(
        "usnesením Nejvyššího soudu sp. zn. 30 Cdo 292/2014, jímž",
        "30 Cdo 292/2014",
      ),
    ).toBe("Nejvyššího soudu");
    expect(
      hintFor(
        "nález Ústavního soudu ze dne 1. 2. 2019, sp. zn. II. ÚS 2766/14",
        "II. ÚS 2766/14",
      ),
    ).toBe("Ústavního soudu");
  });

  test("keeps a branch and a two-word seat", () => {
    expect(
      hintFor(
        "rozsudek Krajského soudu v Ústí nad Labem – pobočky v Liberci ze dne 11. 12. 2019, č. j. 59 A 5/2019-40",
        "59 A 5/2019",
      ),
    ).toBe("Krajského soudu v Ústí nad Labem – pobočky v Liberci");
    expect(
      hintFor(
        "rozsudku Nejvyššího správního soudu ze dne 26. 10. 2007, č. j. 4 As 10/2007-109",
        "4 As 10/2007",
      ),
    ).toBe("Nejvyššího správního soudu");
  });

  test("reads Slovak citing sentences", () => {
    expect(
      hintFor(
        "rozsudok Najvyššieho súdu Slovenskej republiky zo dňa 25. 3. 2015, sp. zn. 3 Cdo 12/2014",
        "3 Cdo 12/2014",
      ),
    ).toBe("Najvyššieho súdu Slovenskej republiky");
    expect(
      hintFor(
        "uznesenie Krajského súdu v Bratislave z 12. 1. 2020, sp. zn. 5 Co 100/2019",
        "5 Co 100/2019",
      ),
    ).toBe("Krajského súdu v Bratislave");
  });

  test("names no court when the sentence does not bind one to the number", () => {
    expect(
      hintFor(
        "viz body 12 až 15 rozsudku č. j. 9 A 20/2023-129",
        "9 A 20/2023",
      ),
    ).toBeNull();
    // An earlier court in the sentence introduced a different number.
    expect(
      hintFor(
        "rozsudek Krajského soudu v Brně ze dne 1. 1. 2020, č. j. 30 A 49/2024-110, potvrzený rozsudkem č. j. 2 As 29/2007-74",
        "2 As 29/2007",
      ),
    ).toBeNull();
    expect(hintFor("srov. sp. zn. 21 Cdo 5/2019", "21 Cdo 5/2019")).toBeNull();
  });
});

const stateFor = (sentence: string, number: string) => {
  const index = sentence.indexOf(number);
  expect(index).toBeGreaterThan(0);
  return detectCitationCourtCountry(sentence, index);
};

const THREE_SUPREME_COURTS =
  "Sťažovateľ tiež poukázal na rozhodnutie Najvyššieho súdu Československej republiky sp. zn. 5 Tz 14/83 z 3. júna 1983, rozhodnutie Najvyššieho súdu Slovenskej republiky sp. zn. 2 Tdo 15/2014 z 18. marca 2014 a na rozhodnutie Najvyššieho súdu Českej republiky sp. zn. 7 Tdo 1139/2015 zo 7. októbra 2015 a tvrdil";

/**
 * Published sentences, each with the docket it cites and the state its court
 * is marked as. The citing decision is named beside each group.
 */
const COURT_COUNTRY_CASES: readonly {
  sentence: string;
  number: string;
  state: CitationCourtCountry | null;
}[] = [
  // Ústavný súd SR, III. ÚS 603/2017: the Czech Supreme Court, and a docket
  // listed after it without a court phrase of its own.
  {
    sentence:
      "(rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 3317/2007 z 24. 6. 2009, m. m. rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 5260/2007 z 19. 8. 2009, sp. zn. 29 Cdo 680/2008 z 28. 5. 2009, uznesenie sp. zn. 29 Cdo 336/2010 z 27. 9. 2011).",
    number: "29 Cdo 3317/2007",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  {
    sentence:
      "(rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 3317/2007 z 24. 6. 2009, m. m. rozsudok Najvyššieho súdu Českej republiky sp. zn. 29 Cdo 5260/2007 z 19. 8. 2009, sp. zn. 29 Cdo 680/2008 z 28. 5. 2009, uznesenie sp. zn. 29 Cdo 336/2010 z 27. 9. 2011).",
    number: "29 Cdo 680/2008",
    state: null,
  },
  // Ústavný súd SR, III. ÚS 603/2017: its own Supreme Court.
  {
    sentence:
      "(rozsudok Najvyššieho súdu Slovenskej republiky sp. zn. 4 Obo/184/2007 zo 14. 7. 2009)",
    number: "4 Obo/184/2007",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  // Ústavný súd SR, IV. ÚS 128/2025: the Czech Constitutional Court.
  {
    sentence:
      "(nález Ústavného súdu Českej republiky sp. zn. III.ÚS 2012/18 z 3. septembra 2019, bod 34; nález Ústavného súdu Českej republiky sp. zn. III. ÚS 1412/20 zo 6. októbra 2020, bod 26",
    number: "III. ÚS 1412/20",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  // Krajský súd v Prešove, 22Co/76/2017: the abbreviated state.
  {
    sentence:
      "Citované rozhodnutie je v súlade so závermi uvedenými aj v rozsudku Najvyššieho súdu ČR so sp. zn. 29 Odo 689/2006, pričom ide o závery, z ktorých rozhodovacia prax súdov ČR konštantne vychádza (napr. rozsudok Najvyššieho súdu ČR so sp. zn. 32 Odo 21/2002 zo dňa 14.04.2004,",
    number: "29 Odo 689/2006",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  // Ústavní soud, I. ÚS 3271/12: the Slovak Supreme and Constitutional Courts.
  {
    sentence:
      "usnesení Nejvyššího soudu Slovenské republiky ze dne 20. 5. 2009 sp. zn. 6 MObdo 3/2009, kterým bylo zrušeno",
    number: "6 MObdo 3/2009",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  {
    sentence:
      "bylo nálezem Ústavního soudu Slovenské republiky ze dne 9. 9. 2010 sp. zn. II. ÚS 58/2010 zrušeno",
    number: "II. ÚS 58/2010",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  // Ústavní soud, I. ÚS 1393/24: a Slovak court of the common state.
  {
    sentence:
      "Nejvyšší soud odkázal na rozhodnutí bývalého Nejvyššího soudu SR sp. zn. 4 Cz 110/84 ze dne 16. dubna 1985, usnesení Nejvyššího soudu sp. zn. 25 Cdo 1404/2004 ze dne 4. listopadu 2004, sp. zn. 28 Cdo 4230/2010 ze dne 2. června 2011 a sp. zn. 28 Cdo 2154/2011 ze dne 14. září 2011.",
    number: "4 Cz 110/84",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  // Nejvyšší soud, 26 Cdo 413/2017: its own court, abbreviated.
  {
    sentence:
      "srov. např. rozsudek Nejvyššího soudu ČR ze dne 14. 4. 2011, sp. zn. 26 Cdo 2715/2010",
    number: "26 Cdo 2715/2010",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  // Nejvyšší soud, 8 Tdo 761/2016: the Czechoslovak Supreme Court beside the
  // unmarked present one.
  {
    sentence:
      "[srov. například zpráva Nejvyššího soudu ČSSR ze dne 30. 10. 1973, sp. zn. Tpjf 51/72 (uveřejněná pod č. 62/1973 Sbírky soudních rozhodnutí a stanovisek) a zpráva Nejvyššího soudu ČSSR ze dne 16. 6. 1976, sp. zn. Tpjf 30/76 (uveřejněná pod č. 41/1976 Sbírky soudních rozhodnutí a stanovisek), či usnesení Nejvyššího soudu ze dne 19. 5. 2010, sp. zn. 8 Tdo 394/2010",
    number: "Tpjf 30/76",
    state: CITATION_COURT_COUNTRY.CSK,
  },
  {
    sentence:
      "[srov. například zpráva Nejvyššího soudu ČSSR ze dne 30. 10. 1973, sp. zn. Tpjf 51/72 (uveřejněná pod č. 62/1973 Sbírky soudních rozhodnutí a stanovisek) a zpráva Nejvyššího soudu ČSSR ze dne 16. 6. 1976, sp. zn. Tpjf 30/76 (uveřejněná pod č. 41/1976 Sbírky soudních rozhodnutí a stanovisek), či usnesení Nejvyššího soudu ze dne 19. 5. 2010, sp. zn. 8 Tdo 394/2010",
    number: "8 Tdo 394/2010",
    state: null,
  },
  // Ústavný súd SR, II. ÚS 32/03: the federal Supreme Court, abbreviated,
  // and in its long form, which names two states and marks neither; and a
  // Slovak court of the common state, marked "SR".
  {
    sentence:
      "Dňa 10. 12. 1990 bolo tunajšiemu súdu zaslané rozhodnutie Najvyššieho súdu ČSFR sp. zn. 2 Tzf 5/90, ktorým bola trestná vec obžalovaného Romana Brázdu a spol. zrušená",
    number: "2 Tzf 5/90",
    state: CITATION_COURT_COUNTRY.CSK,
  },
  {
    sentence:
      "Uvedené rozhodnutia však boli rozsudkom Najvyššieho súdu Českej a Slovenskej federatívnej republiky sp. zn. 2 Tzf 5/90, zo dňa 19. októbra 1990 zrušené",
    number: "2 Tzf 5/90",
    state: null,
  },
  {
    sentence:
      "ktorý bol potvrdený uznesením Najvyššieho súdu SR, sp. zn. 1To 17/83, zo dňa 25. apríla 1983",
    number: "1To 17/83",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  // Nejvyšší soud, 30 Cdo 2060/2024: the Czechoslovak Supreme Court by its
  // full name, which must not read as the Czech Republic.
  {
    sentence:
      "(srov. stanovisko občanskoprávního kolegia bývalého Nejvyššího soudu Československé socialistické republiky ze dne 18. 11. 1970, sp. zn. Cpj 87/70, uveřejněné pod č. 55/1971 Sbírky soudních rozhodnutí a stanovisek",
    number: "Cpj 87/70",
    state: CITATION_COURT_COUNTRY.CSK,
  },
  // Ústavný súd SR, I. ÚS 253/2019: the three supreme courts in one sentence.
  {
    sentence: THREE_SUPREME_COURTS,
    number: "5 Tz 14/83",
    state: CITATION_COURT_COUNTRY.CSK,
  },
  {
    sentence: THREE_SUPREME_COURTS,
    number: "2 Tdo 15/2014",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  {
    sentence: THREE_SUPREME_COURTS,
    number: "7 Tdo 1139/2015",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  // Ústavný súd SR, I. ÚS 273/2021.
  {
    sentence:
      "otázka zavinenia trestného stíhania žalobcom už bola vyriešená stanoviskom Najvyššieho súdu Československej socialistickej republiky sp. zn. Plsf 3/77 z 30. novembra 1977",
    number: "Plsf 3/77",
    state: CITATION_COURT_COUNTRY.CSK,
  },
  // The court as the subject, then the decision: Ústavný súd SR,
  // III. ÚS 476/2024; Najvyšší správny súd SR, 10Sžk/30/2021; Krajský soud v
  // Ostravě, 57 CO 111/2018.
  {
    sentence:
      "K obdobnému záveru dospel aj Ústavný súd Českej republiky v náleze sp. zn. I. ÚS 2932/20 zo 14. januára 2021.",
    number: "I. ÚS 2932/20",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  {
    sentence:
      "pričom k rovnakému záveru dospel Najvyšší súd Slovenskej republiky v rozsudku sp. zn. 8Sžk/45/2020 zo dňa 08.12.2020, ako aj Najvyšší správny súd Slovenskej republiky vo veciach sp. zn. 8Sžk/31/2021 zo dňa 16.12.2021",
    number: "8Sžk/45/2020",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  {
    // "vo veciach" is no decision word, so the marker does not bind.
    sentence:
      "pričom k rovnakému záveru dospel Najvyšší súd Slovenskej republiky v rozsudku sp. zn. 8Sžk/45/2020 zo dňa 08.12.2020, ako aj Najvyšší správny súd Slovenskej republiky vo veciach sp. zn. 8Sžk/31/2021 zo dňa 16.12.2021",
    number: "8Sžk/31/2021",
    state: null,
  },
  {
    sentence:
      "Nejvyšší soud ČR v rozsudku ze dne 14. 4. 2021, sp. zn. 31 Cdo 3679/2020 uvedl, že se zřetelem k výše uvedenému závěru Ústavního soudu",
    number: "31 Cdo 3679/2020",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  // "č. k.": Krajský súd v Košiciach, 2Cob/14/2020; Ústavný súd SR,
  // I. ÚS 189/2021; Najvyšší správny súd SR, 4Sfk/32/2025.
  {
    sentence:
      "Podľa rozsudku Najvyššieho súdu ČR č. k. 32Cdo 3851/2007 „V rovine hmotnoprávnej možno identifikovať pohľadávku rozmanitým spôsobom",
    number: "32Cdo 3851/2007",
    state: CITATION_COURT_COUNTRY.CZE,
  },
  {
    sentence:
      "2. Uznesením Najvyššieho súdu Slovenskej republiky č. k. 6 Cdo 202/2017 z 24. júna 2020 boli porušené základné práva sťažovateľa",
    number: "6 Cdo 202/2017",
    state: CITATION_COURT_COUNTRY.SVK,
  },
  {
    sentence:
      "z uznesenia Najvyššieho súdu SR č. k. 4Sžf/64/2014 zo dňa 02.06.2015 vyplýva, že rozhodnutie o námietke",
    number: "4Sžf/64/2014",
    state: CITATION_COURT_COUNTRY.SVK,
  },
];

describe("detectCitationCourtCountry", () => {
  test.each(COURT_COUNTRY_CASES.map((testCase) => [testCase.number, testCase]))(
    "%s",
    (_number, { sentence, number, state }) => {
      expect(stateFor(sentence, number)).toBe(state);
    },
  );

  test("the cases mark every state and none", () => {
    expect(new Set(COURT_COUNTRY_CASES.map(({ state }) => state))).toEqual(
      new Set([...Object.values(CITATION_COURT_COUNTRY), null]),
    );
  });

  test("a court name without a state marker says nothing about the state", () => {
    // Each country writes the other's courts in its own language, so the
    // spelling of the court is no evidence.
    expect(
      stateFor(
        "usnesením Nejvyššího soudu sp. zn. 30 Cdo 292/2014, jímž",
        "30 Cdo 292/2014",
      ),
    ).toBeNull();
    expect(
      stateFor(
        "uznesenie Krajského súdu v Bratislave z 12. 1. 2020, sp. zn. 5 Co 100/2019",
        "5 Co 100/2019",
      ),
    ).toBeNull();
  });
});
