import { afterEach, expect, test } from "bun:test";

import { fetchOcrExport } from "@/lib/files/ocr-export";
import { fetchStoredFile } from "@/testing/storage-link.test-fixtures";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const SCAN = { fieldId: "field-scan", workspaceId: "matter-scan" };

test("a searchable PDF is read from storage without the session", async () => {
  const stored = fetchStoredFile(() => new Response("%PDF-1.7"));
  globalThis.fetch = Object.assign(stored.answer, {
    preconnect: originalFetch.preconnect,
  });

  const file = await fetchOcrExport({ ...SCAN, format: "searchable-pdf" });

  expect(await file.unwrap().text()).toBe("%PDF-1.7");
  expect(stored.requests.map(({ credentials }) => credentials)).toEqual([
    "include",
    "same-origin",
  ]);
});

test("the recognised text comes from the API itself", async () => {
  globalThis.fetch = Object.assign(async () => new Response("scanned text"), {
    preconnect: originalFetch.preconnect,
  });

  const file = await fetchOcrExport({ ...SCAN, format: "text" });

  expect(await file.unwrap().text()).toBe("scanned text");
});
