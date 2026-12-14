import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";

import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import {
  decisionCitationTracking,
  servedCitationCount,
  unlinkedCitationJurisdictions,
} from "@/api/lib/case-law/decision-citation-tracking";

describe("decisionCitationTracking", () => {
  test("a country whose citations stay out of the graph is tracked neither way", () => {
    const outside = CASE_LAW_JURISDICTIONS.filter(
      (country) => citationModeOf(country) !== CITATION_MODE.GRAPH,
    );
    expect(outside.length).toBeGreaterThan(0);
    for (const country of outside) {
      expect(decisionCitationTracking(country)).toEqual({
        incoming: "not_tracked",
        outgoing: "not_tracked",
      });
    }
  });

  test("national courts' citations to the European Court of Human Rights are not counted as read", () => {
    expect(decisionCitationTracking("COE")).toEqual({
      incoming: "partly_tracked",
      outgoing: "tracked",
    });
  });

  test("a country whose every citing jurisdiction is in the graph is tracked", () => {
    for (const country of ["CZE", "SVK", "EU"]) {
      expect(decisionCitationTracking(country)).toEqual({
        incoming: "tracked",
        outgoing: "tracked",
      });
    }
  });

  test("an unknown country is not tracked", () => {
    expect(decisionCitationTracking("XXX")).toEqual({
      incoming: "not_tracked",
      outgoing: "not_tracked",
    });
  });
});

test("a jurisdiction whose citations stay text is named from both ends", () => {
  expect(unlinkedCitationJurisdictions("CZE", "outgoing")).toEqual(["COE"]);
  expect(unlinkedCitationJurisdictions("CZE", "incoming")).toEqual([]);
  expect(unlinkedCitationJurisdictions("COE", "incoming")).toContain("CZE");
  expect(unlinkedCitationJurisdictions("COE", "outgoing")).toEqual([]);
  expect(unlinkedCitationJurisdictions("XXX", "outgoing")).toEqual([]);
});

test("a decision is cited zero times only where its citing decisions are read", () => {
  expect(servedCitationCount({ country: "CZE", count: 0 })).toBe(0);
  expect(servedCitationCount({ country: "USA", count: 0 })).toBeNull();
  expect(servedCitationCount({ country: "COE", count: 0 })).toBeNull();
  expect(servedCitationCount({ country: "COE", count: 2 })).toBe(2);
});
