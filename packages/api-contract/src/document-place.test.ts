import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { blockAtPlace, documentPlaceKey } from "./document-place";

const placeOf = (texts: readonly string[], index: number) => {
  const key = documentPlaceKey(texts[index] ?? "");
  return {
    key,
    nth: texts.slice(0, index).filter((text) => documentPlaceKey(text) === key)
      .length,
  };
};

describe("a place in a document", () => {
  test("leads back to the paragraph it was taken from", async () => {
    await assertProperty(
      "document-place.round-trip",
      fc.property(
        fc.array(fc.constantFrom("Cena", "2. Cena", "Lhůta 14 dnů", "(a) x"), {
          minLength: 1,
          maxLength: 12,
        }),
        fc.nat(),
        (texts, pick) => {
          const index = pick % texts.length;
          const blocks = texts.map((text, id) => ({ id, text }));
          expect(blockAtPlace(blocks, placeOf(texts, index))?.id).toBe(index);
        },
      ),
    );
  });

  test.each([
    [
      "a non-breaking space",
      "Cena činí 24 000 Kč.",
      "Cena činí\u00a024\u00a0000 Kč.",
    ],
    ["a tab after the number", "(a) Place a sign", "\t(a)\tPlace a sign"],
    ["a soft hyphen", "by-law", "by\u2011law"],
    ["a new number", "3. Záruka", "4. Záruka"],
    ["a new number in brackets", "(3) Záruka", "(3a) Záruka"],
    ["a Roman number", "(iii) Záruka", "(iv) Záruka"],
  ])("does not depend on %s", (_, one, other) => {
    expect(documentPlaceKey(one)).toBe(documentPlaceKey(other));
  });

  test("falls back to the last one alike, and to none", () => {
    const blocks = [{ text: "Cena" }, { text: "Lhůta" }, { text: "Cena" }];
    const key = documentPlaceKey("Cena");
    expect(blockAtPlace(blocks, { key, nth: 5 })).toBe(blocks.at(2) ?? null);
    expect(blockAtPlace(blocks, { key: "Pokuta", nth: 0 })).toBeNull();
  });
});
