import { expect, test } from "bun:test";

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import { listAdapters } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import {
  CITATION_COURT_COUNTRY_HOLDINGS,
  CITATION_RESOLUTION_JURISDICTION_POLICY,
  citationCourtCountryReachRows,
  citationResolutionPolicyRows,
  graphCitationReachFor,
  resolvableJurisdictionsFrom,
} from "@/api/lib/case-law/citation-jurisdiction-policy";
import type { CitationResolutionJurisdictionPolicy } from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";

test("graph reach covers exactly the ordinary and named graph citers of every holder", () => {
  const sources = (jurisdiction: CaseLawJurisdiction) => {
    const reach = graphCitationReachFor({
      jurisdiction,
      decisionDate: "1990-01-01",
      identifierType: null,
    });
    return new Set([
      ...(reach?.citingCountries ?? []),
      ...(reach?.courtCountryCues.map((cue) => cue.split(":")[0]) ?? []),
    ]);
  };
  for (const holder of CASE_LAW_JURISDICTIONS) {
    const expected = CASE_LAW_JURISDICTIONS.filter((citing) => {
      const policy = CITATION_RESOLUTION_JURISDICTION_POLICY[citing];
      return (
        citationModeOf(citing) === CITATION_MODE.GRAPH &&
        (holder === citing ||
          policy.alsoResolvesTo.some((target) => target === holder) ||
          policy.alsoResolvesToWhenNamed.some(
            (marker) =>
              CITATION_COURT_COUNTRY_HOLDINGS[marker].jurisdiction === holder,
          ))
      );
    });
    expect(sources(holder), holder).toEqual(new Set(expected));
  }
  expect(sources("USA").size).toBe(0);
  expect(sources("CZE")).toEqual(new Set(["CZE", "SVK"]));
  expect(sources("SVK")).toEqual(new Set(["CZE", "SVK"]));
});

test("Slovak citations reach Czech holders only by name and the CSK holding ends in 1993", () => {
  const reach = (decisionDate: string) =>
    graphCitationReachFor({
      jurisdiction: "CZE",
      decisionDate,
      identifierType: null,
    });
  const historical = reach("1992-12-31");
  expect(historical?.citingCountries).toEqual(["CZE"]);
  expect(historical?.courtCountryCues).toContain("SVK:CSK");
  for (const date of ["1993-01-01", "1993-01-02"]) {
    expect(reach(date)).toEqual({
      citingCountries: ["CZE"],
      courtCountryCues: ["CZE:CZE", "SVK:CZE"],
    });
  }
});

/**
 * The policy map is total over `CaseLawJurisdiction` by construction, so a
 * jurisdiction cannot be added to that union without declaring what its
 * citations may reach. What the compiler cannot see is the other direction:
 * the union is only the source of truth while it still describes the sources
 * that actually run. A registry that grows a jurisdiction the list does not
 * hold, or a list that keeps one no registered source publishes for, is the
 * drift these two assertions exist to catch — declared set against exercised
 * set, both ways.
 */

test("every registered source publishes for a declared jurisdiction", () => {
  const registered = new Set(listAdapters().map(({ country }) => country));
  const declared = new Set<string>(CASE_LAW_JURISDICTIONS);
  expect([...registered].filter((country) => !declared.has(country))).toEqual(
    [],
  );
});

/**
 * Jurisdictions declared before the source that will publish for them.
 *
 * The union is what forces the per-jurisdiction decisions (index group,
 * morphology language, docket grammar, court weights, citation reach) to be
 * authored, and those decisions have to exist before an adapter can write a
 * row anything reads correctly. So a jurisdiction is admitted here for the
 * window between its declaration and its adapter, and the entry is deleted in
 * the change that registers that adapter. An entry is a named, reviewable
 * exception; its absence is what keeps the assertion below a drift guard.
 */
const DECLARED_AHEAD_OF_A_SOURCE: readonly CaseLawJurisdiction[] = ["USA"];

test("a jurisdiction is only excused a source while it is named here", () => {
  // A stale exception would silently excuse a jurisdiction whose source has
  // since landed, or one no longer declared at all.
  const registered = new Set<string>(
    listAdapters().map(({ country }) => country),
  );
  for (const jurisdiction of DECLARED_AHEAD_OF_A_SOURCE) {
    expect([jurisdiction, registered.has(jurisdiction)]).toEqual([
      jurisdiction,
      false,
    ]);
    expect(CASE_LAW_JURISDICTIONS).toContain(jurisdiction);
  }
});

test("every declared jurisdiction has a registered source", () => {
  const registered = new Set<string>(
    listAdapters().map(({ country }) => country),
  );
  expect(
    CASE_LAW_JURISDICTIONS.filter(
      (jurisdiction) =>
        !registered.has(jurisdiction) &&
        !DECLARED_AHEAD_OF_A_SOURCE.includes(jurisdiction),
    ),
  ).toEqual([]);
});

test("every declared jurisdiction resolves into its own corpus", () => {
  // Derived rather than declared, so a policy cannot omit it by accident: a
  // jurisdiction that could not reach its own decisions would resolve nothing.
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    expect(resolvableJurisdictionsFrom(jurisdiction)).toContain(jurisdiction);
  }
});

test("a jurisdiction never declares itself as its own supranational reach", () => {
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    const policy: CitationResolutionJurisdictionPolicy =
      CITATION_RESOLUTION_JURISDICTION_POLICY[jurisdiction];
    expect(policy.alsoResolvesTo).not.toContain(jurisdiction);
    expect(policy.alsoResolvesToByEcli).not.toContain(jurisdiction);
  }
});

test("the declared cross-jurisdiction reach is exact", () => {
  const national: CitationResolutionJurisdictionPolicy = {
    alsoResolvesTo: [],
    alsoResolvesToByEcli: [],
    alsoResolvesToWhenNamed: [],
  };
  const european: CitationResolutionJurisdictionPolicy = {
    alsoResolvesTo: ["EU"],
    alsoResolvesToByEcli: ["COE"],
    alsoResolvesToWhenNamed: [],
  };
  const declared: Record<
    CaseLawJurisdiction,
    CitationResolutionJurisdictionPolicy
  > = CITATION_RESOLUTION_JURISDICTION_POLICY;
  expect(declared).toEqual({
    AUT: european,
    BRA: national,
    ESP: european,
    COE: national,
    CZE: { ...european, alsoResolvesToWhenNamed: ["SVK"] },
    EU: { ...national, alsoResolvesToByEcli: ["COE"] },
    GBR: european,
    HUN: european,
    ITA: european,
    POL: european,
    SVK: { ...european, alsoResolvesToWhenNamed: ["CZE", "CSK"] },
    USA: national,
  });
});

test("only an ECLI reaches the Court of Human Rights from another jurisdiction", () => {
  const citers = (identifierType: DecisionIdentifierType | null) =>
    graphCitationReachFor({
      jurisdiction: "COE",
      decisionDate: "2018-04-05",
      identifierType,
    })?.citingCountries.toSorted();
  expect(citers(DECISION_IDENTIFIER_TYPES.ECLI)).toEqual([
    "AUT",
    "COE",
    "CZE",
    "ESP",
    "EU",
    "GBR",
    "HUN",
    "ITA",
    "POL",
    "SVK",
  ]);
  for (const type of [
    null,
    ...Object.values(DECISION_IDENTIFIER_TYPES).filter(
      (candidate) => candidate !== DECISION_IDENTIFIER_TYPES.ECLI,
    ),
  ]) {
    expect(citers(type), String(type)).toEqual(["COE"]);
  }
});

test("a named state opens only a reach the declared one lacks", () => {
  // A marker naming a state the citing jurisdiction already reaches is read
  // anyway (it restricts); declaring it here would only read as if it opened
  // something.
  for (const citing of CASE_LAW_JURISDICTIONS) {
    for (const courtCountry of CITATION_RESOLUTION_JURISDICTION_POLICY[citing]
      .alsoResolvesToWhenNamed) {
      expect(resolvableJurisdictionsFrom(citing)).not.toContain(
        CITATION_COURT_COUNTRY_HOLDINGS[courtCountry].jurisdiction,
      );
    }
  }
});

test("the markers each jurisdiction reads, and where they reach, are exact", () => {
  expect(
    citationCourtCountryReachRows().map(
      ({ citing, courtCountry, jurisdiction, decidedBefore }) =>
        `${citing}:${courtCountry} -> ${jurisdiction} before ${String(decidedBefore)}`,
    ),
  ).toEqual([
    "CZE:CZE -> CZE before null",
    "CZE:SVK -> SVK before null",
    "CZE:CSK -> CZE before 1993-01-01",
    "SVK:CZE -> CZE before null",
    "SVK:SVK -> SVK before null",
    "SVK:CSK -> CZE before 1993-01-01",
  ]);
});

test("the SQL policy rows cover exactly the declared jurisdictions", () => {
  // The resolver joins a batch row to its reach on this list. A jurisdiction
  // missing from it is not resolved against a default; it drops out of the
  // batch, so the omission would show up as unexamined work rather than as
  // wrong edges. The assertion keeps it from showing up at all.
  expect(
    citationResolutionPolicyRows()
      .map(({ jurisdiction }) => jurisdiction)
      .toSorted(),
  ).toEqual([...CASE_LAW_JURISDICTIONS].toSorted());
});
