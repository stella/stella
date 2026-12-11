import { describe, expect, test } from "bun:test";

import {
  normalizeKrsNumber,
  validateKrsNumber,
  validateNip,
  validateRegon,
} from "./validation.js";

describe("normalizeKrsNumber", () => {
  test("strips whitespace", () => {
    expect(normalizeKrsNumber(" 0001946283 ")).toBe("0001946283");
    expect(normalizeKrsNumber("0001946283\n")).toBe("0001946283");
    expect(normalizeKrsNumber("0001 946 283")).toBe("0001946283");
  });
});

describe("Polish alternate registry identifiers", () => {
  test("validates NIP checksums", () => {
    expect(validateNip("7824165930")).toBe(true);
    expect(validateNip("7824165931")).toBe(false);
  });

  test("accepts national REGON values and their KRS zero-padded form", () => {
    expect(validateRegon("302518476")).toBe(true);
    expect(validateRegon("30251847600000")).toBe(true);
    expect(validateRegon("30251847700000")).toBe(false);
  });
});

describe("validateKrsNumber", () => {
  test("accepts well-formed 10-digit KRS numbers", () => {
    // Synthetic, registered to no one
    expect(validateKrsNumber("0001946283")).toBe(true);
    // Orlen SA
    expect(validateKrsNumber("0000028860")).toBe(true);
    // Caritas Polska (association register)
    expect(validateKrsNumber("0000198645")).toBe(true);
  });

  test("rejects non-10-digit lengths", () => {
    // Crucial: we do NOT pad shorter inputs. "1946283" is ambiguous and
    // must fall through to a validation error, not be silently
    // padded to "0001946283".
    expect(validateKrsNumber("1946283")).toBe(false);
    expect(validateKrsNumber("001946283")).toBe(false);
    expect(validateKrsNumber("00019462830")).toBe(false);
    expect(validateKrsNumber("")).toBe(false);
  });

  test("rejects non-digit characters", () => {
    expect(validateKrsNumber("000000abcd")).toBe(false);
    expect(validateKrsNumber("0001-946283")).toBe(false);
    expect(validateKrsNumber("000194.283")).toBe(false);
  });

  test("normalises whitespace before checking length", () => {
    expect(validateKrsNumber(" 0001946283 ")).toBe(true);
    expect(validateKrsNumber("0001 946 283")).toBe(true);
  });
});
