import { readFile } from "node:fs/promises";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import { readPdfPages, textPdf } from "../helpers/pdf";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

test(
  "download a Bates-numbered PDF copy from the document toolbar",
  { tag: CORE_WORKFLOW.batesPdf },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "pdf-bates");
    const original = textPdf([["Declaration"], ["Appendix"]]);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: "Declaration.pdf", mimeType: PDF_MIME_TYPE, buffer: original },
    );
    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
      { waitUntil: "domcontentloaded" },
    );
    const label = messages.workspaces.pdf.bundle;
    await page
      .getByRole("button", { name: label.addBatesNumbers, exact: true })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: label.addBatesNumbers });
    await dialog.getByLabel(label.prefix, { exact: true }).fill("REC-");
    await dialog.getByLabel(label.start, { exact: true }).fill("42");
    await dialog.getByLabel(label.digits, { exact: true }).fill("4");
    await dialog
      .getByRole("button", { name: label.generatePreview, exact: true })
      .click(ready);
    const downloading = page.waitForEvent("download", ready);
    await dialog
      .getByRole("button", { name: label.download, exact: true })
      .click(ready);
    const download = await downloading;
    expect(download.suggestedFilename()).toBe("Declaration-bates.pdf");
    const pages = await readPdfPages(await readFile(await download.path()));
    expect(pages).toHaveLength(2);
    expect(pages[0]?.text).toContain("Declaration");
    expect(pages[0]?.text).toContain("REC-0042");
    expect(pages[1]?.text).toContain("Appendix");
    expect(pages[1]?.text).toContain("REC-0043");
    const history = await readDocumentHistory(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    expect(history.versions).toHaveLength(1);
    expect(history.versions[0]?.file?.fieldId).toBe(fieldId);
    expect(
      (await apiDownloadFileField(request, matter.id, fieldId)).equals(
        original,
      ),
    ).toBe(true);
  },
);

test(
  "a court bundle follows the selected exhibit order and preserves both originals",
  { tag: CORE_WORKFLOW.batesPdf },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "pdf-court-bundle");
    const files = [];
    for (const name of ["Invoice", "Receipt"]) {
      const original = textPdf([[name]]);
      const fileName = `${name}.pdf`;
      const field = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        { name: fileName, mimeType: PDF_MIME_TYPE, buffer: original },
      );
      files.push({ ...field, name, fileName, original });
    }
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Table", ready);
    for (const { fileName } of files) {
      const row = page.locator('[data-slot="workspace-grid-row"]').filter({
        has: page.getByRole("button", { name: fileName, exact: true }),
      });
      await row.locator('[data-slot="table-selection-cell"]').click(ready);
    }
    const label = messages.workspaces.pdf.bundle;
    await page
      .locator('[data-slot="floating-selection-bar"]')
      .getByRole("button", { name: messages.common.actions, exact: true })
      .click(ready);
    await page.getByRole("menuitem", { name: label.createBundle }).click(ready);
    const dialog = page.getByRole("dialog", { name: label.createBundle });
    const exhibits = dialog.getByRole("listitem");
    await expect(exhibits).toHaveCount(2, ready);
    const first = (await exhibits.first().textContent())?.includes("Invoice")
      ? "Invoice"
      : "Receipt";
    const second = first === "Invoice" ? "Receipt" : "Invoice";
    await exhibits
      .last()
      .getByRole("button", { name: messages.common.moveUp })
      .click();
    await expect(exhibits.first()).toContainText(second);
    await dialog.getByRole("button", { name: label.generatePreview }).click();
    const downloading = page.waitForEvent("download", ready);
    await dialog
      .getByRole("button", { name: label.download, exact: true })
      .click(ready);
    const pages = await readPdfPages(
      await readFile(await (await downloading).path()),
    );
    expect(pages).toHaveLength(4);
    expect(pages[1]?.text).toContain(first);
    expect(pages[1]?.text).toContain(second);
    expect(pages[2]?.text).toContain(second);
    expect(pages[3]?.text).toContain(first);
    for (const { fieldId, entityId, original } of files) {
      const history = await readDocumentHistory(
        request,
        `/entities/${matter.id}/entity/${entityId}`,
      );
      expect(history.versions.map((version) => version.file?.fieldId)).toEqual([
        fieldId,
      ]);
      expect(
        (await apiDownloadFileField(request, matter.id, fieldId)).equals(
          original,
        ),
      ).toBe(true);
    }
  },
);
