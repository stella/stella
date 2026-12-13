import { describe, expect, test } from "bun:test";

import { resolvePendingPdfCitationPageId } from "@/components/pdf/peek/pdf-citation-navigation.logic";
import { getPageId } from "@/lib/pdf/utils";

describe("queued PDF citation navigation", () => {
  test("waits for the document, then resolves in the exact viewer", () => {
    const request = { tabId: "field-cited", pageNumber: 6 };
    const pageCount = 6;

    expect(
      resolvePendingPdfCitationPageId({
        fieldId: "field-cited",
        pageCount: 0,
        request,
      }),
    ).toBeUndefined();

    const citedPageId = getPageId("field-cited", 6);
    expect(
      resolvePendingPdfCitationPageId({
        fieldId: "field-cited",
        pageCount,
        request,
      }),
    ).toBe(citedPageId);
    expect(
      resolvePendingPdfCitationPageId({
        fieldId: "field-other",
        pageCount,
        request,
      }),
    ).toBeUndefined();
  });
});
