import { describe, expect, test } from "bun:test";

import { formatNationalStatute, GENITIVES } from "./national-statute";

const CZECH = {
  country: "CZE",
  documentType: "zákon",
  eli: "https://www.e-sbirka.cz/eli/cz/sb/2024/9999",
  provision: "§ 112",
  title: "9999/2024 Sb., o fiktivních smlouvách",
  versionValidFrom: "2024-07-01",
};

const SLOVAK = {
  country: "SVK",
  documentType: "zákon",
  eli: "https://www.slov-lex.sk/eli/sk/zz/2024/9999",
  provision: "§ 13 ods. 1",
  title: "o fiktívnych zmluvách",
  versionValidFrom: "2024-07-01",
};

describe("a Czech act", () => {
  test("declines its kind after a provision and dates its wording", () => {
    expect(formatNationalStatute(CZECH)).toBe(
      "§ 112 zákona č. 9999/2024 Sb., o fiktivních smlouvách, ve znění účinném k 1. 7. 2024",
    );
  });

  test("stands in the nominative without a provision", () => {
    expect(formatNationalStatute({ ...CZECH, provision: null })).toBe(
      "Zákon č. 9999/2024 Sb., o fiktivních smlouvách, ve znění účinném k 1. 7. 2024",
    );
  });

  test.each([
    ["vyhláška", "vyhlášky"],
    ["nařízení vlády", "nařízení vlády"],
    ["ústavní zákon", "ústavního zákona"],
    ["úplné znění", "úplného znění"],
  ])("%s", (documentType, genitive) => {
    expect(formatNationalStatute({ ...CZECH, documentType })).toStartWith(
      `§ 112 ${genitive} č. 9999/2024 Sb., `,
    );
  });

  test("says its kind once where the title repeats it", () => {
    const amending = {
      ...CZECH,
      title: "9999/2024 Sb., Zákon, kterým se mění zákon č. 9998/2024 Sb.",
      versionValidFrom: null,
    };
    expect(formatNationalStatute(amending)).toBe(
      "§ 112 zákona č. 9999/2024 Sb., kterým se mění zákon č. 9998/2024 Sb.",
    );
    expect(
      formatNationalStatute({
        ...amending,
        title: "9999/2024 Sb., zákoník smluv",
      }),
    ).toBe("§ 112 zákona č. 9999/2024 Sb., zákoník smluv");
  });

  test("keeps the gazette its title prints, and drops the closing period", () => {
    expect(
      formatNationalStatute({
        ...CZECH,
        documentType: "vyhláška",
        eli: "https://www.e-sbirka.cz/eli/cz/ul1/1948/9999",
        title: "9999/1948 Ú. l. I, o fiktivních zásilkách.",
        versionValidFrom: "1948-10-29",
      }),
    ).toBe(
      "§ 112 vyhlášky č. 9999/1948 Ú. l. I, o fiktivních zásilkách, ve znění účinném k 29. 10. 1948",
    );
  });

  test.each([null, "", "ministerstvo", "255"])(
    "of no recognised kind (%s) takes the neutral word",
    (documentType) => {
      expect(formatNationalStatute({ ...CZECH, documentType })).toStartWith(
        "§ 112 předpisu č. 9999/2024 Sb., ",
      );
    },
  );

  // The other kinds the published Czech collection states.
  test.each([
    ["dodatek", "dodatku"],
    ["dekret", "dekretu"],
    ["dohoda", "dohody"],
    ["jiný právní akt", "jiného právního aktu"],
    ["nález", "nálezu"],
    ["nařízení", "nařízení"],
    ["oběžník", "oběžníku"],
    ["opatření", "opatření"],
    ["oprava", "opravy"],
    ["oprava chyby", "opravy"],
    ["organizační a jednací řád", "organizačního a jednacího řádu"],
    ["oznámení", "oznámení"],
    ["pravidla", "pravidel"],
    ["rozhodnutí", "rozhodnutí"],
    ["sdělení", "sdělení"],
    ["sdělení ústavního soudu", "sdělení"],
    ["smlouva", "smlouvy"],
    ["směrnice", "směrnice"],
    ["stanovy", "stanov"],
    ["usnesení", "usnesení"],
    ["vládní nařízení", "vládního nařízení"],
    ["vládní vyhláška", "vládní vyhlášky"],
    ["výnos", "výnosu"],
    ["zákon", "zákona"],
    ["zákonné opatření", "zákonného opatření"],
    ["zákonné opatření senátu", "zákonného opatření"],
    ["zásady", "zásad"],
    ["úmluva", "úmluvy"],
    ["ústavní dekret", "ústavního dekretu"],
  ])("%s", (documentType, genitive) => {
    expect(formatNationalStatute({ ...CZECH, documentType })).toStartWith(
      `§ 112 ${genitive} č. 9999/2024 Sb., `,
    );
  });
});

// "předpis" is left out: it is also what an unknown kind is called.
test.each(Object.entries(GENITIVES).filter(([kind]) => kind !== "předpis"))(
  "%s is recognised as a whole word only",
  (kind, genitive) => {
    const cited = (documentType: string) =>
      formatNationalStatute({ ...CZECH, documentType });
    for (const documentType of [kind, `${kind} ministra`]) {
      expect(cited(documentType)).toStartWith(`§ 112 ${genitive} č. `);
    }
    // A shorter kind may still stand as a whole word in it: "nařízení".
    expect(cited(`${kind}ová`)).not.toStartWith(`§ 112 ${genitive} č. `);
  },
);

describe("a Slovak act", () => {
  test.each([
    ["vyhláška ministra zahraničných vecí", "vyhlášky"],
    [
      "zákonné opatrenie predsedníctva národného zhromaždenia",
      "zákonného opatrenia",
    ],
    ["dekret presidenta republiky", "dekretu"],
    ["uznesenie vlády slovenskej republiky č. 169", "uznesenia"],
    ["redakčné oznámenie o oprave tlačových chýb", "redakčného oznámenia"],
    ["vládna vyhláška", "vládnej vyhlášky"],
    ["zákonné nariadenie", "predpisu"],
    ["zákono fiktívnych zmluvách", "predpisu"],
    ["zákonník práce", "zákona"],
    ["trestný zákon", "zákona"],
    ["hospodársky zákonník", "zákona"],
    ["federálne ministerstvo dopravy", "predpisu"],
  ])("headed %s is cited by its kind alone", (documentType, genitive) => {
    expect(formatNationalStatute({ ...SLOVAK, documentType })).toStartWith(
      `§ 13 ods. 1 ${genitive} č. 9999/2024 Z. z. `,
    );
  });

  test("takes its number from its address and sets no commas", () => {
    expect(formatNationalStatute(SLOVAK)).toBe(
      "§ 13 ods. 1 zákona č. 9999/2024 Z. z. o fiktívnych zmluvách v znení účinnom k 1. 7. 2024",
    );
  });

  test("of the federal era keeps the gazette of its day", () => {
    expect(
      formatNationalStatute({
        ...SLOVAK,
        documentType: "vládne nariadenie",
        eli: "https://www.slov-lex.sk/eli/sk/zz/1964/9999",
        versionValidFrom: null,
      }),
    ).toBe(
      "§ 13 ods. 1 vládneho nariadenia č. 9999/1964 Zb. o fiktívnych zmluvách",
    );
  });
});

test("an act of another country names its pieces in turn", () => {
  expect(
    formatNationalStatute({
      ...CZECH,
      country: "POL",
      eli: "eli/pl/du/2024/9999",
      provision: "art. 5",
      title: "Ustawa o umowach fikcyjnych",
    }),
  ).toBe(
    "art. 5, Ustawa o umowach fikcyjnych, eli/pl/du/2024/9999 (2024-07-01)",
  );
});
