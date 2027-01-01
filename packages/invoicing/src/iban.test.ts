import { describe, expect, test } from "bun:test";

import {
  czSkDomesticToIban,
  normalizeCzSkCountry,
  normalizeIban,
  parseIban,
} from "./iban";

describe("IBAN normalization", () => {
  test("uppercases and removes formatting whitespace", () => {
    expect(normalizeIban("cz33 0100 0000 0000 0297 0297")).toBe(
      "CZ3301000000000002970297",
    );
  });

  test("checks the country-specific length before accepting the checksum", () => {
    expect(normalizeIban("CZ330100000000000297029")).toBeNull();
    expect(normalizeIban("DE8937040044053201300")).toBeNull();
    expect(normalizeIban("CZ3301000000000002970297")).toBe(
      "CZ3301000000000002970297",
    );
  });

  test("rejects an invalid MOD 97 checksum", () => {
    expect(normalizeIban("CZ3401000000000002970297")).toBeNull();
    const result = parseIban("CZ3401000000000002970297");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toBe("IBAN checksum is invalid");
    }
  });

  test("rejects unknown country prefixes and non IBAN characters", () => {
    expect(normalizeIban("ZZ3301000000000002970297")).toBeNull();
    expect(normalizeIban("GA8900000000000000000000000")).toBeNull();
    expect(normalizeIban("CZ33010000000000029702-7")).toBeNull();
  });

  test("accepts registry countries added to the supported length table", () => {
    expect(normalizeIban("HN88CABF00000000000250005469")).toBe(
      "HN88CABF00000000000250005469",
    );
    expect(normalizeIban("YE15CBYE0001018861234567891234")).toBe(
      "YE15CBYE0001018861234567891234",
    );
  });

  test("accepts Brazil's current registry format", () => {
    expect(normalizeIban("BR6699999A03000010009795493C1")).toBe(
      "BR6699999A03000010009795493C1",
    );
  });
});

describe("CZ/SK domestic account to IBAN conversion", () => {
  test("converts known Czech and Slovak domestic accounts to canonical IBANs", () => {
    expect(czSkDomesticToIban("19-2000145399/0800", "CZ").unwrap()).toBe(
      "CZ6508000000192000145399",
    );
    expect(czSkDomesticToIban("2970297/0100", "CZ").unwrap()).toBe(
      "CZ3301000000000002970297",
    );
    expect(czSkDomesticToIban(" 19 - 2000145399 / 0800 ", "CZ").unwrap()).toBe(
      "CZ6508000000192000145399",
    );
    expect(czSkDomesticToIban("2918599669/1100", "SK").unwrap()).toBe(
      "SK9611000000002918599669",
    );
    expect(czSkDomesticToIban("19-8742637541/0900", "SK").unwrap()).toBe(
      "SK6209000000198742637541",
    );
  });

  test("rejects invalid modulo-11 checksums on prefix or account", () => {
    const badPrefix = czSkDomesticToIban("18-2000145399/0800", "CZ");
    expect(badPrefix.isErr()).toBe(true);
    if (badPrefix.isErr()) {
      expect(badPrefix.error.message).toBe(
        "Domestic CZ/SK account prefix checksum is invalid",
      );
    }

    const badAccount = czSkDomesticToIban("19-2000145398/0800", "CZ");
    expect(badAccount.isErr()).toBe(true);
    if (badAccount.isErr()) {
      expect(badAccount.error.message).toBe(
        "Domestic CZ/SK account number checksum is invalid",
      );
    }
  });

  test("rejects malformed formats, zero account, and zero bank code", () => {
    for (const bad of [
      "",
      "1234567-2000145399/0800",
      "19-12345678901/0800",
      "19-2000145399/800",
      "19-2000145399/08000",
      "2000145399",
      "000000/0800",
      "19-2000145399/0000",
      "CZ6508000000192000145399",
    ]) {
      expect(czSkDomesticToIban(bad, "CZ").isErr()).toBe(true);
    }
  });

  test("rejects cross-country CZ/SK bank codes", () => {
    const czCodeUnderSk = czSkDomesticToIban("19-2000145399/0800", "SK");
    expect(czCodeUnderSk.isErr()).toBe(true);
    if (czCodeUnderSk.isErr()) {
      expect(czCodeUnderSk.error.message).toBe(
        "Domestic bank code 0800 is not valid for SK",
      );
    }

    const skCodeUnderCz = czSkDomesticToIban("2918599669/0900", "CZ");
    expect(skCodeUnderCz.isErr()).toBe(true);
    if (skCodeUnderCz.isErr()) {
      expect(skCodeUnderCz.error.message).toBe(
        "Domestic bank code 0900 is not valid for CZ",
      );
    }
  });

  test("normalizes CZ/SK country codes", () => {
    expect(normalizeCzSkCountry("cz")).toBe("CZ");
    expect(normalizeCzSkCountry(" SK ")).toBe("SK");
    expect(normalizeCzSkCountry("DE")).toBeNull();
    expect(normalizeCzSkCountry(null)).toBeNull();
    expect(normalizeCzSkCountry(undefined)).toBeNull();
  });
});
