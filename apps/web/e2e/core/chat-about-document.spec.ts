import { readFile } from "node:fs/promises";
import path from "node:path";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiUploadDocx } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const FILE_NAME = "Lease agreement.docx";
const CITATION_LABEL = "the governing passage";
const ANSWER_OPENING = "The attached agreement states";
const DOCUMENT_PASSAGE = "Stella E2E test document.";

test(
  "matter chat attaches a document, survives reload while answering, and opens the cited passage",
  { tag: CORE_WORKFLOW.chatAboutDocument },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "northwind-lease");
    const buffer = await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    );
    const { entityId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: FILE_NAME, mimeType: DOCX_MIME_TYPE, buffer },
    );

    await page.goto(`/chat/workspaces/${matter.id}/new`, {
      waitUntil: "commit",
    });
    await expect(page).toHaveURL(
      new RegExp(`/chat/workspaces/${matter.id}/[0-9a-f-]{36}$`, "u"),
      ready,
    );
    const threadId = new URL(page.url()).pathname.split("/").at(-1) ?? "";
    expect(threadId).toMatch(/^[0-9a-f-]{36}$/u);

    const composer = page.getByRole("textbox", {
      name: /type your question/iu,
    });
    await expect(composer).toBeVisible(ready);
    await composer.click(ready);
    await page.keyboard.press("@");

    const matterItem = page.getByRole("menuitem", { name: matter.name });
    await expect(matterItem).toBeVisible(ready);
    // Base UI requires real pointer movement onto a MenuSubTrigger to open its submenu.
    const box = await matterItem.boundingBox();
    if (!box) {
      throw new Error("Matter menu item is not laid out");
    }
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx - 6, cy - 4, { steps: 4 });
    await page.mouse.move(cx, cy, { steps: 4 });
    await page.mouse.move(cx + 3, cy + 1, { steps: 2 });
    const fileItem = page.getByRole("menuitem", { name: FILE_NAME });
    await expect(fileItem).toBeVisible(ready);
    await fileItem.click(ready);

    await page.keyboard.type(` ${MOCK_CHAT_PROMPT.citeDocumentPassage}`);
    await page.getByRole("button", { name: "Send message" }).click(ready);

    const transcript = page.getByRole("log");
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible(ready);
    await expect(transcript.getByText(ANSWER_OPENING)).toBeVisible(ready);

    // Reload while the scripted model is parked on the live turn; verify the
    // page rejoins the running turn, then click Stop to settle the saved answer.
    const join = page.waitForResponse(
      (response) =>
        /\/turns\/[^/]+\/join/u.test(response.url()) &&
        response.request().method() === "GET",
      ready,
    );
    await page.reload({ waitUntil: "commit" });
    expect((await join).ok()).toBe(true);
    await expect(stop).toBeVisible(ready);
    await expect(stop).toBeEnabled(ready);
    await stop.click(ready);
    await expect(stop).toBeHidden(ready);

    const citation = transcript.getByRole("button", {
      name: CITATION_LABEL,
      exact: true,
    });
    await expect(
      citation,
      "saved answer must show a clickable citation for the verified passage",
    ).toBeVisible(ready);
    await citation.click(ready);

    const pane = page.locator('[data-slot="inspector-dock-pane"]');
    await expect(pane).toBeVisible(ready);
    const runs = pane.locator(".layout-run-text:visible");
    await expect
      .poll(async () => (await runs.allTextContents()).join(""), ready)
      .toContain(DOCUMENT_PASSAGE);

    const expectedHref = `#stella-entity=${matter.id}:${entityId}`;
    await expect
      .poll(
        async () => {
          const history = await apiGet<
            ApiOk<"v1/chat/threads/:threadId/messages", "get">
          >(
            request,
            `/chat/threads/${threadId}/messages?workspaceId=${matter.id}`,
          );
          const assistantText = history.messages
            .filter(({ role }) => role === "assistant")
            .flatMap(({ parts }) =>
              parts.flatMap((part) =>
                part.type === "text" ? [part.content] : [],
              ),
            )
            .join("");
          return {
            activeTurnId: history.activeTurnId,
            count: history.messages.length,
            roles: history.messages.map(({ role }) => role),
            hasCanonicalCitation: assistantText.includes(expectedHref),
            hasUnresolvedCitation: assistantText.includes(
              "#stella-unresolved-ref",
            ),
          };
        },
        {
          ...ready,
          message: "saved answer must carry a canonical document citation",
        },
      )
      .toEqual({
        activeTurnId: null,
        count: 2,
        roles: ["user", "assistant"],
        hasCanonicalCitation: true,
        hasUnresolvedCitation: false,
      });
  },
);
