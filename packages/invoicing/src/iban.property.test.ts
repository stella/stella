import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CZ_SK_BANK_CODES,
  CZ_SK_COUNTRIES,
  czSkDomesticToIban,
  parseIban,
} from "./iban";

const PREFIX_WEIGHTS = [10, 5, 8, 4, 2, 1] as const;
const ACCOUNT_WEIGHTS = [6, 3, 7, 9, 10, 5, 8, 4, 2, 1] as const;

/** Builds a valid mod-11 digit string of length `weights.length` by solving the last digit (weight 1). */
const validMod11DigitsArb = (
  weights: readonly number[],
  allowAllZero: boolean,
) =>
  fc
    .array(fc.integer({ min: 0, max: 9 }), {
      minLength: weights.length - 1,
      maxLength: weights.length - 1,
    })
    .filter((head) => {
      let sum = 0;
      for (const [index, digit] of head.entries()) {
        sum += digit * (weights[index] ?? 0);
      }
      const lastDigit = (11 - (sum % 11)) % 11;
      if (lastDigit === 10) {
        return false;
      }
      return allowAllZero || head.some((d) => d !== 0) || lastDigit !== 0;
    })
    .map((head) => {
      let sum = 0;
      for (const [index, digit] of head.entries()) {
        sum += digit * (weights[index] ?? 0);
      }
      const lastDigit = (11 - (sum % 11)) % 11;
      return [...head, lastDigit].join("");
    });

const validPrefixArb = fc.oneof(
  fc.constant(""),
  validMod11DigitsArb(PREFIX_WEIGHTS, true).map(
    (d) => d.replace(/^0+/u, "") || "0",
  ),
);

const validAccountArb = validMod11DigitsArb(ACCOUNT_WEIGHTS, false).map((d) =>
  d.replace(/^0+/u, ""),
);

const countryAndBankCodeArb = fc
  .constantFrom(...CZ_SK_COUNTRIES)
  .chain((country) =>
    fc
      .constantFrom(...CZ_SK_BANK_CODES[country])
      .map((bankCode) => ({ country, bankCode })),
  );

describe("CZ/SK domestic account to IBAN properties", () => {
  test("every valid mod-11 CZ/SK domestic account converts to a valid 24-char IBAN preserving BBAN components", async () => {
    await assertProperty(
      "every valid mod-11 CZ/SK domestic account converts to a valid 24-char IBAN preserving BBAN components",
      fc.property(
        countryAndBankCodeArb,
        validPrefixArb,
        validAccountArb,
        ({ country, bankCode }, prefix, account) => {
          const domestic =
            prefix === ""
              ? `${account}/${bankCode}`
              : `${prefix}-${account}/${bankCode}`;
          const iban = czSkDomesticToIban(domestic, country).unwrap();
          expect(iban.length).toBe(24);
          expect(iban.slice(0, 2)).toBe(country);
          expect(parseIban(iban).unwrap()).toBe(iban);
          expect(iban.slice(4, 8)).toBe(bankCode);
          expect(iban.slice(8, 14)).toBe(prefix.padStart(6, "0"));
          expect(iban.slice(14, 24)).toBe(account.padStart(10, "0"));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("mutating any single digit of a valid account base breaks mod-11 validation", async () => {
    await assertProperty(
      "mutating any single digit of a valid account base breaks mod-11 validation",
      fc.property(
        countryAndBankCodeArb,
        validAccountArb,
        fc.nat(),
        fc.integer({ min: 1, max: 9 }),
        ({ country, bankCode }, account, indexSeed, delta) => {
          const pos = indexSeed % account.length;
          const original = Number(account[pos]);
          const replacement = (original + delta) % 10;
          const mutatedAccount = `${account.slice(0, pos)}${replacement}${account.slice(pos + 1)}`;
          expect(
            czSkDomesticToIban(
              `${mutatedAccount}/${bankCode}`,
              country,
            ).isErr(),
          ).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});
