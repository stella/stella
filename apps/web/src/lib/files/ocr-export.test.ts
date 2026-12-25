import { afterEach, expect, test } from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { fetchOcrExport } from "@/lib/files/ocr-export";
import { serveStoredFile } from "@/testing/storage-link.test-fixtures";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const SCAN = { fieldId: "field-scan", workspaceId: "matter-scan" };

test("a searchable PDF is read from storage without the session", async () => {
  await using stored = serveStoredFile({
    body: "%PDF-1.7",
    contentType: PDF_MIME_TYPE,
  });
  globalThis.fetch = Object.assign(stored.answer, {
    preconnect: originalFetch.preconnect,
  });

  const file = await fetchOcrExport({ ...SCAN, format: "searchable-pdf" });

  expect(await file.unwrap().text()).toBe("%PDF-1.7");
  expect(stored.requests).toHaveLength(2);
  expect(stored.requests.at(0)).toMatchObject({ credentials: "include" });
  expect(stored.requests.at(1)).toEqual(stored.storageRequest);
});

test("the recognised text comes from the API itself", async () => {
  globalThis.fetch = Object.assign(async () => new Response("scanned text"), {
    preconnect: originalFetch.preconnect,
  });

  const file = await fetchOcrExport({ ...SCAN, format: "text" });

  expect(await file.unwrap().text()).toBe("scanned text");
});
