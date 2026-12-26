import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  COURT_NAME_REGISTRY,
  courtAbbreviation,
  isKnownCourtAbbreviation,
} from "./case-law-court-abbreviations";
import { ECLI_COURT_REGISTRY } from "./case-law-courts";
import type { RegisteredCourt } from "./case-law-courts";
import {
  CASE_LAW_JURISDICTIONS,
  CASE_LAW_REGION_BY_JURISDICTION,
} from "./case-law-jurisdictions";
import { SK_COURT_TIERS } from "./sk-court-tiers";

test("every registered ECLI court has one shared short code with and without its identifier", () => {
  for (const [jurisdiction, courts] of Object.entries(ECLI_COURT_REGISTRY)) {
    const country =
      jurisdiction === "CE"
        ? "COE"
        : CASE_LAW_JURISDICTIONS.find(
            (candidate) =>
              CASE_LAW_REGION_BY_JURISDICTION[candidate] === jurisdiction,
          );
    if (!country) {
      panic(`Missing country for ${jurisdiction}`);
    }
    for (const [code, court] of Object.entries<RegisteredCourt>(courts)) {
      expect(court.shortCode, code).not.toBe("");
      expect(
        isKnownCourtAbbreviation({ country, token: court.shortCode }),
      ).toBe(true);
      expect(
        courtAbbreviation({
          country,
          court: court.name,
          ecli: `ECLI:${jurisdiction}:${code}:2024:1`,
        }),
        code,
      ).toBe(court.shortCode);
      expect(courtAbbreviation({ country, court: court.name }), code).toBe(
        court.shortCode,
      );
    }
  }
});

test("every registered jurisdiction court pattern carries a short code", () => {
  for (const [jurisdiction, courts] of Object.entries(COURT_NAME_REGISTRY)) {
    for (const court of courts) {
      expect(court.shortCode, jurisdiction).not.toBe("");
    }
  }
});

test("every publisher Slovak court type resolves its registered short code", () => {
  for (const [name, registeredCourt] of Object.entries(SK_COURT_TIERS)) {
    expect(courtAbbreviation({ country: "SVK", court: name })).toBe(
      registeredCourt.shortCode,
    );
    expect(
      courtAbbreviation({ country: "SVK", court: `${name} Bratislava` }),
    ).toBe(registeredCourt.shortCode);
  }
});

test("every existing jurisdiction retains its court label for arbitrary ECLIs when Spain is added", async () => {
  const countries = CASE_LAW_JURISDICTIONS.filter(
    (country) => country !== "ESP",
  );
  const identifiers = fc.oneof(
    fc.string(),
    fc.constantFrom(
      "ECLI:ES:TC:2024:77",
      "ECLI:CZ:NS:2024:1",
      "ECLI:PL:WSAW:2024:1",
      "ECLI:EU:C:2024:1",
    ),
    fc.string().map((suffix) => `ECLI:ES:TC:${suffix}`),
    fc.string().map((code) => `ECLI:ES:${code}:2024:1`),
  );
  await assertProperty(
    "every existing jurisdiction retains its court label for arbitrary ECLIs when Spain is added",
    fc.property(identifiers, fc.string(), (ecli, name) => {
      // Before Spanish registration, ES was an unknown issuer. Other issuers
      // already supplied a country-independent chip ahead of the local name.
      const priorChip = ecli.startsWith("ECLI:ES:")
        ? undefined
        : courtAbbreviation({ country: "", court: "", ecli });
      for (const country of countries) {
        for (const court of [
          name,
          "Nejvyšší soud",
          "Tribunal Constitucional",
        ]) {
          const expected = priorChip ?? courtAbbreviation({ country, court });
          expect(courtAbbreviation({ country, court, ecli }), country).toBe(
            expected,
          );
        }
      }
    }),
  );
});
