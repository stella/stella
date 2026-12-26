import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  spelledOutName,
  spelledOutText,
  spelledOutValue,
} from "./chat-local-run-shown-text";

/** Characters that draw nothing, reorder text or pass for a plain space. */
const UNDRAWN = [
  "\u0000",
  "\u00AD",
  "\u034F",
  "\u115F",
  "\u200B",
  "\u200C",
  "\u200D",
  "\u200F",
  "\u202E",
  "\u2066",
  "\u2800",
  "\u3000",
  "\u3164",
  "\uFE0F",
  "\u{E0041}",
] as const;

const piece = fc.oneof(
  fc.constantFrom(...UNDRAWN),
  fc.constantFrom("\\", "\\\\", "u{", "u{202e}", "200b}", "a", "é", "ن", "💻"),
);
const text = fc.array(piece, { maxLength: 8 }).map((pieces) => pieces.join(""));

describe("text a coding agent wrote", () => {
  test("two different names never read the same", async () => {
    await assertProperty(
      "two different names never read the same",
      fc.property(text, text, (left, right) => {
        expect(spelledOutName(left) === spelledOutName(right)).toBe(
          left === right,
        );
      }),
    );
  });

  test.each(UNDRAWN)("spells out %j between plain letters", (character) => {
    const code = (character.codePointAt(0) ?? 0).toString(16);
    expect(spelledOutName(`a${character}b`)).toBe(`a\\u{${code}}b`);
  });

  test("keeps a joiner between the letters, marks and emoji it joins", () => {
    for (const joined of ["نمی\u200Cخواهم", "👩🏽\u200D💻", "क्\u200Dष"]) {
      expect(spelledOutName(joined)).toBe(joined);
    }
  });

  test.each([
    "a\u200Dé",
    "é\u200Db",
    "é\u200C\u200Cé",
    "é\u200D",
    "\u3164\u200Dé",
  ])("spells out the joiner in %j, which joins nothing", (stray) => {
    expect(spelledOutName(stray)).not.toMatch(/[\u200C\u200D]/u);
  });

  test("draws a text's own lines and tabs, and spells a lone return", () => {
    expect(spelledOutText("a\r\nb\n\tc\rd")).toBe("a\r\nb\n\tc\\u{d}d");
  });

  test("reaches every text and name in a value", () => {
    expect(
      spelledOutValue({ "a\u200Bb": ["c\u200Bd", { e: "f\u200Bg" }, 1, null] }),
    ).toEqual({
      "a\\u{200b}b": ["c\\u{200b}d", { e: "f\\u{200b}g" }, 1, null],
    });
  });
});
