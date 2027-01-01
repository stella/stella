import { expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { personalCopyReadme } from "./personal-copy-readme";

test("the copy opens with a sentence of its own in every language", () => {
  const sentences = UI_LOCALES.map(personalCopyReadme);
  expect(new Set(sentences).size).toBe(UI_LOCALES.length);
  for (const sentence of sentences) {
    expect(sentence).toMatch(/^\P{Ll}.+\.$/u);
    expect(sentence).not.toContain("personalCopy");
  }
});
