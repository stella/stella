import { describe, expect, test } from "bun:test";

import { decisionDocketGrammarForJurisdiction } from "@stll/api-contract/decision-docket-grammar";
import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import { parseStatuteQuery } from "@stll/api-contract/statute-query-intent";

import { REGION_BY_COUNTRY } from "@/features/case-law/case-law-jurisdiction";
import {
  isPublicStatuteCountry,
  STATUTE_COUNTRIES,
} from "@/lib/statutes/statute-route";
import {
  LAW_HOME_JURISDICTION_CODES,
  lawHomeDescriptor,
  type LawScope,
  statuteCountryOf,
} from "@/routes/law/-law-home/jurisdictions.logic";

const ALL_SCOPES: readonly LawScope[] = ["decisions", "statutes"];

describe("law home jurisdictions", () => {
  test("every supported case-law jurisdiction has a descriptor", () => {
    expect(Object.keys(REGION_BY_COUNTRY).toSorted()).toEqual(
      LAW_HOME_JURISDICTION_CODES.toSorted(),
    );
  });

  test("the statutes scope is exactly the statutes browser's coverage", () => {
    const withStatutes: string[] = LAW_HOME_JURISDICTION_CODES.filter((code) =>
      lawHomeDescriptor(code)?.scopes.some(
        (scope: LawScope) => scope === "statutes",
      ),
    );
    const browserCountries = Object.keys(STATUTE_COUNTRIES)
      .filter(isPublicStatuteCountry)
      .map((segment) => segment.toUpperCase())
      .toSorted();

    expect([...withStatutes].toSorted()).toEqual(browserCountries);
  });

  test("a listed scope has examples and an unlisted one has none", () => {
    for (const code of LAW_HOME_JURISDICTION_CODES) {
      const descriptor = lawHomeDescriptor(code);
      expect(descriptor).not.toBeNull();
      if (descriptor === null) {
        continue;
      }
      const { examples, scopes } = descriptor;
      for (const scope of ALL_SCOPES) {
        const listed = scopes.some((offered: LawScope) => offered === scope);
        const count = examples[scope].length;

        expect({ code, scope, listed, hasExamples: count > 0 }).toEqual({
          code,
          scope,
          listed,
          hasExamples: listed,
        });
      }
    }
  });

  test("every decision example parses as an identifier", () => {
    for (const code of LAW_HOME_JURISDICTION_CODES) {
      const descriptor = lawHomeDescriptor(code);
      expect(descriptor).not.toBeNull();
      if (descriptor === null) {
        continue;
      }
      for (const example of descriptor.examples.decisions) {
        const grammar = decisionDocketGrammarForJurisdiction(code);
        expect({
          example,
          type: parseDecisionQuery(example, { grammar }).type,
        }).toEqual({ example, type: "identifier" });
      }
    }
  });

  test("every statute example parses as an act reference", () => {
    for (const code of LAW_HOME_JURISDICTION_CODES) {
      const descriptor = lawHomeDescriptor(code);
      expect(descriptor).not.toBeNull();
      if (descriptor === null) {
        continue;
      }
      const examples = descriptor.examples.statutes;
      if (examples.length === 0) {
        continue;
      }
      const country = statuteCountryOf(code);
      expect(country).not.toBeNull();
      if (country === null) {
        continue;
      }

      for (const example of examples) {
        expect({
          example,
          type: parseStatuteQuery(country, example).type,
        }).toEqual({ example, type: "act" });
      }
    }
  });

  test("statuteCountryOf answers only for jurisdictions the browser covers", () => {
    expect(statuteCountryOf("CZE")).toBe("cze");
    expect(statuteCountryOf("SVK")).toBe("svk");
    expect(statuteCountryOf("POL")).toBeNull();
    expect(statuteCountryOf("EU")).toBeNull();
    expect(statuteCountryOf(undefined)).toBeNull();
  });
});
