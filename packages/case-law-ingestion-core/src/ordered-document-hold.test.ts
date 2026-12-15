import { describe, expect, test } from "bun:test";

import { hasDocumentText } from "./ordered-document-hold";

describe("stored document text", () => {
  // Rows and corpus objects written before the writer dropped blank text
  // still hold whitespace, a no-break space included.
  test("whitespace of any kind is no text", () => {
    for (const blank of [null, undefined, "", " ", " \t\n  ", " "]) {
      expect(hasDocumentText(blank)).toBe(false);
    }
    expect(hasDocumentText(" Rozsudek\n")).toBe(true);
  });
});
