import { describe, expect, test } from "bun:test";

import {
  isLicenceNumberShape,
  licenceTypeCodeOf,
  normalizeLicenceNumber,
  validateIco,
  validateLicenceNumber,
} from "./validation.js";

describe("licence numbers", () => {
  test("strip the separators people type", () => {
    expect(normalizeLicenceNumber(" 119 900-029 ")).toBe("119900029");
    expect(normalizeLicenceNumber("319.900.045")).toBe("319900045");
  });

  test("are nine digits starting with a licence type code", () => {
    expect(validateLicenceNumber("119900029")).toBe(true);
    expect(validateLicenceNumber("329900045")).toBe(true);
    expect(isLicenceNumberShape("999900029")).toBe(true);
    expect(validateLicenceNumber("999900029")).toBe(false);
    expect(validateLicenceNumber("11990002")).toBe(false);
    expect(validateLicenceNumber("1199000290")).toBe(false);
    expect(validateLicenceNumber("11990002a")).toBe(false);
  });

  test("name their licence type", () => {
    expect(licenceTypeCodeOf("179900011")).toBe("17");
    expect(licenceTypeCodeOf("159900011")).toBeNull();
  });
});

describe("holder IČO", () => {
  test("uses the Czech MOD-11 check", () => {
    expect(validateIco("99000008")).toBe(true);
    expect(validateIco("99000009")).toBe(false);
  });
});
