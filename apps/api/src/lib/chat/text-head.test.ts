import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { headOf } from "@/api/lib/chat/text-head";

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
