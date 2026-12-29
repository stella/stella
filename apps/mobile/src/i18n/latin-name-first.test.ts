import { expect, test } from "bun:test";

import { CATALOGS } from "./catalogs";
import { textStartingWithLatinName } from "./latin-name-first";

test("the Arabic title starts in RTL while its spoken name stays plain", () => {
  const title = CATALOGS.ar.devicePrivacy.lockedTitle;
  expect(title.startsWith("stella")).toBe(true);
  const result = textStartingWithLatinName("ar", title);
  expect(result.display.codePointAt(0)).toBe(0x20_0f);
  expect(result.display.slice(1)).toBe(title);
  expect(result.accessibilityLabel).toBe(title);
});

test("the English title is unchanged for both reading and speech", () => {
  const title = CATALOGS.en.devicePrivacy.lockedTitle;
  expect(textStartingWithLatinName("en", title)).toEqual({
    accessibilityLabel: title,
    display: title,
  });
});
