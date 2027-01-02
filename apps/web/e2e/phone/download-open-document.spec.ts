import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiUploadDocx } from "../helpers/api";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const PARAGRAPHS = 2000;

const longDocument = async () => {
  const zip = await ZipArchive.read(
    await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    ),
  );
  const paragraphs = Array.from(
    { length: PARAGRAPHS },
    (_, index) =>
      `<w:p><w:r><w:t>Clause ${String(index + 1)}. The tenant returns the keys on the last day of the lease.</w:t></w:r></w:p>`,
  );
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join("")}</w:body></w:document>`,
  );
  return Buffer.from(await zip.generate({ compression: "store" }));
};

// A browser may refuse a file offered long after the tap that asked for it, and
// a long document takes its time to be written.
test("a long document downloads with its unsaved words on a phone", async ({
  page,
  request,
}) => {
  const matter = await createTestWorkspace(request, "Lease review");
  const { entityId, fieldId } = await apiUploadDocx(
    request,
    matter.id,
    matter.filePropertyId,
    {
      name: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: await longDocument(),
    },
  );
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
    { waitUntil: "domcontentloaded" },
  );
  const line = page.locator(".layout-paragraph").first();
  await expect(line).toBeVisible(ready);
  await line.tap();
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  await page.keyboard.type("Return the signed annex. ");

  await page
    .getByRole("button", {
      exact: true,
      name: messages.fileDetail.documentActions,
    })
    .tap(ready);
  const [download] = await Promise.all([
    page.waitForEvent("download", ready),
    page
      .getByRole("menuitem", { exact: true, name: messages.common.download })
      .tap(ready),
  ]);
  const text = plainDocumentText(
    await readDocumentXml(await readFile(await download.path())),
  );
  expect(text).toContain("Return the signed annex.");
  expect(text).toContain(`Clause ${String(PARAGRAPHS)}.`);
});
