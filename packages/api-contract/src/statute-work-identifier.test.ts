import { describe, expect, test } from "bun:test";

import { PUBLIC_LEGISLATION_PAGE_COUNTRIES } from "./legislation-publication";
import { MAGYAR_KOZLONY_WORK_URN_PREFIX } from "./magyar-kozlony-designation";
import {
  STATUTE_ELI_PUBLISHER_ORIGINS,
  STATUTE_WORK_IDENTIFIERS,
  STATUTE_WORK_URN_PREFIXES,
  statuteIdentifierCountry,
} from "./statute-work-identifier";

describe("statute work identifiers", () => {
  test.each(PUBLIC_LEGISLATION_PAGE_COUNTRIES)(
    "%s, whose statutes are public, declares how its Works are named",
    (country) => {
      expect(STATUTE_WORK_IDENTIFIERS[country].type).not.toBe("undeclared");
    },
  );

  test("ELI publishers and URN prefixes are read off the one table", () => {
    expect(STATUTE_ELI_PUBLISHER_ORIGINS).toEqual({
      cz: "https://www.e-sbirka.cz",
      sk: "https://www.slov-lex.sk",
    });
    expect(STATUTE_WORK_URN_PREFIXES).toEqual([MAGYAR_KOZLONY_WORK_URN_PREFIX]);
  });

  test.each([
    ["https://www.e-sbirka.cz/eli/cz/sb/2012/89", "CZE"],
    ["https://www.slov-lex.sk/eli/sk/zz/2005/300", "SVK"],
    ["urn:hu:magyar-kozlony:2013-evi-v-torveny", "HUN"],
    ["https://eli.gov.pl/eli/DU/1964/93", "POL"],
    ["https://eli.gov.pl/eli/MP/2026/925", "POL"],
    ["https://eli.gov.pl/eli/WDU/1964/93", null],
    ["https://eli.gov.pl/eli/DU/1964/93/ogl", null],
    ["https://www.e-sbirka.cz/eli/DU/1964/93", null],
    ["/us/usc/t42/s1983", "USA"],
    ["https://www.ecfr.gov/current/title-12/section-1026.18", "USA"],
    ["https://www.slov-lex.sk/eli/cz/sb/2012/89", null],
    ["https://eur-lex.europa.eu/eli/reg/2016/679", null],
    ["", null],
  ] as const)("the identifier %s is written as %s's", (identifier, country) => {
    expect(statuteIdentifierCountry(identifier)).toBe(country);
  });
});
