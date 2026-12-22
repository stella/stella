import { describe, expect, test } from "bun:test";

import { jurisdictionChange, suggestedCountryCodes } from "@/lib/jurisdictions";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";

describe("jurisdiction suggestions", () => {
  test("ranks detected country, browser region, then email country", () => {
    expect(
      suggestedCountryCodes({
        browserRegion: "PT",
        detectedCountry: "CZ",
        email: "lawyer@example.de",
      }),
    ).toEqual(["CZ", "PT", "DE"]);
  });

  test("deduplicates equivalent country signals", () => {
    expect(
      suggestedCountryCodes({
        browserRegion: "pt",
        detectedCountry: "PT",
        email: "lawyer@example.pt",
      }),
    ).toEqual(["PT"]);
  });

  test("does not infer a country from a regionless UI locale", () => {
    expect(
      suggestedCountryCodes({
        email: "lawyer@example.com",
      }),
    ).toEqual([]);
  });
});

describe("jurisdiction changes", () => {
  const CZ: PracticeJurisdiction = { countryCode: "CZ", isPrimary: true };
  const SK: PracticeJurisdiction = { countryCode: "SK", isPrimary: false };

  test("names only the countries added and removed", () => {
    expect(jurisdictionChange({ from: [], to: [CZ] })).toEqual({
      add: ["CZ"],
      remove: [],
    });
    expect(jurisdictionChange({ from: [CZ], to: [CZ, SK] })).toEqual({
      add: ["SK"],
      remove: [],
    });
    expect(jurisdictionChange({ from: [CZ, SK], to: [CZ] })).toEqual({
      add: [],
      remove: ["SK"],
    });
  });

  test("leaves the next primary to the server when the primary is removed", () => {
    expect(
      jurisdictionChange({ from: [CZ, SK], to: [{ ...SK, isPrimary: true }] }),
    ).toEqual({ add: [], remove: ["CZ"] });
  });

  test("names a chosen primary, also in a first selection", () => {
    const chosen: PracticeJurisdiction[] = [
      { ...CZ, isPrimary: false },
      { ...SK, isPrimary: true },
    ];
    expect(jurisdictionChange({ from: [CZ, SK], to: chosen })).toEqual({
      add: [],
      remove: [],
      primary: "SK",
    });
    expect(jurisdictionChange({ from: [], to: chosen })).toEqual({
      add: ["CZ", "SK"],
      remove: [],
      primary: "SK",
    });
  });
});
