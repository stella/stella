import { panic } from "better-result";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory } from "../helpers/docx";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const FILE = "Hearing notes.md";
const LAST_LINE = "The witness arrives at nine.";
const ORIGINAL = `# Hearing notes\n\n${LAST_LINE}`;
const ADDED = " Bring the signed deposition.";

test(
  "typed notes survive a folded panel and a failed save, and become one new version",
  { tag: CORE_WORKFLOW.markdownSave },
  async ({ page, request }, testInfo) => {
    const matter = await createTestWorkspace(request, "markdown-save");
    try {
      const { entityId } = await apiUploadDocx(
        request,
        matter.id,
        matter.filePropertyId,
        {
          name: FILE,
          mimeType: MARKDOWN_MIME_TYPE,
          buffer: Buffer.from(ORIGINAL),
        },
      );
      const entityPath = `/entities/${matter.id}/entity/${entityId}`;
      const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
      const notes = pane.getByRole("region", {
        name: "Markdown source",
        exact: true,
      });
      const save = pane.getByRole("button", { name: "Save", exact: true });
      const openNotes = async () => {
        await openSavedView(page, "Table", ready);
        await page
          .getByRole("button", { name: FILE, exact: true })
          .filter({ hasText: FILE })
          .click(ready);
        await expect(notes).toContainText(LAST_LINE, ready);
      };

      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openNotes();
      await notes.getByText(LAST_LINE).click(ready);
      await page.keyboard.press("End");
      await page.keyboard.type(ADDED);
      await expect(notes).toContainText(`${LAST_LINE}${ADDED}`, ready);
      await expect(save).toBeVisible(ready);

      // The sidebar's own button has the same name.
      const rail = page.getByRole("navigation", {
        name: "Inspector",
        exact: true,
      });
      await rail
        .getByRole("button", { name: "Hide pane", exact: true })
        .click(ready);
      await expect(notes).toBeHidden(ready);
      await rail
        .getByRole("button", { name: "Show pane", exact: true })
        .click(ready);
      await expect(
        notes,
        "the reopened panel continues the unsaved text",
      ).toContainText(`${LAST_LINE}${ADDED}`, ready);

      // The connection drops before the first save reaches the API.
      let dropped = 0;
      await page.route(
        ({ pathname }) =>
          pathname.replace(/\/$/u, "") ===
          `/v1/entities/${matter.id}/upload-version`,
        async (route) => {
          if (dropped > 0) {
            await route.fallback();
            return;
          }
          dropped += 1;
          await route.abort("connectionreset");
        },
      );
      await save.click(ready);
      await expect(page.getByText("Version upload failed").first()).toBeVisible(
        ready,
      );
      expect(dropped).toBe(1);
      await expect(
        notes,
        "a failed save keeps the text on the screen",
      ).toContainText(`${LAST_LINE}${ADDED}`, ready);
      await save.click(ready);
      await expect(page.getByText("New version uploaded").first()).toBeVisible(
        ready,
      );
      await expect(notes).toContainText(`${LAST_LINE}${ADDED}`, ready);
      await expect(save).toBeHidden(ready);

      await pane
        .locator('[data-slot="inspector-panel-header"]')
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(
        pane.locator('[data-slot="inspector-facet-bar"]'),
      ).toBeHidden(ready);
      await page.reload({ waitUntil: "domcontentloaded" });
      await openNotes();
      await expect(
        notes,
        "the saved text is there after a reload",
      ).toContainText(`${LAST_LINE}${ADDED}`, ready);

      const history = await readDocumentHistory(request, entityPath);
      expect(
        history.versions.map(({ versionNumber }) => versionNumber),
        "two presses of Save store one new version",
      ).toEqual([2, 1]);
      const [current, first] = history.versions;
      expect(history.currentVersionId).toBe(current?.id);
      const textOf = async (version: typeof current) =>
        (
          await apiDownloadFileField(
            request,
            matter.id,
            version?.file?.fieldId ?? panic("A version misses its file"),
          )
        ).toString("utf-8");
      expect(await textOf(current), "the new version holds the notes").toBe(
        `${ORIGINAL}${ADDED}`,
      );
      expect(await textOf(first), "the first version is unchanged").toBe(
        ORIGINAL,
      );
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
);
