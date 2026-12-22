import { expect, test } from "bun:test";

import { extractSoftLawPdfText } from "@/api/lib/legal-search/soft-law-document-text";

test("publisher text keeps the position of a scanned page", async () => {
  const bytes = await Bun.file(
    new URL("../search/__fixtures__/mixed-3pages.pdf", import.meta.url),
  ).bytes();
  const extracted = await extractSoftLawPdfText(bytes);
  expect(extracted.extractionQuality).toBe("text_layer");
  const pages = extracted.text?.split("\f");
  expect(pages).toHaveLength(3);
  expect(pages?.at(0)).toContain("Native text page one");
  expect(pages?.at(1)).toBe("");
  expect(pages?.at(2)?.trim().length).toBeGreaterThan(0);
});

test("publisher extraction distinguishes scans and unreadable files", async () => {
  const bytes = await Bun.file(
    new URL("../search/__fixtures__/image-only.pdf", import.meta.url),
  ).bytes();
  expect((await extractSoftLawPdfText(bytes)).extractionQuality).toBe(
    "needs_ocr",
  );
  expect(
    (await extractSoftLawPdfText(new Uint8Array())).extractionQuality,
  ).toBe("extraction_failed");
});
