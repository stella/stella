import type { Page } from "@playwright/test";
import * as v from "valibot";

import {
  GENERATED_VISUAL_MIME_TYPE,
  GENERATED_VISUAL_URI_PREFIX,
  generatedVisualPageSchema,
  generatedVisualPartSchema,
} from "@stll/api-contract/generated-visual";
import { toSafeId } from "@stll/api-contract/safe-id";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";

import { installDockedChatHistory } from "../helpers/docked-chat-fixtures";
import { dockedChatMessagePage } from "../helpers/docked-chat-history";
import { HYDRATION_TIMEOUT_MS } from "../helpers/global-search";
import { apiJson, contractJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";

const threadId = "019a0000-0000-7000-8000-000000000001";
const fileId = "019a0000-0000-7000-8000-000000000003";
const title = "Changing view";
const TALL = 1200;
const LINE = "The paragraph the reader is at.";
const SIZES = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
] as const;

const visual = v.parse(generatedVisualPageSchema, {
  title,
  html: `<div id="space" style="height:${TALL}px"></div><script>stella.ready();</script>`,
  data: {},
  links: [],
  literalLinks: [],
});
const part = v.parse(generatedVisualPartSchema, {
  type: "ui-resource",
  resource: {
    uri: `${GENERATED_VISUAL_URI_PREFIX}${fileId}`,
    mimeType: GENERATED_VISUAL_MIME_TYPE,
    text: title,
  },
  toolCallId: "visual-height-fixture",
  toolName: VISUAL_PREVIEW_TOOL_NAME,
});
const filler = Array.from(
  { length: 30 },
  (_, index) => `Paragraph ${index}. ${"Some words to read. ".repeat(12)}`,
).join("\n\n");
const content = `${filler}\n\n${LINE}\n\n${filler}`;

/** Enough painted frames for a new height to have reached the page. */
const settle = async (page: Page) => {
  await page.evaluate(async (frames) => {
    await new Promise<void>((resolve) => {
      const next = (left: number) => {
        if (left === 0) {
          resolve();
          return;
        }
        requestAnimationFrame(() => next(left - 1));
      };
      next(frames);
    });
  }, 30);
};

for (const viewport of SIZES) {
  test(`a view that changes out of sight leaves the text in place and fits when it is back, ${viewport.width}px wide`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await installDockedChatHistory(page);
    await page.route("**/v1/chat/threads/*/messages*", async (route) => {
      await respond(
        route,
        apiJson("v1/chat/threads/:threadId/messages", "get", {
          ...dockedChatMessagePage,
          messages: [
            {
              id: toSafeId<"chatMessage">(
                "019a0000-0000-7000-8000-000000000002",
              ),
              role: "assistant",
              revision: 0,
              edited: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              parts: [part, { type: "text", content }],
            },
          ],
        }),
      );
    });
    await page.route(`**/v1/user-files/${fileId}/visual`, async (route) => {
      await respond(
        route,
        contractJson(generatedVisualPageSchema, visual, {
          "cache-control": "private, no-store",
        }),
      );
    });
    await page.goto(`/chat/${threadId}`, { waitUntil: "commit" });
    await expect(
      page.locator("[data-chat-message-id]"),
      "the chat shows its message",
    ).toBeVisible({ timeout: HYDRATION_TIMEOUT_MS });
    const frame = page.locator(`iframe[title="${title}"]`);
    await expect(frame, "the view has its frame").toBeAttached();
    const frameHeight = async () => (await frame.boundingBox())?.height ?? 0;
    await expect
      .poll(frameHeight, { message: "the frame is as high as its view" })
      .toBeGreaterThanOrEqual(TALL);
    const line = page.getByText(LINE, { exact: true });
    const top = async () => (await line.boundingBox())?.y ?? Number.NaN;
    const space = page
      .frameLocator(`iframe[title="${title}"]`)
      .frameLocator("iframe")
      .locator("#space");
    for (const height of [500, 1600]) {
      await line.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await settle(page);
      const before = await top();
      expect(before).toBeGreaterThan(0);
      await space.evaluate((element, next) => {
        element.style.height = `${next}px`;
      }, height);
      await settle(page);
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
      // Chromium pauses a frame out of sight, so its height may come only now.
      await frame.evaluate((element) =>
        element.scrollIntoView({ block: "start" }),
      );
      await expect
        .poll(async () => Math.round(await frameHeight()))
        .toBe(height);
    }
  });
}
