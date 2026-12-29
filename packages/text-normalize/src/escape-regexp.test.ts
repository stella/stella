import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { regExpEscape } from "./escape-regexp.js";

describe("regExpEscape", () => {
  // Outputs of native `RegExp.escape` for each branch of the spec algorithm.
  test.each([
    ["", ""],
    ["a", "\\x61"],
    ["Z9", "\\x5a9"],
    ["9a", "\\x39a"],
    ["_a", "_a"],
    ["a.b*c", "\\x61\\.b\\*c"],
    ["/path/", "\\/path\\/"],
    ["[x]{1}(y)|z", "\\[x\\]\\{1\\}\\(y\\)\\|z"],
    ["^$\\?+", "\\^\\$\\\\\\?\\+"],
    [
      "_-,=<>#&!%:;@~'`\"",
      "_\\x2d\\x2c\\x3d\\x3c\\x3e\\x23\\x26\\x21\\x25\\x3a\\x3b\\x40\\x7e\\x27\\x60\\x22",
    ],
    [
      String.fromCodePoint(0x5f, 0x20, 0xa0, 0x20_28, 0x30_00, 0xfe_ff),
      "_\\x20\\xa0\\u2028\\u3000\\ufeff",
    ],
    ["\t\n\v\f\r", "\\t\\n\\v\\f\\r"],
    ["č§ü", "č§ü"],
    ["😀", "😀"],
    [`${String.fromCodePoint(0xd8_00)}x`, "\\ud800x"],
    [`_${String.fromCodePoint(0xdf_ff)}`, "_\\udfff"],
  ])("escapes %j as native RegExp.escape does", (value, escaped) => {
    expect(regExpEscape(value)).toBe(escaped);
  });

  test("regExpEscape matches the literal text, also inside a character class", async () => {
    await assertProperty(
      "regExpEscape matches the literal text, also inside a character class",
      fc.property(fc.string({ unit: "binary" }), (value) => {
        const escaped = regExpEscape(value);

        expect(new RegExp(`^${escaped}$`, "u").test(value)).toBe(true);
        const anyOf = new RegExp(`^[${escaped}]$`, "u");
        for (const character of value) {
          expect(anyOf.test(character)).toBe(true);
        }
      }),
    );
  });
});
