import { describe, expect, test } from "bun:test";

import { losesText } from "./dictation-draft";
import type { DictationDraft } from "./dictation-draft";

const cleaned = { base: "Clean.", from: "clean", text: "Clean.", revision: 0 };
const DRAFT: DictationDraft = {
  heard: "clean",
  raw: "clean",
  cleaned,
  version: "polished",
  taken: [],
};

describe("leaving a dictated text", () => {
  test("loses one nobody took, edited or not", () => {
    expect(losesText(DRAFT)).toBe(true);
    expect(losesText({ ...DRAFT, cleaned: null })).toBe(true);
  });

  test("loses nothing once the text shown was taken whole", () => {
    expect(losesText({ ...DRAFT, taken: ["Clean."] })).toBe(false);
    expect(losesText({ ...DRAFT, raw: " ", cleaned: null })).toBe(false);
  });

  test("loses what was typed after it was taken", () => {
    const text = "Clean. And more.";
    expect(
      losesText({
        ...DRAFT,
        cleaned: { ...cleaned, text },
        taken: ["Clean."],
      }),
    ).toBe(true);
  });

  test("loses corrections to the version that is not shown", () => {
    expect(losesText({ ...DRAFT, raw: "clean up", taken: ["Clean."] })).toBe(
      true,
    );
    expect(
      losesText({
        ...DRAFT,
        cleaned: { ...cleaned, text: "Corrected." },
        version: "raw",
        taken: ["clean"],
      }),
    ).toBe(true);
  });

  test("a corrected transcript lives on in the clean text made from it", () => {
    expect(
      losesText({
        ...DRAFT,
        raw: "clean up",
        cleaned: { ...cleaned, from: "clean up" },
        taken: ["Clean."],
      }),
    ).toBe(false);
  });
});
