import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";

import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import {
  decisionCitationTracking,
  ecliOnlyCitationJurisdictions,
  servedCitationCount,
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
      outgoing: "partly_tracked",
    });
  });

  test("support for every citing jurisdiction is still partial evidence", () => {
    for (const country of ["CZE", "SVK", "EU"]) {
      expect(decisionCitationTracking(country)).toEqual({
        incoming: "partly_tracked",
        outgoing: "partly_tracked",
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

test("a jurisdiction linked only by ECLI is named from both ends", () => {
  expect(ecliOnlyCitationJurisdictions("CZE", "outgoing")).toEqual(["COE"]);
  expect(ecliOnlyCitationJurisdictions("CZE", "incoming")).toEqual([]);
  expect(ecliOnlyCitationJurisdictions("COE", "incoming")).toContain("CZE");
  expect(ecliOnlyCitationJurisdictions("COE", "outgoing")).toEqual([]);
  expect(ecliOnlyCitationJurisdictions("XXX", "outgoing")).toEqual([]);
});

test("all decision answers withhold zero and retain positive lower bounds", () => {
  for (const country of [...CASE_LAW_JURISDICTIONS, "XXX"]) {
    expect(servedCitationCount({ country, count: 0 })).toBeNull();
    expect(servedCitationCount({ country, count: 2 })).toBe(2);
  }
});
