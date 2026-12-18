import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

test(
  "approving an automatic DOCX edit updates the inspector and saves one version",
  { tag: CORE_WORKFLOW.aiEdit },
  async ({ page, request }, testInfo) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const workspace = await createTestWorkspace(request, "ai-docx-edit");
    try {
      const fileName = "Review agreement.docx";
      const buffer = await readFile(
        path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
      );
      const originalText = plainDocumentText(await readDocumentXml(buffer));
      const editedText = originalText.replace(
        "test document",
        "revised agreement",
      );
      expect(editedText).not.toBe(originalText);
      const { entityId } = await apiUploadDocx(
        request,
        workspace.id,
        workspace.filePropertyId,
        { name: fileName, mimeType: DOCX_MIME_TYPE, buffer },
      );
      const entityPath = `/entities/${workspace.id}/entity/${entityId}`;
      const history = async () =>
        await readDocumentVersionIds(request, entityPath);
      const currentField = async () =>
        findFileFieldForProperty(
          await readEntity(request, workspace.id, entityId),
          workspace.filePropertyId,
        ) ?? panic("Missing current DOCX field");
      const initialField = await currentField();
      const before = await history();
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      const open = async () => {
        await openSavedView(page, "Table", ready);
        await page
          .getByRole("button", { exact: true, name: fileName })
          .filter({ hasText: fileName })
          .click(ready);
      };
      const sessionOpens: string[] = [];
      page.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;
        if (
          req.method() === "POST" &&
          pathname.endsWith("/desktop-edit-sessions/open")
        ) {
          sessionOpens.push(pathname);
        }
      });

      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await open();
      await expect(
        pane.locator(".layout-run-text", {
          hasText: "Stella E2E test document.",
        }),
      ).toBeVisible(ready);
      const chat = pane.locator('[data-slot="docked-chat-column"]');
      await chat
        .getByRole("button", { name: "Open attachments and tools menu" })
        .click(ready);
      await page.getByRole("menuitem", { name: "Edit mode" }).hover(ready);
      await page
        .getByRole("menuitemradio", { name: /Auto · rewrite/u })
        .press("Enter", ready);
      await chat
        .locator('.folio-ai-bar-editor [contenteditable="true"]')
        .fill(MOCK_CHAT_PROMPT.editDocument, ready);
      await chat.getByRole("button", { name: "Send message" }).click(ready);
      const approve = chat.getByRole("button", { name: "Allow once" });
      await expect(approve).toBeVisible(ready);
      expect(await history()).toEqual(before);
      // A pointer press on the approval must not acquire the editor lock.
      await approve.click();
      expect(sessionOpens).toEqual([]);

      const updated = pane.locator(".layout-run-text", {
        hasText: "revised agreement",
      });
      await expect(updated).toBeVisible(ready);
      const saved = await currentField();
      expect(saved.id).not.toBe(initialField.id);
      const bytes = await apiDownloadFileField(request, workspace.id, saved.id);
      expect(plainDocumentText(await readDocumentXml(bytes))).toBe(editedText);
      const after = await history();
      expect(after).toHaveLength(before.length + 1);
      expect(after.slice(1)).toEqual(before);

      await pane
        .locator('[data-slot="inspector-panel-header"]')
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(updated).toBeHidden(ready);
      await page.reload({ waitUntil: "domcontentloaded" });
      await open();
      await expect(updated).toBeVisible(ready);
      expect((await currentField()).id).toBe(saved.id);
      expect(await history()).toEqual(after);
      expect(sessionOpens).toEqual([]);
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
);
