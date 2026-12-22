import { describe, expect, test } from "bun:test";

import { statuteActLabel, statuteEliParts } from "./statute-act-number";

const numberOf = (eli: string) => statuteActLabel({ eli, title: "x" }).number;

describe("an act's number, read off its ELI", () => {
  test("a Czech act prints its collection", () => {
    expect(numberOf("https://www.e-sbirka.cz/eli/cz/sb/2012/89")).toBe(
      "89/2012 Sb.",
    );
  });

  test("a Slovak act prints the collection of its year", () => {
    expect(numberOf("https://www.slov-lex.sk/eli/sk/zz/1964/40")).toBe(
      "40/1964 Zb.",
    );
    expect(numberOf("https://www.slov-lex.sk/eli/sk/zz/2015/300")).toBe(
      "300/2015 Z. z.",
    );
  });

  test("a Polish act prints its gazette, year and position", () => {
    expect(numberOf("https://eli.gov.pl/eli/DU/1964/93")).toBe(
      "Dz. U. z 1964 r. poz. 93",
    );
    expect(numberOf("https://eli.gov.pl/eli/MP/2026/925")).toBe(
      "M.P. z 2026 r. poz. 925",
    );
  });

  test("a collection without a known abbreviation prints the bare number", () => {
    expect(numberOf("https://example.org/eli/cz/ul1/2004/12")).toBe("12/2004");
  });

  test("an ELI that names a version still names the act", () => {
    expect(
      numberOf("https://www.e-sbirka.cz/eli/cz/sb/2012/89/2024-01-01"),
    ).toBe("89/2012 Sb.");
  });

  test("an ELI with no act number has none", () => {
    expect(numberOf("CZ/2012/89")).toBeNull();
  });
});

describe("an act's name", () => {
  const CZ = "https://www.e-sbirka.cz/eli/cz/sb/2012/89";

  test("drops the number a Czech title opens with", () => {
    expect(
      statuteActLabel({ eli: CZ, title: "89/2012 Sb., občanský zákoník" }).name,
    ).toBe("občanský zákoník");
  });

  test("keeps a title that carries no number", () => {
    expect(
      statuteActLabel({
        eli: "https://www.slov-lex.sk/eli/sk/zz/1964/40",
        title: "Občiansky zákonník",
      }).name,
    ).toBe("Občiansky zákonník");
  });

  test("keeps a number the title quotes later on", () => {
    expect(
      statuteActLabel({
        eli: "https://www.e-sbirka.cz/eli/cz/sb/2022/459",
        title:
          "459/2022 Sb., kterým se mění zákon č. 276/2003 Sb., o Antarktidě",
      }).name,
    ).toBe("kterým se mění zákon č. 276/2003 Sb., o Antarktidě");
  });

  test("is left out where the title is only the number", () => {
    expect(
      statuteActLabel({
        eli: "https://www.e-sbirka.cz/eli/cz/sm/2012/89",
        title: "89/2012 Sb. m. s.",
      }),
    ).toEqual({ number: "89/2012 Sb. m. s.", name: null });
  });
});

describe("an act's ELI parts", () => {
  test("name its collection, year and number without leading zeros", () => {
    expect(
      statuteEliParts("https://www.e-sbirka.cz/eli/cz/sb/2012/089/2024-01-01"),
    ).toEqual({ collection: "sb", year: "2012", number: "89" });
  });

  test("are empty for a missing ELI or one without an act number", () => {
    const empty = { collection: null, year: null, number: null };
    expect(statuteEliParts(null)).toEqual(empty);
    expect(statuteEliParts(undefined)).toEqual(empty);
    expect(statuteEliParts("CZ/2012/89")).toEqual(empty);
  });
});
