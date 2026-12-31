import { panic } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import { readPdfPages, textPdf } from "../helpers/pdf";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const COVER = "Payment schedule";
const ORIGINAL = "Rent 120";
const EDITED = "Rent 210";

test(
  "a PDF text edit saves the selected page in a new version",
  { tag: CORE_WORKFLOW.editPdf },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "pdf-content-edit");
    const original = textPdf([[COVER], [ORIGINAL]]);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: "Schedule.pdf", mimeType: PDF_MIME_TYPE, buffer: original },
    );
    const path = `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`;
    const historyPath = `/entities/${matter.id}/entity/${entityId}`;
    const label = messages.workspaces.pdf.contentEditor;
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("button", {
        name: messages.workspaces.pdf.nextPage,
        exact: true,
      })
      .click(ready);
    await expect(page).toHaveURL(
      ({ searchParams }) => searchParams.get("pdfPage") === "2",
      ready,
    );
    const openEditor = page.getByRole("button", {
      name: label.edit,
      exact: true,
    });
    const editor = page.getByRole("region", { name: label.edit, exact: true });
    await openEditor.click(ready);
    const selectLine = editor.getByRole("button", {
      name: ORIGINAL,
      exact: true,
    });
    const draft = editor.getByRole("textbox", { name: label.editText });
    await selectLine.click(ready);
    await draft.fill("Discard this edit");
    await editor
      .getByRole("button", { name: messages.common.close, exact: true })
      .click();
    const question = page.getByRole("alertdialog");
    await question
      .getByRole("button", { name: messages.common.goBackToEditing })
      .click();
    await expect(draft).toHaveValue("Discard this edit");
    await editor
      .getByRole("button", { name: messages.common.close, exact: true })
      .click();
    await question
      .getByRole("button", { name: messages.common.leaveUnsavedAction })
      .click();
    await expect(editor).toBeHidden(ready);
    const opened = await readDocumentHistory(request, historyPath);
    expect(opened.versions).toHaveLength(1);

    await openEditor.click(ready);
    await selectLine.click(ready);
    await expect(draft).toHaveValue(ORIGINAL);
    await draft.fill(EDITED);
    await draft.press("Enter");
    const presign = page.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URL(req.url()).pathname.endsWith(`/uploads/${matter.id}/presign`),
      ready,
    );
    await editor
      .getByRole("button", {
        name: messages.workspaces.pdf.pageEditor.saveVersion,
      })
      .click(ready);
    expect((await presign).postDataJSON()).toMatchObject({
      expectedCurrentVersionId: opened.versions.at(0)?.id,
    });
    await expect(page).toHaveURL(
      ({ searchParams }) =>
        searchParams.get("entity") === entityId &&
        searchParams.get("field") !== fieldId &&
        !searchParams.has("pdfMode"),
      ready,
    );
    await expect(editor).toBeHidden(ready);
    const savedLine = page
      .locator("[data-text-layer] span", { hasText: EDITED })
      .first();
    await expect(savedLine).toBeVisible(ready);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(savedLine).toBeVisible(ready);
    const history = await readDocumentHistory(request, historyPath);
    const savedField =
      history.versions.at(0)?.file?.fieldId ??
      panic("The saved PDF has no field");
    expect(history.versions.map(({ versionNumber }) => versionNumber)).toEqual([
      2, 1,
    ]);
    expect(history.versions.at(1)?.file?.fieldId).toBe(fieldId);
    expect(new URL(page.url()).searchParams.get("field")).toBe(savedField);
    const stored = await apiDownloadFileField(request, matter.id, savedField);
    const pages = await readPdfPages(stored);
    expect(pages.map(({ text }) => text.trim())).toEqual([COVER, EDITED]);
    const archived = await apiDownloadFileField(request, matter.id, fieldId);
    expect(archived.equals(original)).toBe(true);
    await page.goto(`${path}&pdfMode=edit`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-text-layer]").first()).toBeVisible(ready);
    await expect(page).toHaveURL(
      ({ searchParams }) =>
        searchParams.get("field") === fieldId && !searchParams.has("pdfMode"),
      ready,
    );
    await expect(editor).toBeHidden();
    await expect(openEditor).toBeHidden();
  },
);
