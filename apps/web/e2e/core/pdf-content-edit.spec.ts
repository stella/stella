import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { finishEditing, readDocumentHistory } from "../helpers/docx";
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
const REVISED = "Rent 300";

const checkpointRoute = /\/desktop-edit-sessions\/[^/]+\/checkpoint$/u;
const awaitCheckpoint = async (page: Page) =>
  await page.waitForResponse(
    (response) =>
      response.ok() &&
      response.request().method() === "POST" &&
      checkpointRoute.test(new URL(response.url()).pathname),
    ready,
  );
const saveVersion = (page: Page) =>
  page.getByRole("button", {
    name: messages.workspaces.pdf.pageEditor.saveVersion,
    exact: true,
  });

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
      {
        name: "Schedule.pdf",
        mimeType: PDF_MIME_TYPE,
        buffer: original,
      },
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

    // Hold the checkpoint while the next draft is open.
    await page.route(
      checkpointRoute,
      async (route) => {
        await expect(draft).toHaveValue(REVISED, ready);
        await route.continue();
      },
      { times: 1 },
    );
    const checkpointed = awaitCheckpoint(page);
    await draft.press("Enter");
    const savedLine = page
      .locator("[data-text-layer] span", { hasText: EDITED })
      .first();
    await savedLine.click(ready);
    await draft.fill(REVISED);
    await checkpointed;
    expect(await readDocumentHistory(request, historyPath)).toEqual(opened);
    await expect(draft).toHaveValue(REVISED);
    await draft.press("Escape");
    await expect(draft).toBeHidden(ready);
    await finishEditing(page, async () => await saveVersion(page).click(ready));
    await expect(page).toHaveURL(
      ({ searchParams }) =>
        searchParams.get("entity") === entityId &&
        searchParams.get("field") !== fieldId,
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
  "inspector PDF edits, undo and redo checkpoint one session until Save version",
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
      {
        name: fileName,
        mimeType: PDF_MIME_TYPE,
        buffer: original,
      },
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
    const opened = page.waitForResponse(
      (response) =>
        response.ok() &&
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(
          "/desktop-edit-sessions/open",
        ),
      ready,
    );
    const first = awaitCheckpoint(page);
    await draft.press("Enter");
    await opened;
    const firstCheckpoint = new URL((await first).url()).pathname;
    const history = async () => await readDocumentHistory(request, historyPath);
    expect((await history()).versions).toHaveLength(1);

    const editedLine = inspector
      .locator("[data-text-layer] span", { hasText: EDITED })
      .first();
    await editedLine.click(ready);
    await draft.fill(REVISED);
    const second = awaitCheckpoint(page);
    await draft.press("Enter");
    expect(new URL((await second).url()).pathname).toBe(firstCheckpoint);
    expect((await history()).versions).toHaveLength(1);
    const revisedLine = inspector
      .locator("[data-text-layer] span", { hasText: REVISED })
      .first();
    await expect(revisedLine).toBeVisible(ready);

    const undone = awaitCheckpoint(page);
    await page.keyboard.press("Control+z");
    expect(new URL((await undone).url()).pathname).toBe(firstCheckpoint);
    await expect(editedLine).toBeVisible(ready);
    expect((await history()).versions).toHaveLength(1);

    const redone = awaitCheckpoint(page);
    await page.keyboard.press("Control+Shift+z");
    expect(new URL((await redone).url()).pathname).toBe(firstCheckpoint);
    await expect(revisedLine).toBeVisible(ready);
    expect((await history()).versions).toHaveLength(1);

    await finishEditing(page, async () => await saveVersion(page).click(ready));
    const saved = await history();
    expect(saved.versions.map(({ versionNumber }) => versionNumber)).toEqual([
      2, 1,
    ]);
    const revisedField =
      saved.versions.at(0)?.file?.fieldId ??
      panic("The saved PDF has no field");
    const revised = await apiDownloadFileField(
      request,
      matter.id,
      revisedField,
    );
    expect(
      (await readPdfPages(revised)).map(({ text }) => text.trim()),
    ).toEqual([REVISED]);
    const downloading = page.waitForEvent("download", ready);
    await inspector
      .getByRole("button", { name: messages.common.download, exact: true })
      .click(ready);
    const downloaded = await readFile(await (await downloading).path());
    expect(downloaded.equals(revised)).toBe(true);

    await revisedLine.click(ready);
    await draft.fill(EDITED);
    const next = awaitCheckpoint(page);
    await draft.press("Enter");
    expect(new URL((await next).url()).pathname).not.toBe(firstCheckpoint);
    expect(await history()).toEqual(saved);
    await finishEditing(
      page,
      async () =>
        await inspector
          .getByRole("button", { name: messages.inspector.moveToMain })
          .click(ready),
    );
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
    const published = await history();
    expect(
      published.versions.map(({ versionNumber }) => versionNumber),
    ).toEqual([3, 2, 1]);
    expect(published.versions.at(1)?.file?.fieldId).toBe(revisedField);
    expect(published.versions.at(2)?.file?.fieldId).toBe(fieldId);
    const latest =
      published.versions.at(0)?.file?.fieldId ??
      panic("The published PDF has no field");
    expect(new URL(page.url()).searchParams.get("field")).toBe(latest);
    const edited = await apiDownloadFileField(request, matter.id, latest);
    expect((await readPdfPages(edited)).map(({ text }) => text.trim())).toEqual(
      [EDITED],
    );

    expect(
      (await apiDownloadFileField(request, matter.id, fieldId)).equals(
        original,
      ),
    ).toBe(true);
  },
);
