import { describe, expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import { citationStylesFor } from "./citation-style";
import { formatNationalDecision } from "./national-decision";
import { formatNationalStatute } from "./national-statute";
import { citationStyleChoice, citePrimarySource } from "./primary-citation";
import type { PrimarySource } from "./primary-citation";

const CZECH = {
  type: "decision",
  caseNumber: "25 Cdo 1612/2004",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  country: "CZE",
  court: "Nejvyšší soud",
  decisionDate: Temporal.PlainDate.from("2005-08-30"),
  decisionType: "rozsudek",
  ecli: null,
  name: null,
  paragraph: null,
  pincite: null,
} as const satisfies PrimarySource;

const UNION = {
  ...CZECH,
  caseNumber: "C-504/17",
  country: "EU",
  court: "Court of Justice",
  decisionDate: Temporal.PlainDate.from("2018-10-17"),
  decisionType: "judgment",
  ecli: "ECLI:EU:C:2018:832",
  paragraph: { first: 12, last: 12 },
} as const satisfies PrimarySource;

const STATUTE = {
  type: "statute",
  country: "CZE",
  eli: "eli/cz/sb/2012/89",
  provision: "§ 2079",
  title: "Zákon č. 89/2012 Sb., občanský zákoník",
  versionValidFrom: "2024-01-01",
} as const satisfies PrimarySource;

const nationalOf = (source: PrimarySource) =>
  source.type === "decision"
    ? formatNationalDecision(source)
    : formatNationalStatute(source);

const plain = (cited: ReturnType<typeof citePrimarySource>) =>
  typeof cited === "string" || cited === null
    ? cited
    : cited.map((run) => run.text).join("");

describe("a decision or an act in a style", () => {
  test("the Czech style keeps the text of Czech and Slovak decisions", () => {
    for (const country of ["CZ", "CZE", "SK", "SVK"]) {
      const source = { ...CZECH, country };
      expect(citePrimarySource(source, "cz")).toBe(
        formatNationalDecision(source),
      );
    }
  });

  test("a complete decision takes the style picked", () => {
    for (const style of ["eu", "oscola"] as const) {
      const cited = citePrimarySource(CZECH, style);
      expect(plain(cited)).toBe(
        "Rozsudek Nejvyššího soudu ze dne 30. 8. 2005, sp. zn. 25 Cdo 1612/2004",
      );
    }
    const named = citePrimarySource(
      { ...UNION, name: "Commission v Ireland" },
      "oscola",
    );
    expect(plain(named)).toContain("Commission v Ireland");
    expect(plain(named)).toEndWith("[12]");
  });

  test.each([
    { source: UNION, lacks: "the case name" },
    { source: { ...CZECH, decisionType: null }, lacks: "the type" },
    { source: { ...CZECH, decisionDate: null }, lacks: "the date" },
    { source: STATUTE, lacks: "the kind and the number of the act" },
    {
      source: { ...STATUTE, country: "EU", provision: "Article 5" },
      lacks: "the language of the act",
    },
  ])("a source without $lacks keeps its national form", ({ source }) => {
    for (const style of ["eu", "oscola"] as const) {
      expect(citePrimarySource(source, style)).toBe(nationalOf(source));
    }
  });

  const NAMED = { ...UNION, name: "Commission v Ireland" };
  test.each([
    { of: "a Czech decision", source: CZECH, matters: true },
    {
      of: "a Slovak decision",
      source: { ...CZECH, country: "SVK" },
      matters: true,
    },
    { of: "a named decision of the Union", source: NAMED, matters: true },
    { of: "one without its name", source: UNION, matters: false },
    {
      of: "a Czech decision without its type",
      source: { ...CZECH, decisionType: null },
      matters: false,
    },
    {
      of: "a decision of the Strasbourg court without its name",
      source: {
        ...CZECH,
        country: "COE",
        court: "European Court of Human Rights",
        decisionType: "judgment",
      },
      matters: false,
    },
    {
      of: "a decision without a citable number",
      source: {
        ...CZECH,
        caseNumberType: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
      },
      matters: false,
    },
    { of: "a Czech act", source: STATUTE, matters: false },
    {
      of: "a Slovak act",
      source: { ...STATUTE, country: "SVK" },
      matters: false,
    },
    {
      of: "an act of the Union",
      source: { ...STATUTE, country: "EU" },
      matters: false,
    },
  ])("the style is a choice for $of: $matters", ({ matters, source }) => {
    for (const code of ["CZ", "GB", "DE"]) {
      for (const personal of [null, ...RELEASED_CITATION_STYLE_IDS]) {
        const { primary } = citationStylesFor({
          organization: null,
          personal,
          practiceJurisdictions: [{ countryCode: code, isPrimary: true }],
        });
        // What is named is always in use and always in the list.
        expect(primary.choices).toContain(primary.style);
        expect(citationStyleChoice(source, primary)).toEqual(
          matters ? primary : null,
        );
      }
    }
  });

  test("a decision without a citable number has no citation", () => {
    const source = {
      ...CZECH,
      caseNumberType: DECISION_IDENTIFIER_TYPES.SOURCE_RECORD,
    };
    expect(citePrimarySource(source, "oscola")).toBeNull();
  });
});
