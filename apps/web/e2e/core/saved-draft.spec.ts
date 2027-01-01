import type { Page } from "@playwright/test";
import { panic, Result } from "better-result";
import { readFile } from "node:fs/promises";

import { watchColleague } from "../core/evidence";
import { CORE_WORKFLOW } from "../core/workflows";
import { apiDownloadFileField, apiPost } from "../helpers/api";
import { itemDeleted } from "../helpers/deleted-item";
import { createUploadedDocumentRoute } from "../helpers/document";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { dropNativeFiles } from "../helpers/native-file-drop";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test as base } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const LEASE = "Heron lease.docx";
const FIRST_LINE = "Stella E2E test document.";
const TYPED = "KEPTWORDING";

const test = base.extend<{ interrupted: Page; matter: TestWorkspace }>({
  // The person's other computer: `page` remembers no tab of the document.
  interrupted: async ({ browser, browserErrors, request }, runFixture) => {
    const other = await openBrowserOf({ api: request, browser, browserErrors });
    const stopWatching = watchColleague(other.context);
    try {
      await runFixture(other.page);
    } finally {
      stopWatching();
      await other.close();
    }
  },
  matter: async ({ page, request }, runFixture, testInfo) => {
    const matter = await createTestWorkspace(request, "saved-draft");
    try {
      await runFixture(matter);
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
});

test(
  "text typed into a document that is deleted meanwhile comes back as a new document",
  { tag: CORE_WORKFLOW.savedDraft },
  async ({ interrupted, matter, page, request }, testInfo) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const uploadReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_60_SECONDS_MS };
    const lease = await createUploadedDocumentRoute({
      fileName: LEASE,
      request,
      workspace: matter,
    });
    const typing = (text: string) =>
      interrupted.locator(".layout-run-text", { hasText: text });

    await interrupted.goto(lease.path, { waitUntil: "domcontentloaded" });
    await typing(FIRST_LINE).click(ready);
    await expect(
      interrupted.locator(
        '[aria-label="Document content"][contenteditable="true"]',
      ),
    ).toBeVisible(ready);
    const checkpoint = interrupted.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/desktop-edit-sessions/") &&
        response.url().endsWith("/checkpoint"),
      ready,
    );
    await typing(FIRST_LINE).click(ready);
    // Put the caret before the full stop independently of font metrics.
    await interrupted.keyboard.press("End");
    await interrupted.keyboard.press("ArrowLeft");
    await interrupted.keyboard.type(TYPED);
    await expect(typing(TYPED)).toBeVisible(ready);
    expect((await checkpoint).ok()).toBe(true);

    // Closing the page can still finish the edit as a version. A crash runs no
    // leave handler: the edit stays open and the deletion ends it.
    const client = await interrupted.context().newCDPSession(interrupted);
    const crashed = interrupted.waitForEvent("crash", ready);
    const command = Result.tryPromise(
      async () => await client.send("Page.crash"),
    );
    await crashed;
    await interrupted.close();
    // Closing the crashed page may reject the command that is still out.
    await command;
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files");
    await page
      .locator('[data-slot="workspace-shell-content"]')
      .getByTitle(LEASE, { exact: true })
      .click({ ...ready, button: "right" });
    await page
      .getByRole("menuitem", { exact: true, name: "Delete" })
      .click(ready);
    const question = page.getByRole("alertdialog", { name: "Delete item" });
    await expect(question).toContainText(
      "Your unpublished changes are saved here. If you continue, you can download your changes from Saved drafts in this matter for 30 days.",
      ready,
    );
    await itemDeleted(
      page,
      { ...ready, matterId: matter.id, name: LEASE },
      async () =>
        await question
          .getByRole("button", { exact: true, name: "Delete anyway" })
          .click(ready),
    );

    // Nobody is told of their own deletion, so the matter itself leads there.
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    const drafts = page.getByRole("menuitem", {
      exact: true,
      name: "Saved drafts",
    });
    const remove = page.getByRole("menuitem", { exact: true, name: "Delete" });
    const wide = page.viewportSize() ?? panic("The page has no size");
    // An answer that comes while the menu is open moves nothing in it.
    for (const size of [{ width: 390, height: 844 }, wide]) {
      await page.setViewportSize(size);
      const asked = Promise.withResolvers<undefined>();
      const answer = Promise.withResolvers<undefined>();
      const list = (url: URL) =>
        url.pathname === `/v1/entities/${matter.id}/recovery-drafts`;
      await page.route(list, async (route) => {
        asked.resolve(undefined);
        await answer.promise;
        await route.fallback();
      });
      await page
        .getByRole("button", { exact: true, name: "Matter actions" })
        .click(ready);
      await asked.promise;
      // Opening scales the menu; a place is one only once it holds still.
      await remove.click({ ...ready, trial: true });
      const place = await remove.boundingBox();
      await expect(drafts).toHaveCount(0);
      answer.resolve(undefined);
      await drafts.click({ ...ready, trial: true });
      expect(await remove.boundingBox()).toEqual(place);
      await page.unroute(list);
      if (size !== wide) {
        await page.keyboard.press("Escape");
        await expect(remove).toBeHidden(ready);
      }
    }
    await drafts.click(ready);
    await page.waitForURL(`**/workspaces/${matter.id}/saved-drafts`, ready);
    const kept = page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ hasText: LEASE });
    await expect(kept).toHaveCount(1, ready);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      kept.getByRole("button", { name: "Download", exact: true }).click(ready),
    ]);
    const fileName = download.suggestedFilename();
    const file = testInfo.outputPath(fileName);
    await download.saveAs(file);

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files");
    await expect(
      page.getByRole("button", { name: "Upload your first documents" }),
    ).toBeVisible(ready);
    const files =
      (await page
        .locator('[data-slot="workspace-shell-content"]')
        .boundingBox()) ?? panic("The matter's files are not drawn");
    const [stored] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith(
            `/v1/uploads/${matter.id}/`,
          ) &&
          response.url().endsWith("/finalize"),
        uploadReady,
      ),
      dropNativeFiles(
        page,
        { x: files.x + files.width / 2, y: files.y + files.height - 16 },
        { dragOperationsMask: 1, files: [file], items: [] },
      ),
    ]);
    expect(stored.ok()).toBe(true);

    let recoveredId: string | undefined;
    await expect
      .poll(async () => {
        const tree = await apiPost<
          ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">
        >(request, `/entities/${matter.id}/filesystem-tree`, {});
        recoveredId = tree.items.at(0)?.entityId;
        return tree.items.length;
      }, uploadReady)
      .toBe(1);
    const recovered = recoveredId ?? panic("Missing recovered document");
    expect(recovered).not.toBe(lease.entityId);
    const field =
      findFileFieldForProperty(
        await readEntity(request, matter.id, recovered),
        matter.filePropertyId,
      ) ?? panic("Missing recovered file");
    const bytes = await apiDownloadFileField(request, matter.id, field.id);
    expect(bytes.equals(await readFile(file))).toBe(true);
    expect(plainDocumentText(await readDocumentXml(bytes))).toContain(
      `Stella E2E test document${TYPED}.`,
    );

    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${recovered}&field=${field.id}`,
      { waitUntil: "domcontentloaded" },
    );
    const readBack = page.locator(".layout-run-text", { hasText: TYPED });
    await expect(readBack).toBeVisible(ready);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(readBack).toBeVisible(ready);
  },
);
