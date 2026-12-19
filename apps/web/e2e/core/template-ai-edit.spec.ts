import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDelete, apiGet, apiUploadTemplate } from "../helpers/api";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import type { ApiOk } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { readDownload } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const templateSend = v.object({
  forwardedProps: v.object({
    editApplyMode: v.literal("manual"),
    message: v.object({ role: v.literal("user") }),
    activeTemplate: v.object({
      templateId: v.string(),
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
  "an AI edit sent before leaving Studio can be accepted and saved after reopening the template",
  { tag: CORE_WORKFLOW.templateAiEdit },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const buffer = await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    );
    const original = plainDocumentText(await readDocumentXml(buffer));
    const source = "Stella E2E test document.";
    const replacement = "Stella E2E revised agreement.";
    expect(original).toContain(source);
    const template = await apiUploadTemplate(request, {
      file: { name: "Agreement.docx", mimeType: DOCX_MIME_TYPE, buffer },
      name: `Agreement ${randomUUID()}`,
    });
    const resume = Promise.withResolvers<undefined>();
    try {
      const library = "/knowledge/templates";
      const studio = `${library}?template=${template.id}`;
      const paragraph = page.locator(".layout-run-text", { hasText: source });
      const openStudio = async () => {
        await page
          .getByRole("button", { name: template.name, exact: true })
          .click(ready);
        await expect(page).toHaveURL(studio, ready);
        await expect(paragraph).toBeVisible(ready);
      };
      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(library, { waitUntil: "domcontentloaded" });
      await openStudio();

      // Hold the real send after the snapshot was captured. A fast provider
      // must not finish the turn before the first Studio instance unmounts.
      let body: unknown;
      await page.route(/\/v1\/chat\/?(?:\?|$)/u, async (route) => {
        if (route.request().method() === "POST" && body === undefined) {
          body = route.request().postDataJSON();
          await resume.promise;
        }
        await route.continue();
      });
      const prompt = MOCK_CHAT_PROMPT.editTemplate;
      const composer = page.locator(
        '.folio-ai-bar-editor [contenteditable="true"]',
      );
      await composer.fill(prompt, ready);
      await page.getByRole("button", { name: "Send message" }).click(ready);
      await expect.poll(() => body !== undefined, ready).toBe(true);
      const {
        forwardedProps: { activeTemplate },
      } = v.parse(templateSend, body);
      expect(activeTemplate.templateId).toBe(template.id);
      expect(
        activeTemplate.docxEditSnapshot.blocks.find(
          ({ text }) => text === source,
        )?.blockTextHash,
      ).toBeTruthy();

      // The breadcrumb replaces the history entry. A hard navigation here
      // would destroy the in-flight runtime we need the next view to reuse.
      await page
        .getByRole("button", { name: "Templates", exact: true })
        .click(ready);
      await expect(page).toHaveURL(library, ready);
      await expect(paragraph).toHaveCount(0, ready);
      await expect(composer).toHaveCount(0, ready);
      await openStudio();
      const thread = page.getByRole("dialog").filter({ hasText: prompt });
      await expect(thread).toBeVisible(ready);
      resume.resolve(undefined);

      const pending = thread.locator('[data-status="pending"]').filter({
        hasText: "revised agreement",
      });
      await expect(pending).toHaveCount(1, ready);
      await pending
        .getByRole("button", { name: "Accept", exact: true })
        .click(ready);
      const editor = page.getByRole("textbox", { name: "Document content" });
      await expect(editor).toContainText(replacement, ready);
      await page
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);
      await expect(
        page.getByRole("heading", { name: "Template saved", exact: true }),
      ).toBeVisible(ready);

      const bytes = await readDownload(async () => {
        const saved = await apiGet<ApiOk<"v1/templates/:templateId", "get">>(
          request,
          `/templates/${template.id}`,
        );
        expect(saved.id).toBe(template.id);
        const download = await request.get(saved.download.downloadUrl, ready);
        expect(download.ok()).toBe(true);
        return download;
      });
      const xml = await readDocumentXml(bytes);
      expect(plainDocumentText(xml)).toBe(
        original.replace(source, () => replacement),
      );

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(studio, ready);
      await expect(editor).toContainText(replacement, ready);
      const runs = page.locator(".layout-run-text:visible");
      await expect
        .poll(async () => (await runs.allTextContents()).join(""), ready)
        .toContain(replacement);
    } finally {
      resume.resolve(undefined);
      await apiDelete(request, `/templates/${template.id}`);
    }
  },
);
