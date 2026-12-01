import { describe, expect, test } from "bun:test";

import { PUBLIC_COUNTRY_CAPABILITIES } from "@stll/api-contract/public-country-capability";

import { PROVISION_CITATION_JURISDICTIONS } from "./provision-citation-profile";
import {
  admittedProfileIn,
  extractionProfileFor,
  extractionProfileIn,
  PROVISION_CITATION_ADMISSION,
  PROVISION_CITATION_PROFILES,
  provisionCitationProfileFor,
} from "./provision-citation-profiles";

describe("provision citation admission", () => {
  test("states every public country, and only those", () => {
    expect(Object.keys(PROVISION_CITATION_ADMISSION).toSorted()).toEqual(
      Object.keys(PUBLIC_COUNTRY_CAPABILITIES).toSorted(),
    );
  });

  test("gives a profile exactly to the countries not stated as no-profile", () => {
    const profiled = Object.entries(PROVISION_CITATION_ADMISSION)
      .filter(([, admission]) => admission.state !== "no-profile")
      .map(([country]) => country);
    expect(profiled.toSorted()).toEqual(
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

  test("serves no profile for a country without one", () => {
    for (const country of ["HUN", "POL", "EU", "USA", "XXX", "cze", ""]) {
      expect(provisionCitationProfileFor(country)).toBeNull();
      expect(extractionProfileFor(country)).toBeNull();
    }
  });

  test("keeps a profile that only parses away from the live readers, not from the extractor", () => {
    const registry = {
      admission: {
        CZE: { state: "admitted" },
        SVK: { state: "parses", reason: "measured, not launched" },
      },
      profiles: PROVISION_CITATION_PROFILES,
    } as const;
    expect(admittedProfileIn(registry, "SVK")).toBeNull();
    expect(extractionProfileIn(registry, "SVK")).toBe(
      PROVISION_CITATION_PROFILES.SVK,
    );
    expect(admittedProfileIn(registry, "CZE")).toBe(
      PROVISION_CITATION_PROFILES.CZE,
    );
  });
});
