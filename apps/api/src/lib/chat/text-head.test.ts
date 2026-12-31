import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { cutTexts, headOf } from "@/api/lib/chat/text-head";

test("headOf is the longest start of whole characters that fits", async () => {
  await assertProperty(
    "headOf is the longest start of whole characters that fits",
    fc.property(
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.integer({ min: -10, max: 90 }),
      (text, max) => {
        const head = headOf(text, max);
        let whole = "";
        for (const character of text) {
          if (whole.length + character.length > max) {
            break;
          }
          whole += character;
        }
        expect(head).toBe(whole);
      },
    ),
  );
});

test("cutTexts keeps every place and the start of the texts together", async () => {
  await assertProperty(
    "cutTexts keeps every place and the start of the texts together",
    fc.property(
      fc.array(fc.string({ unit: "binary", maxLength: 12 }), { maxLength: 8 }),
      fc.integer({ min: -5, max: 60 }),
      (texts, max) => {
        const cut = cutTexts(texts, max);
        expect(cut).toHaveLength(texts.length);
        expect(cut.join("")).toBe(headOf(texts.join(""), max));
      },
    ),
  );
});
