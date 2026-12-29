import { readFile } from "node:fs/promises";
import path from "node:path";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { UNRESOLVED_REFERENCE_HREF } from "@stll/api-contract/chat-reference-href";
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
const INVENTED_LABEL = "a passage it does not hold";
const ANSWER_OPENING = "The attached agreement states";
const DOCUMENT_PASSAGE = "Stella E2E test document.";
// Text is read every two minutes and indexed every minute, so a file that just
// missed both is ready after a little over three.
const textRead = { timeout: 210_000 };
const TEST_TIMEOUT_MS = 360_000;

test(
  "matter chat attaches a document, survives reload while answering, and opens the cited passage",
  { tag: CORE_WORKFLOW.chatAboutDocument },
  async ({ page, request }) => {
    // timeout: reading the document's text runs on schedules that together can
    // take over three minutes.
    test.setTimeout(TEST_TIMEOUT_MS);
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
    // A quote is checked against the text read from the file.
    await expect
      .poll(
        async () => {
          const { citationsStatus } = await apiGet<
            ApiOk<"v1/entities/:workspaceId/entity/:entityId", "get">
          >(request, `/entities/${matter.id}/entity/${entityId}`);
          return citationsStatus;
        },
        { ...textRead, message: "the text of the document is read" },
      )
      .toBe("none_found");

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

    // What follows is the saved answer, not the one still on the page.
    await page.reload({ waitUntil: "commit" });
    const citation = transcript.getByRole("link", {
      name: CITATION_LABEL,
      exact: true,
    });
    await expect(
      citation,
      "saved answer must show a clickable citation for the verified passage",
    ).toBeVisible(ready);
    await expect(transcript.getByText(INVENTED_LABEL)).toBeVisible(ready);
    await expect(
      transcript.getByRole("button", { name: INVENTED_LABEL, exact: true }),
      "a quote the document does not hold must not open it",
    ).toHaveCount(0);
    await expect(
      transcript.getByRole("link", { name: INVENTED_LABEL, exact: true }),
      "an unverified quote must not have a document address",
    ).toHaveCount(0);
    const chatUrl = page.url();
    let pageLoads = 0;
    page.on("request", (req) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        pageLoads += 1;
      }
    });
    await citation.click(ready);

    const pane = page.locator('[data-slot="inspector-dock-pane"]');
    await expect(pane).toBeVisible(ready);
    const runs = pane.locator(".layout-run-text:visible");
    await expect
      .poll(async () => (await runs.allTextContents()).join(""), ready)
      .toContain(DOCUMENT_PASSAGE);
    expect(pageLoads).toBe(0);

    await page
      .locator('[data-slot="inspector"]')
      .getByRole("button", { name: "Hide pane", exact: true })
      .click(ready);
    await expect(page.locator('[data-slot="inspector-dock"]')).toHaveAttribute(
      "data-state",
      "collapsed",
      ready,
    );
    await expect(runs).toHaveCount(0, ready);
    await composer.click(ready);
    await expect(composer).toBeFocused(ready);
    await expect(citation).toBeVisible(ready);
    expect(page.url()).toBe(chatUrl);
    expect(new URL(page.url()).pathname.split("/").at(-1)).toBe(threadId);

    const expectedHref = `#stella-entity=${matter.id}:${entityId}`;
    const readHistory = async () =>
      await apiGet<ApiOk<"v1/chat/threads/:threadId/messages", "get">>(
        request,
        `/chat/threads/${threadId}/messages?workspaceId=${matter.id}`,
      );
    await expect
      .poll(
        async () => {
          const history = await readHistory();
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
            documentLinks: assistantText.split(expectedHref).length - 1,
            refusedLinks:
              assistantText.split(UNRESOLVED_REFERENCE_HREF).length - 1,
          };
        },
        {
          ...ready,
          message:
            "the saved answer links the document for its real quote only",
        },
      )
      .toEqual({
        activeTurnId: null,
        count: 2,
        roles: ["user", "assistant"],
        documentLinks: 1,
        refusedLinks: 1,
      });

    const before = await readHistory();
    const note = "Please check the notice clause.";
    await transcript
      .getByRole("button", { name: "Comment", exact: true })
      .click(ready);
    const discussion = transcript.locator("[data-chat-message-comments]");
    await discussion
      .getByRole("textbox", { name: "Add a comment" })
      .click(ready);
    await page.keyboard.insertText(note);
    // The optimistic comment can appear before the browser receives the write.
    const posted = page.waitForResponse((response) => {
      const pathName = new URL(response.url()).pathname;
      return (
        response.request().method() === "POST" &&
        pathName.startsWith(`/v1/chat/threads/${threadId}/messages/`) &&
        pathName.endsWith("/comments")
      );
    }, ready);
    await discussion
      .getByRole("button", { name: "Comment", exact: true })
      .click(ready);
    const response = await posted;
    expect(response.ok()).toBe(true);
    await response.finished();
    const savedNote = discussion.getByText(note, { exact: true });
    await expect(savedNote).toBeVisible(ready);
    await page.reload({ waitUntil: "commit" });
    await expect(citation).toBeVisible(ready);
    await expect(savedNote).toBeVisible(ready);

    const comments = await apiGet<
      ApiOk<"v1/chat/threads/:threadId/comments", "get">
    >(request, `/chat/threads/${threadId}/comments`);
    expect(
      comments.items.map(({ body, messageId }) => ({ body, messageId })),
    ).toEqual([
      {
        body: note,
        messageId: before.messages.find(({ role }) => role === "assistant")?.id,
      },
    ]);
    const after = await readHistory();
    expect(after.messages).toEqual(before.messages);
  },
);
