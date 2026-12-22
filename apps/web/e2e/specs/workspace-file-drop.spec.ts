import type { APIRequestContext, Page, Request } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  apiDownloadFileField,
  apiPost,
  apiPut,
  apiStatus,
} from "../helpers/api";
import { findFileFieldForProperty, readEntity } from "../helpers/docx";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");

type DragData = {
  dragOperationsMask: number;
  files: string[];
  items: never[];
};

const dropNativeFiles = async (
  page: Page,
  point: { x: number; y: number },
  data: DragData,
) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragEnter",
    ...point,
    data,
  });
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragOver",
    ...point,
    data,
  });
  // Drop targets are resolved on dragenter and dragover. A drop zone that
  // re-registers mid-drag (the Files view re-renders when its listing
  // arrives) is found only by a later dragover; a real drag sends dragover
  // continuously, so let two frames pass and hover again before dropping.
  await page.evaluate(
    async () =>
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragOver",
    ...point,
    data,
  });
  await cdp.send("Input.dispatchDragEvent", { type: "drop", ...point, data });
};

const openFilesView = async (
  page: Page,
  request: APIRequestContext,
  testWorkspace: TestWorkspace,
) => {
  const { cookies } = await request.storageState();
  await page.context().addCookies(cookies);
  await expect
    .poll(
      async () =>
        await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
      {
        message: "browser context can read the created workspace",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
      },
    )
    .toBe(200);
  await page.goto(`/workspaces/${testWorkspace.id}/${testWorkspace.viewId}`, {
    waitUntil: "domcontentloaded",
  });
  await openSavedView(page, "Files");
};

const createFolder = async (
  request: APIRequestContext,
  workspaceId: string,
  name: string,
) =>
  await apiPut<{ entityId: string }>(request, `/entities/${workspaceId}`, {
    name,
    kind: "folder",
  });

const expectSavedUpload = async (
  request: APIRequestContext,
  { id, filePropertyId }: TestWorkspace,
  expectedParentId: string | null,
) => {
  // A pending upload renders the same row as a saved file.
  let savedId: string | undefined;
  await expect
    .poll(
      async () => {
        const tree = await apiPost<
          ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
        >(request, `/entities/${id}/filesystem-tree`, {});
        const matches = tree.items.filter(({ fields }) =>
          fields.some(
            ({ propertyId, content }) =>
              propertyId === filePropertyId &&
              content.type === "file" &&
              content.fileName === path.basename(DOCX_PATH),
          ),
        );
        savedId = matches.at(0)?.entityId;
        return matches.map(({ parentId }) => parentId);
      },
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS },
    )
    .toEqual([expectedParentId]);
  const saved = await readEntity(
    request,
    id,
    savedId ?? panic("Missing uploaded document"),
  );
  const field =
    findFileFieldForProperty(saved, filePropertyId) ??
    panic("Missing stored file");
  const bytes = await apiDownloadFileField(request, id, field.id);
  expect(
    bytes.equals(await readFile(DOCX_PATH)),
    "Stored file matches the selected DOCX",
  ).toBe(true);
};

const uploadParentId = (uploadRequest: Request): unknown => {
  const body: unknown = uploadRequest.postDataJSON();
  return typeof body === "object" && body !== null && "parentId" in body
    ? body.parentId
    : undefined;
};

test.describe("workspace file drop", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "workspace-file-drop");
  });

  test.afterEach(async ({ page, request }) => {
    if (workspace === null) {
      return;
    }

    // The upload starts follow-up work from the open page; close it first so
    // nothing it sends can race the matter's deletion.
    await page.close();
    await deleteTestWorkspace(request, workspace.id);
    workspace = null;
  });

  test(
    "the complete Files viewport accepts native file drops",
    { tag: CORE_WORKFLOW.upload },
    async ({ page, request }) => {
      test.slow();

      const testWorkspace = workspace;
      if (testWorkspace === null) {
        throw new Error("Test workspace was not created");
      }

      await openFilesView(page, request, testWorkspace);
      await expect(
        page.getByRole("button", { name: "Upload your first documents" }),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });

      const shellContent = page.locator(
        '[data-slot="workspace-shell-content"]',
      );
      const dropZone = shellContent.locator(
        ':scope > [data-slot="file-drop-zone"]',
      );
      await expect(dropZone).toHaveCount(1);

      const shellBox = await shellContent.boundingBox();
      const dropZoneBox = await dropZone.boundingBox();
      if (shellBox === null || dropZoneBox === null) {
        throw new Error("Workspace file drop geometry is unavailable");
      }

      expect(dropZoneBox.x).toBeCloseTo(shellBox.x, 0);
      expect(dropZoneBox.y).toBeCloseTo(shellBox.y, 0);
      expect(dropZoneBox.width).toBeCloseTo(shellBox.width, 0);
      expect(dropZoneBox.height).toBeGreaterThanOrEqual(shellBox.height);

      // A file reservation can succeed even when writing its bytes fails.
      const [finalized] = await Promise.all([
        page.waitForResponse(
          (response) => {
            const pathname = new URL(response.url()).pathname;
            return (
              response.request().method() === "POST" &&
              pathname.startsWith(`/v1/uploads/${testWorkspace.id}/`) &&
              /\/[^/]+\/finalize\/?$/u.test(pathname)
            );
          },
          { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS },
        ),
        dropNativeFiles(
          page,
          {
            x: shellBox.x + shellBox.width / 2,
            y: shellBox.y + shellBox.height - 16,
          },
          { dragOperationsMask: 1, files: [DOCX_PATH], items: [] },
        ),
      ]);
      expect(finalized.ok()).toBe(true);
      await expectSavedUpload(request, testWorkspace, null);
      await page.reload({ waitUntil: "domcontentloaded" });
      await openSavedView(page, "Files");
      await expect(
        shellContent.getByRole("button", { name: /^simple\.docx\b/u }),
      ).toHaveCount(1, { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS });
    },
  );
  test("a native file dropped on a folder row uploads into that folder", async ({
    page,
    request,
  }) => {
    test.slow();

    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const folderName = "Drop target folder";
    const folder = await createFolder(request, testWorkspace.id, folderName);

    await openFilesView(page, request, testWorkspace);
    const folderLabel = page.getByTitle(folderName, { exact: true });
    await expect(folderLabel).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    const folderBox = await folderLabel.boundingBox();
    if (folderBox === null) {
      throw new Error("Folder row geometry is unavailable");
    }

    const upload = page.waitForRequest(
      (candidate) =>
        candidate.method() === "POST" &&
        candidate.url().endsWith("/entity-create/tree"),
    );
    await dropNativeFiles(
      page,
      {
        x: folderBox.x + folderBox.width / 2,
        y: folderBox.y + folderBox.height / 2,
      },
      { dragOperationsMask: 1, files: [DOCX_PATH], items: [] },
    );
    expect(uploadParentId(await upload)).toBe(folder.entityId);
    await expectSavedUpload(request, testWorkspace, folder.entityId);

    await folderLabel.dblclick();
    await expect(
      page
        .locator('[data-slot="workspace-shell-content"]')
        .getByRole("button", { name: /^simple\.docx\b/u }),
    ).toHaveCount(1, { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS });
  });

  test("the keyboard upload inside a folder still targets that folder", async ({
    page,
    request,
  }) => {
    test.slow();

    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }
    const folderName = "Keyboard target folder";
    const folder = await createFolder(request, testWorkspace.id, folderName);

    await openFilesView(page, request, testWorkspace);
    const folderLabel = page.getByTitle(folderName, { exact: true });
    await expect(folderLabel).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await folderLabel.dblclick();

    const shellContent = page.locator('[data-slot="workspace-shell-content"]');
    // The folder add menu is the visible button named by its own text.
    // The tree also renders a hidden context-menu anchor.
    const addButton = shellContent
      .getByRole("button", { exact: true, name: "Add" })
      .and(page.locator(":not([aria-label])"))
      .filter({ visible: true });
    await addButton.focus();
    await page.keyboard.press("Enter");
    const uploadItem = page.getByRole("menuitem", {
      exact: true,
      name: "Upload files",
    });
    await expect(uploadItem).toBeVisible();
    await uploadItem.focus();

    const chooser = page.waitForEvent("filechooser");
    const presign = page.waitForRequest(
      (candidate) =>
        candidate.method() === "POST" && candidate.url().endsWith("/presign"),
    );
    await page.keyboard.press("Enter");
    await (await chooser).setFiles(DOCX_PATH);
    expect(uploadParentId(await presign)).toBe(folder.entityId);
    await expectSavedUpload(request, testWorkspace, folder.entityId);
  });
});
