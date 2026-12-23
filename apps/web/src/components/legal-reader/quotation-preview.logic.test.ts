import { describe, expect, test } from "bun:test";

import {
  PREVIEW_QUOTE_CHARS,
  previewQuotation,
} from "@/components/legal-reader/quotation-preview.logic";

const QUOTE = "Rozhodování samosoudcem lze akceptovat pouze tam";

describe("a copy preview trims a long quotation after a whole word", () => {
  const word = "Rozhodování";
  const long = Array.from({ length: 40 }, () => word).join(" ");

  test("a quotation within the budget is shown whole", () => {
    expect(previewQuotation(QUOTE)).toBe(QUOTE);
  });

  test("a long quotation ends on a whole word and an ellipsis", () => {
    const preview = previewQuotation(long);
    expect(preview.endsWith(`${word}…`)).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(PREVIEW_QUOTE_CHARS + 1);
    expect(long.startsWith(preview.slice(0, -1))).toBe(true);
  });

  test("a break right at the budget keeps the full budget", () => {
    const exact = `${"a".repeat(PREVIEW_QUOTE_CHARS)} tail`;
    expect(previewQuotation(exact)).toBe(`${"a".repeat(PREVIEW_QUOTE_CHARS)}…`);
  });

  test("one unbroken token is cut at the budget", () => {
    const token = `ab ${"x".repeat(PREVIEW_QUOTE_CHARS * 2)}`;
    expect(previewQuotation(token)).toBe(
      `${token.slice(0, PREVIEW_QUOTE_CHARS)}…`,
    );
  });

  test("whitespace before the cut stays out of the preview", () => {
    const body = "b".repeat(PREVIEW_QUOTE_CHARS - 20);
    const spaced = `${word}\n\n${body}  ${word.repeat(3)}`;
    expect(previewQuotation(spaced)).toBe(`${word}\n\n${body}…`);
  });
});
