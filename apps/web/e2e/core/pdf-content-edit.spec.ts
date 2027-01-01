import { panic } from "better-result";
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
    const selectLine = page
      .locator("[data-text-layer] span", { hasText: ORIGINAL })
      .first();
    const draft = page.getByRole("textbox", { name: label.editText });
    await selectLine.click(ready);
    await draft.fill("Discard this edit");
    await draft.press("Escape");
    await expect(draft).toBeHidden(ready);
    const opened = await readDocumentHistory(request, historyPath);
    expect(opened.versions).toHaveLength(1);

    await selectLine.click(ready);
    await expect(draft).toHaveValue(ORIGINAL);
    await draft.fill(EDITED);

    // Keep the first save in flight until the next draft is open.
    const nextDraft = "Rent 300";
    await page.route(
      ({ pathname }) => pathname.endsWith(`/uploads/${matter.id}/presign`),
      async (route) => {
        await expect(draft).toHaveValue(nextDraft, ready);
        await route.continue();
      },
      { times: 1 },
    );
    const presign = page.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URL(req.url()).pathname.endsWith(`/uploads/${matter.id}/presign`),
      ready,
    );
    await draft.press("Enter");
    const savedLine = page
      .locator("[data-text-layer] span", { hasText: EDITED })
      .first();
    await savedLine.click(ready);
    await draft.fill(nextDraft);
    expect((await presign).postDataJSON()).toMatchObject({
      expectedCurrentVersionId: opened.versions.at(0)?.id,
    });
    await expect
      .poll(
        async () =>
          (await readDocumentHistory(request, historyPath)).versions.length,
        ready,
      )
      .toBe(2);
    await expect(draft).toHaveValue(nextDraft);
    await expect(
      page.getByRole("button", {
        name: messages.fileDetail.openCurrent,
        exact: true,
      }),
    ).toBeHidden();
    await draft.press("Escape");
    await expect(page).toHaveURL(
      ({ searchParams }) =>
        searchParams.get("entity") === entityId &&
        searchParams.get("field") !== fieldId &&
        !searchParams.has("pdfMode"),
      ready,
    );
    await expect(draft).toBeHidden(ready);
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
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await selectLine.click(ready);
    await expect(draft).toBeHidden();
    await expect(openEditor).toBeHidden();
  },
);

test(
  "an inspector PDF edit, undo and redo save versions while the tab stays open",
  { tag: CORE_WORKFLOW.editInspectorPdf },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(
      request,
      "inspector-pdf-content-edit",
    );
    const fileName = "Rent.pdf";
    const original = textPdf([[ORIGINAL]]);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: fileName, mimeType: PDF_MIME_TYPE, buffer: original },
    );
    const historyPath = `/entities/${matter.id}/entity/${entityId}`;
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Table", ready);
    await page
      .locator('[data-slot="workspace-grid-cell"]')
      .getByRole("button", { name: fileName, exact: true })
      .click(ready);
    const inspector = page.locator('[data-slot="inspector-dock"]');
    await inspector
      .locator("[data-text-layer] span", { hasText: ORIGINAL })
      .first()
      .click(ready);
    const draft = inspector.getByRole("textbox", {
      name: messages.workspaces.pdf.contentEditor.editText,
    });
    await draft.fill(EDITED);
    await draft.press("Enter");
    const downloading = page.waitForEvent("download", ready);
    await inspector
      .getByRole("button", { name: messages.common.download, exact: true })
      .click(ready);
    const downloaded = await readFile(await (await downloading).path());
    const readSavedVersion = async (versionCount: number) => {
      await expect
        .poll(
          async () =>
            (await readDocumentHistory(request, historyPath)).versions.length,
          ready,
        )
        .toBe(versionCount);
      const savedField =
        (await readDocumentHistory(request, historyPath)).versions.at(0)?.file
          ?.fieldId ?? panic("The saved PDF has no field");
      return await apiDownloadFileField(request, matter.id, savedField);
    };
    const edited = await readSavedVersion(2);
    expect(downloaded.equals(edited)).toBe(true);
    expect((await readPdfPages(edited)).map(({ text }) => text.trim())).toEqual(
      [EDITED],
    );
    await inspector
      .locator("[data-text-layer] span", { hasText: EDITED })
      .first()
      .waitFor({ state: "visible", ...ready });
    await expect(
      inspector.getByRole("button", {
        name: messages.workspaces.files.desktopGate.signNone,
        exact: true,
      }),
    ).toBeVisible(ready);
    // Download moved keyboard focus to the header.
    await inspector.locator("[data-pdf-viewport]").click({
      position: { x: 10, y: 100 },
    });
    await page.keyboard.press("Control+z");
    expect((await readSavedVersion(3)).equals(original)).toBe(true);
    await inspector
      .locator("[data-text-layer] span", { hasText: ORIGINAL })
      .first()
      .waitFor({ state: "visible", ...ready });
    await page.keyboard.press("Control+Shift+z");
    expect((await readSavedVersion(4)).equals(edited)).toBe(true);
    await inspector
      .getByRole("button", { name: messages.inspector.moveToMain })
      .click(ready);
    await expect(page).toHaveURL(
      ({ pathname, searchParams }) =>
        pathname.endsWith("/document") &&
        searchParams.get("entity") === entityId,
      ready,
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.locator("[data-text-layer] span", { hasText: EDITED }).first(),
    ).toBeVisible(ready);
    const latest =
      (await readDocumentHistory(request, historyPath)).versions.at(0)?.file
        ?.fieldId ?? panic("The redone PDF has no field");
    expect(new URL(page.url()).searchParams.get("field")).toBe(latest);
    expect(
      (await apiDownloadFileField(request, matter.id, latest)).equals(edited),
    ).toBe(true);

    expect(
      (await apiDownloadFileField(request, matter.id, fieldId)).equals(
        original,
      ),
    ).toBe(true);
  },
);
