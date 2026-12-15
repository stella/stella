import type { BrowserContext, Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDeleteStatus,
  apiDownloadFileField,
  apiGet,
  apiUploadDocx,
} from "../helpers/api";
import {
  findFileFieldForProperty,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const STORAGE_STATE = path.resolve(REPO_ROOT, ".playwright/storage-state.json");
const WEB_BASE_URL = process.env["E2E_WEB_URL"] ?? "http://localhost:3000";

const readDocumentText = async (page: Page) =>
  (await page.locator(".layout-run-text").allTextContents()).join("");

const expectCollaborativeDocumentReady = async ({
  expectedText,
  page,
}: {
  expectedText: string;
  page: Page;
}) => {
  // Publication is enabled only after the editor has joined and synced.
  await expect(
    page.getByRole("button", { exact: true, name: "Create version" }).first(),
  ).toBeEnabled({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS });
  await expect(
    page.getByRole("status").filter({ hasText: "Synced" }).first(),
  ).toBeVisible();
  await expect
    .poll(async () => await readDocumentText(page), {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    })
    .toContain(expectedText);
};

const openCollaborativeDocument = async ({
  entityId,
  expectedText,
  fieldId,
  page,
  viewId,
  workspaceId,
}: {
  entityId: string;
  expectedText: string;
  fieldId: string;
  page: Page;
  viewId: string;
  workspaceId: string;
}) => {
  await page.goto(
    `/workspaces/${workspaceId}/${viewId}/document` +
      `?entity=${entityId}&field=${fieldId}&editing=true`,
    { timeout: 90_000, waitUntil: "commit" },
  );
  await expectCollaborativeDocumentReady({ expectedText, page });
};

test.describe("lockless DOCX collaboration", () => {
  let collaboratorContext: BrowserContext | null = null;
  let workspace: TestWorkspace | null = null;

  test.afterEach(async ({ page, request }, testInfo) => {
    await collaboratorContext?.close();
    collaboratorContext = null;
    if (workspace !== null) {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
      workspace = null;
    }
  });

  test("two browser contexts converge across rejoin and a second publication", async ({
    browser,
    browserErrors,
    page,
    request,
  }) => {
    workspace = await createTestWorkspace(request, "folio-collaboration");
    const testWorkspace = workspace;
    const docxBuffer = await readFile(DOCX_PATH);
    const uploaded = await apiUploadDocx(
      request,
      testWorkspace.id,
      testWorkspace.filePropertyId,
      {
        name: "stella-collaboration-e2e.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: docxBuffer,
      },
    );
    const currentFile = async () =>
      findFileFieldForProperty(
        await readEntity(request, testWorkspace.id, uploaded.entityId),
        testWorkspace.filePropertyId,
      ) ?? panic("DOCX file field missing");
    const publishedXml = async (fieldId: string) =>
      await readDocumentXml(
        await apiDownloadFileField(request, testWorkspace.id, fieldId),
      );
    const fileField = await currentFile();
    const originalFieldFile = await apiGet<{ entityVersionId: string }>(
      request,
      `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/field/${fileField.id}/file`,
    );

    collaboratorContext = await newWatchedContext(browser, {
      baseURL: WEB_BASE_URL,
      storageState: STORAGE_STATE,
    });
    const collaboratorPage = await collaboratorContext.newPage();
    let stopTrackingCollaborator = browserErrors.trackPage(collaboratorPage);

    try {
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: "Stella E2E test document.",
        fieldId: fileField.id,
        page,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: "Stella E2E test document.",
        fieldId: fileField.id,
        page: collaboratorPage,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });

      const firstParagraph = page.locator(".layout-run-text", {
        hasText: "Stella E2E",
      });
      const collaboratorParagraph = collaboratorPage.locator(
        ".layout-run-text",
        { hasText: "Stella E2E" },
      );
      await firstParagraph.click();
      await collaboratorParagraph.click();
      await expect(page.locator("[data-peer]")).toHaveCount(1);

      const firstToken = ` FIRST${String(Date.now())}`;
      await page.keyboard.type(firstToken);
      await expect
        .poll(async () => await readDocumentText(collaboratorPage))
        .toContain(firstToken);

      await firstParagraph.click();
      await collaboratorParagraph.click();
      const firstConcurrentToken = ` LEFT${String(Date.now())}`;
      const secondConcurrentToken = ` RIGHT${String(Date.now())}`;
      await Promise.all([
        page.keyboard.insertText(firstConcurrentToken),
        collaboratorPage.keyboard.insertText(secondConcurrentToken),
      ]);
      await expect
        .poll(async () => {
          const [left, right] = await Promise.all([
            readDocumentText(page),
            readDocumentText(collaboratorPage),
          ]);
          return {
            converged: left === right,
            leftEdit: left.includes(firstConcurrentToken),
            rightEdit: left.includes(secondConcurrentToken),
          };
        })
        .toEqual({ converged: true, leftEdit: true, rightEdit: true });

      const publishResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("/folio-collab-rooms/publish-version"),
        { timeout: 45_000 },
      );
      const whilePublishingToken = ` OPEN${String(Date.now())}`;
      await collaboratorParagraph.click();
      await collaboratorPage.keyboard.press("Control+End");
      await Promise.all([
        page
          .getByRole("button", { exact: true, name: "Create version" })
          .first()
          .click(),
        collaboratorPage.keyboard.insertText(whilePublishingToken),
      ]);
      expect((await publishResponse).ok()).toBe(true);
      await expect(page.getByText("Version created").first()).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });

      await expect
        .poll(async () => await readDocumentText(page))
        .toContain(whilePublishingToken);
      await expect(
        page
          .getByRole("button", { exact: true, name: "Create version" })
          .first(),
      ).toBeEnabled();
      await expect(
        collaboratorPage
          .getByRole("button", { exact: true, name: "Create version" })
          .first(),
      ).toBeEnabled();

      const deletion = await apiDeleteStatus(
        request,
        `/entities/${testWorkspace.id}/entity/${uploaded.entityId}/versions/${originalFieldFile.entityVersionId}`,
      );
      expect(deletion.status).toBe(409);

      stopTrackingCollaborator();
      await collaboratorContext.close();
      collaboratorContext = null;
      await page.reload({ timeout: 90_000, waitUntil: "commit" });
      await expectCollaborativeDocumentReady({
        expectedText: whilePublishingToken,
        page,
      });
      const publishedFileField = await currentFile();
      expect(publishedFileField.id).not.toBe(fileField.id);
      const firstXml = await publishedXml(publishedFileField.id);
      expect(firstXml).toContain(firstConcurrentToken.trim());
      expect(firstXml).toContain(secondConcurrentToken.trim());
      collaboratorContext = await newWatchedContext(browser, {
        baseURL: WEB_BASE_URL,
        storageState: STORAGE_STATE,
      });
      const rejoinedPage = await collaboratorContext.newPage();
      stopTrackingCollaborator = browserErrors.trackPage(rejoinedPage);
      await openCollaborativeDocument({
        entityId: uploaded.entityId,
        expectedText: whilePublishingToken,
        fieldId: publishedFileField.id,
        page: rejoinedPage,
        viewId: testWorkspace.viewId,
        workspaceId: testWorkspace.id,
      });

      const secondToken = ` SECOND${String(Date.now())}`;
      await rejoinedPage.locator(".layout-run-text").first().click();
      await rejoinedPage.keyboard.press("Control+End");
      await rejoinedPage.keyboard.insertText(secondToken);
      await expect
        .poll(async () => await readDocumentText(page))
        .toContain(secondToken);

      const secondPublishResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("/folio-collab-rooms/publish-version"),
        { timeout: 45_000 },
      );
      await page
        .getByRole("button", { exact: true, name: "Create version" })
        .first()
        .click();
      expect((await secondPublishResponse).ok()).toBe(true);
      await expect(page.getByText("Version created").first()).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });
      await expect
        .poll(async () => await readDocumentText(rejoinedPage))
        .toContain(secondToken);
      const secondFileField = await currentFile();
      expect(secondFileField.id).not.toBe(publishedFileField.id);
      const secondXml = await publishedXml(secondFileField.id);
      expect(secondXml).toContain(firstConcurrentToken.trim());
      expect(secondXml).toContain(secondConcurrentToken.trim());
      // The concurrent edit may race the first snapshot but must survive into the next.
      expect(secondXml).toContain(whilePublishingToken.trim());
      expect(secondXml).toContain(secondToken.trim());
    } finally {
      stopTrackingCollaborator();
    }
  });
});
