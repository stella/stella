import { describe, expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";

import {
  ADMITTED_PROVISION_JURISDICTIONS,
  PROVISION_CITATION_ADMISSION,
  PROVISION_CITATION_JURISDICTIONS,
} from "./provision-citation-profile";
import {
  admittedProfileIn,
  extractionProfileFor,
  extractionProfileIn,
  PROVISION_CITATION_PROFILES,
  provisionCitationProfileFor,
} from "./provision-citation-profiles";

describe("provision citation admission", () => {
  test("states every case-law jurisdiction, and only those", () => {
    expect(Object.keys(PROVISION_CITATION_ADMISSION).toSorted()).toEqual(
      [...CASE_LAW_JURISDICTIONS].toSorted(),
    );
  });

  test("derives the profiled and admitted lists from the map", () => {
    expect(PROVISION_CITATION_JURISDICTIONS).toEqual(["CZE", "SVK"]);
    expect(ADMITTED_PROVISION_JURISDICTIONS).toEqual(["CZE", "SVK"]);
    expect(Object.keys(PROVISION_CITATION_PROFILES).toSorted()).toEqual(
      [...PROVISION_CITATION_JURISDICTIONS].toSorted(),
    );
  });

  test("serves Czech and Slovak to the live readers", () => {
    expect(provisionCitationProfileFor("CZE")).toBe(
      PROVISION_CITATION_PROFILES.CZE,
    );
    expect(provisionCitationProfileFor("SVK")).toBe(
      PROVISION_CITATION_PROFILES.SVK,
    );
  });

  test("serves no profile for a jurisdiction without one", () => {
    for (const jurisdiction of ["HUN", "POL", "EU", "USA", "XXX", "cze", ""]) {
      expect(provisionCitationProfileFor(jurisdiction)).toBeNull();
      expect(extractionProfileFor(jurisdiction)).toBeNull();
    }
  });

  test("keeps a profile that only parses away from the live readers, not from the extractor", () => {
    const registry = {
      profiled: ["CZE", "SVK"],
      admitted: ["CZE"],
      profiles: PROVISION_CITATION_PROFILES,
    };
    expect(admittedProfileIn(registry, "SVK")).toBeNull();
    expect(extractionProfileIn(registry, "SVK")).toBe(
      PROVISION_CITATION_PROFILES.SVK,
    );
    expect(admittedProfileIn(registry, "CZE")).toBe(
      PROVISION_CITATION_PROFILES.CZE,
    );
  });
});
