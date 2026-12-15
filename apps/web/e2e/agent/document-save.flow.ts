import { type APIRequestContext, expect } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiStatus, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { drawnSavedViewTabs } from "../helpers/saved-views";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";
import type { DriveScriptContext } from "./drive-context";

const editToken = "E2ESAVETOKEN";
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type DocumentSaveOptions = Pick<DriveScriptContext, "page"> &
  Partial<Pick<DriveScriptContext, "snap" | "measureAction">> & {
    request: APIRequestContext;
    workspace: TestWorkspace;
  };

export const verifyDocumentSave = async ({
  page,
  request,
  workspace,
  snap,
  measureAction,
}: DocumentSaveOptions) => {
  const buffer = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  expect(await readDocumentXml(buffer)).not.toContain(editToken);
  const uploaded = await apiUploadDocx(
    request,
    workspace.id,
    workspace.filePropertyId,
    {
      name: "stella-e2e-edit.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer,
    },
  );
  const currentField = async () =>
    findFileFieldForProperty(
      await readEntity(request, workspace.id, uploaded.entityId),
      workspace.filePropertyId,
    );
  const original =
    (await currentField()) ?? panic("Uploaded DOCX field missing");
  if (request !== page.request) {
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
  }
  await expect
    .poll(
      async () => await apiStatus(page.request, `/workspaces/${workspace.id}`),
      {
        message: "browser context can read the created workspace",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
      },
    )
    .toBe(200);
  const documentUrl = `/workspaces/${workspace.id}/${workspace.viewId}/document?entity=${uploaded.entityId}&field=`;
  await page.goto(`${documentUrl}${original.id}&editing=true`, {
    waitUntil: "domcontentloaded",
  });
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  const paragraph = page.locator(".layout-run-text", {
    hasText: "Stella E2E test document.",
  });
  await expect(paragraph).toBeVisible(ready);
  await snap?.("before-edit");
  await paragraph.click();
  await page.keyboard.type(editToken);
  const edited = page.locator(".layout-run-text", { hasText: editToken });
  await expect(edited).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS,
  });
  await snap?.("edited");
  const save = async () => {
    const [finalized] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("/desktop-edit-sessions/") &&
          response.url().endsWith("/finalize"),
        ready,
      ),
      page.locator(`a[href="/workspaces/${workspace.id}"]`).click(),
    ]);
    expect(finalized.ok()).toBe(true);
    await expect(page).toHaveURL(({ pathname }) => {
      const prefix = `/workspaces/${workspace.id}/`;
      return (
        pathname.startsWith(prefix) &&
        /^[^/]+\/?$/u.test(pathname.slice(prefix.length))
      );
    }, ready);
    await expect(drawnSavedViewTabs(page).first()).toBeVisible(ready);
    await expect
      .poll(
        async () => {
          const field = await currentField();
          return field !== undefined && field.id !== original.id;
        },
        {
          message: "saved DOCX version appears on the entity",
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        },
      )
      .toBe(true);
  };
  if (measureAction) {
    await measureAction("document: save a browser edit", save);
  } else {
    await save();
  }
  const saved = (await currentField()) ?? panic("Saved DOCX version missing");
  expect(saved.id).not.toBe(original.id);
  const bytes = await apiDownloadFileField(request, workspace.id, saved.id);
  expect(await readDocumentXml(bytes)).toContain(editToken);
  await page.goto(documentUrl + saved.id, { waitUntil: "domcontentloaded" });
  await expect(edited).toBeVisible(ready);
  await snap?.("reopened-saved-version");
};

export default async function runDocumentSave(context: DriveScriptContext) {
  const { page } = context;
  const workspace = await createTestWorkspace(page.request, "document-save");
  try {
    await verifyDocumentSave({ ...context, request: page.request, workspace });
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  } finally {
    await deleteTestWorkspace(page.request, workspace.id);
  }
}
