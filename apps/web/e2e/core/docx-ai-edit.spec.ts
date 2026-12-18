import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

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

const docxSend = v.object({
  forwardedProps: v.object({
    threadId: v.string(),
    message: v.object({ role: v.literal("user") }),
    activeFile: v.object({
      fileFieldId: v.string(),
      docxEditSnapshot: v.object({
        blocks: v.array(
          v.object({
            text: v.string(),
            blockTextHash: v.optional(v.string()),
          }),
        ),
      }),
    }),
  }),
});

test(
  "two approved DOCX edits in one chat each save a version and update the inspector",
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
      const finalText = editedText.replace(
        "revised agreement",
        "final contract",
      );
      expect(editedText).not.toBe(originalText);
      expect(finalText).not.toBe(editedText);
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
      const runs = pane.locator(".layout-run-text:visible");
      const expectParagraph = async (text: string) => {
        await expect
          .poll(async () => (await runs.allTextContents()).join(""), ready)
          .toContain(text);
      };
      await expectParagraph("Stella E2E test document.");
      const chat = pane.locator('[data-slot="docked-chat-column"]');
      await chat
        .getByRole("button", { name: "Open attachments and tools menu" })
        .click(ready);
      await page.getByRole("menuitem", { name: "Edit mode" }).hover(ready);
      await page
        .getByRole("menuitemradio", { name: /Auto · rewrite/u })
        .press("Enter", ready);
      const approveEdit = async ({
        prompt,
        source,
        replacement,
        expectedText,
      }: {
        prompt: string;
        source: string;
        replacement: string;
        expectedText: string;
      }) => {
        const before = await history();
        const field = await currentField();
        await chat
          .locator('.folio-ai-bar-editor [contenteditable="true"]')
          .fill(prompt, ready);
        const [send] = await Promise.all([
          page.waitForRequest(
            (req) =>
              req.method() === "POST" &&
              /\/v1\/chat\/?$/u.test(new URL(req.url()).pathname),
            ready,
          ),
          chat.getByRole("button", { name: "Send message" }).click(ready),
        ]);
        const body: unknown = send.postDataJSON();
        const {
          forwardedProps: { threadId, activeFile },
        } = v.parse(docxSend, body);
        expect(activeFile.fileFieldId).toBe(field.id);
        const hash = activeFile.docxEditSnapshot.blocks.find(
          ({ text }) => text === source,
        )?.blockTextHash;
        expect(hash).toBeTruthy();

        const approve = chat.getByRole("button", { name: "Allow once" });
        await expect(approve).toBeVisible(ready);
        expect(await history()).toEqual(before);
        // A pointer press on the approval must not acquire the editor lock.
        await approve.click();
        expect(sessionOpens).toEqual([]);
        await expectParagraph(replacement);
        await expect(approve).toBeHidden(ready);
        const saved = await currentField();
        expect(saved.id).not.toBe(field.id);
        const bytes = await apiDownloadFileField(
          request,
          workspace.id,
          saved.id,
        );
        expect(plainDocumentText(await readDocumentXml(bytes))).toBe(
          expectedText,
        );
        const after = await history();
        expect(after).toHaveLength(before.length + 1);
        expect(after.slice(1)).toEqual(before);
        return { threadId, hash, saved, after, before, field };
      };
      const first = await approveEdit({
        prompt: MOCK_CHAT_PROMPT.editDocument,
        source: "Stella E2E test document.",
        replacement: "Stella E2E revised agreement.",
        expectedText: editedText,
      });
      const second = await approveEdit({
        prompt: MOCK_CHAT_PROMPT.editDocumentAgain,
        source: "Stella E2E revised agreement.",
        replacement: "Stella E2E final contract.",
        expectedText: finalText,
      });
      expect(second.threadId).toBe(first.threadId);
      expect(second.hash).not.toBe(first.hash);
      expect(second.field.id).toBe(first.saved.id);
      expect(second.before).toEqual(first.after);

      await pane
        .locator('[data-slot="inspector-panel-header"]')
        .getByRole("button", { name: "Close", exact: true })
        .click(ready);
      await expect(runs).toHaveCount(0, ready);
      await page.reload({ waitUntil: "domcontentloaded" });
      await open();
      await expectParagraph("Stella E2E final contract.");
      expect((await currentField()).id).toBe(second.saved.id);
      expect(await history()).toEqual(second.after);
      expect(sessionOpens).toEqual([]);
    } finally {
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  },
);
