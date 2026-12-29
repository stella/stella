import type { APIRequestContext, Page } from "@playwright/test";
import { panic, Result } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiGet, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentHistory,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const docxSend = v.object({
  forwardedProps: v.object({
    threadId: v.string(),
    editApplyMode: v.picklist(["manual", "auto"]),
    message: v.object({ role: v.literal("user") }),
    activeFile: v.object({
      fileFieldId: v.string(),
      docxEditSnapshot: v.object({
        blocks: v.array(
          v.object({
            text: v.string(),
            blockContentHash: v.optional(v.string()),
          }),
        ),
      }),
    }),
  }),
});

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type OpenDocxChatOptions = {
  page: Page;
  request: APIRequestContext;
  workspace: TestWorkspace;
  mode: "manual" | "auto";
};

const openDocxChat = async ({
  page,
  request,
  workspace,
  mode,
}: OpenDocxChatOptions) => {
  const fileName = "Review agreement.docx";
  const buffer = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const originalText = plainDocumentText(await readDocumentXml(buffer));
  const { entityId } = await apiUploadDocx(
    request,
    workspace.id,
    workspace.filePropertyId,
    { name: fileName, mimeType: DOCX_MIME_TYPE, buffer },
  );
  const entityPath = `/entities/${workspace.id}/entity/${entityId}`;
  const history = async () => await readDocumentVersionIds(request, entityPath);
  const currentField = async () =>
    findFileFieldForProperty(
      await readEntity(request, workspace.id, entityId),
      workspace.filePropertyId,
    ) ?? panic("Missing current DOCX field");
  const pane = page.locator('[data-slot="inspector-dock-pane"]');
  const open = async () => {
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("row")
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
    .getByRole("menuitemradio", {
      name: mode === "auto" ? /Auto · rewrite/u : /Manual review/u,
    })
    .press("Enter", ready);
  const sendEdit = async (prompt: string) => {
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
    const { forwardedProps } = v.parse(docxSend, body);
    expect(forwardedProps.editApplyMode).toBe(mode);
    return forwardedProps;
  };
  return {
    chat,
    currentField,
    entityId,
    expectParagraph,
    history,
    open,
    originalText,
    pane,
    runs,
    sendEdit,
    sessionOpens,
  };
};

test(
  "two approved DOCX edits in one chat each save a version and update the inspector",
  { tag: CORE_WORKFLOW.aiEdit },
  async ({ page, request }, testInfo) => {
    const workspace = await createTestWorkspace(request, "ai-docx-edit");
    try {
      const {
        chat,
        currentField,
        expectParagraph,
        history,
        open,
        originalText,
        pane,
        runs,
        sendEdit,
        sessionOpens,
      } = await openDocxChat({ page, request, workspace, mode: "auto" });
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
        const { threadId, activeFile } = await sendEdit(prompt);
        expect(activeFile.fileFieldId).toBe(field.id);
        const hash = activeFile.docxEditSnapshot.blocks.find(
          ({ text }) => text === source,
        )?.blockContentHash;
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

type SuggestionList = ApiOk<
  "v1/docx-suggestions/:workspaceId/entity/:entityId",
  "get"
>;

for (const { name, tag, isAnswered, isSaved } of [
  {
    name: "an accepted suggestion whose text was never saved is offered again after a crash",
    tag: CORE_WORKFLOW.aiAcceptUnsaved,
    isAnswered: true,
    isSaved: false,
  },
  {
    name: "a suggestion accepted before the page knows that it is stored is offered again after a crash",
    tag: CORE_WORKFLOW.aiAcceptUnanswered,
    isAnswered: false,
    isSaved: false,
  },
  {
    name: "a suggestion whose text was saved before a crash changes the document once",
    tag: CORE_WORKFLOW.aiAcceptSaved,
    isAnswered: false,
    isSaved: true,
  },
]) {
  test(name, { tag }, async ({ page, request, browserErrors }, testInfo) => {
    const workspace = await createTestWorkspace(request, "ai-docx-unsaved");
    const interrupted = await page.context().newPage();
    const detach = browserErrors.trackPage(interrupted);
    try {
      const {
        currentField,
        entityId,
        expectParagraph,
        history,
        originalText,
        sendEdit,
      } = await openDocxChat({
        page: interrupted,
        request,
        workspace,
        mode: "manual",
      });
      const versions = await history();
      const original = await currentField();
      const bytes = await apiDownloadFileField(
        request,
        workspace.id,
        original.id,
      );
      const suggestionsPath = `/docx-suggestions/${workspace.id}/entity/${entityId}`;
      const readPending = async () =>
        (
          await apiGet<SuggestionList>(
            request,
            `${suggestionsPath}?status=pending`,
          )
        ).items;
      const reviewBar = (tab: Page) =>
        tab.getByRole("toolbar", { name: "Suggestion review" });
      const acceptIn = (tab: Page) =>
        reviewBar(tab)
          .getByRole("button")
          .filter({ hasText: /^Accept$/u });
      const isStorePath = (url: URL) =>
        url.pathname.replace(/\/$/u, "") === `/v1${suggestionsPath}`;

      // The page lists a suggestion before the server has stored it.
      const stored = Promise.withResolvers<boolean>();
      if (isAnswered) {
        interrupted.on("response", (response) => {
          if (
            response.request().method() === "PUT" &&
            isStorePath(new URL(response.url()))
          ) {
            stored.resolve(response.ok());
          }
        });
      } else {
        await interrupted.route(isStorePath, async (route) => {
          if (route.request().method() !== "PUT") {
            await route.fallback();
            return;
          }
          // The server stores it, and the page is never told.
          stored.resolve((await route.fetch(ready)).ok());
        });
      }
      const decisions: string[] = [];
      interrupted.on("request", (sent) => {
        if (sent.method() === "PATCH" && sent.url().endsWith("/resolve")) {
          decisions.push(sent.url());
        }
      });
      await sendEdit(MOCK_CHAT_PROMPT.reviewDocument);
      await expect(acceptIn(interrupted)).toBeVisible(ready);
      expect(await stored.promise).toBe(true);
      const pending = await readPending();
      expect(pending).toHaveLength(1);

      // Either the text is saved, or no autosave reaches the server, as when
      // the connection drops.
      const autosaved = Promise.withResolvers<boolean>();
      const checkpoint = /\/desktop-edit-sessions\/[^/]+\/checkpoint$/u;
      if (isSaved) {
        interrupted.on("response", (response) => {
          if (checkpoint.test(new URL(response.url()).pathname)) {
            autosaved.resolve(response.ok());
          }
        });
      } else {
        await interrupted.route(checkpoint, async (route) => {
          await route.abort("connectionreset");
          autosaved.resolve(false);
        });
      }
      if (isAnswered) {
        const [resolved] = await Promise.all([
          interrupted.waitForResponse(
            (response) =>
              response.request().method() === "PATCH" &&
              new URL(response.url()).pathname.endsWith("/resolve"),
            ready,
          ),
          acceptIn(interrupted).click(ready),
        ]);
        expect(await resolved.json()).toMatchObject({ updated: true });
      } else {
        await acceptIn(interrupted).click(ready);
      }
      await expectParagraph("revised agreement");
      expect(await autosaved.promise).toBe(isSaved);
      expect(decisions).toHaveLength(isAnswered ? 1 : 0);

      const client = await page.context().newCDPSession(interrupted);
      const crashed = interrupted.waitForEvent("crash", ready);
      const command = Result.tryPromise(
        async () => await client.send("Page.crash"),
      );
      await crashed;
      await interrupted.close();
      // Closing the crashed target may reject the outstanding CDP command.
      await command;

      await page.context().addCookies((await request.storageState()).cookies);
      await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
        waitUntil: "domcontentloaded",
      });
      await openSavedView(page, "Table", ready);
      // The chat beside the table can name the file too.
      await page
        .getByRole("row")
        .getByRole("button", { exact: true, name: "Review agreement.docx" })
        .filter({ hasText: "Review agreement.docx" })
        .click(ready);
      await expect(acceptIn(page)).toBeVisible(ready);
      expect(await readPending()).toEqual(pending);
      expect(await history()).toEqual(versions);
      const current = await currentField();
      expect(current.id).toBe(original.id);
      const saved = await apiDownloadFileField(
        request,
        workspace.id,
        current.id,
      );
      expect(saved.equals(bytes)).toBe(true);
      if (isSaved) {
        // Accepting opens the draft, which holds the text already.
        await acceptIn(page).click(ready);
        await expect(
          page.getByText(
            "The text of this suggestion is already in the document, so it was not inserted again.",
          ),
        ).toBeVisible(ready);
        await expect(acceptIn(page)).toBeHidden(ready);
        await expect(
          page.getByText("The text changed after this suggestion was made."),
        ).toBeHidden();
        const pane = page.locator('[data-slot="inspector-dock-pane"]');
        const runs = pane.locator(".layout-run-text:visible");
        const text = (await runs.allTextContents()).join("");
        expect(text.split("revised agreement")).toHaveLength(2);
        // Until the draft is published, the suggestion belongs to it.
        await expect.poll(readPending, ready).toEqual(
          pending.map((suggestion) => ({
            ...suggestion,
            appliedMode: "tracked-changes",
            draftHolder: "self",
          })),
        );
        expect(await history()).toEqual(versions);

        await pane
          .locator('[data-slot="inspector-panel-header"]')
          .getByRole("button", { name: "Close", exact: true })
          .click(ready);
        await expect.poll(history, ready).toHaveLength(versions.length + 1);
        expect((await history()).slice(1)).toEqual(versions);
        const { items: accepted } = await apiGet<SuggestionList>(
          request,
          `${suggestionsPath}?status=accepted`,
        );
        expect(accepted.map(({ id }) => id)).toEqual(
          pending.map(({ id }) => id),
        );
        expect(await readPending()).toEqual([]);
        const published = await apiDownloadFileField(
          request,
          workspace.id,
          (await currentField()).id,
        );
        expect(plainDocumentText(await readDocumentXml(published))).toBe(
          originalText.replace("test document", "revised agreement"),
        );
      }
    } finally {
      detach();
      await interrupted.close();
      await deleteTestWorkspace(request, workspace.id, {
        leave: { page, testInfo },
      });
    }
  });
}

for (const { status, tag, button } of [
  { status: "accepted", tag: CORE_WORKFLOW.aiAccept, button: /^Accept$/u },
  {
    status: "accepted",
    tag: CORE_WORKFLOW.aiAcceptReplay,
    button: /^Accept$/u,
  },
  { status: "rejected", tag: CORE_WORKFLOW.aiReview, button: /^Reject$/u },
] as const) {
  test(
    `manual DOCX suggestion stays in Preview and remains ${status} after close and reload${tag === CORE_WORKFLOW.aiAcceptReplay ? " despite a lost reply" : ""}`,
    { tag },
    async ({ page, request }, testInfo) => {
      const workspace = await createTestWorkspace(request, `ai-docx-${status}`);
      try {
        const {
          entityId,
          expectParagraph,
          open,
          originalText,
          pane,
          runs,
          sendEdit,
          history,
          currentField,
        } = await openDocxChat({ page, request, workspace, mode: "manual" });
        const versions = await history();
        const original = await currentField();
        const bytes = await apiDownloadFileField(
          request,
          workspace.id,
          original.id,
        );
        const suggestionsPath = `/docx-suggestions/${workspace.id}/entity/${entityId}`;
        const readSuggestions = async (
          filter: "pending" | "accepted" | "rejected",
        ) =>
          (
            await apiGet<SuggestionList>(
              request,
              `${suggestionsPath}?status=${filter}`,
            )
          ).items;
        const preview = pane
          .locator('[data-slot="inspector-facet-bar"]:visible')
          .getByRole("tab", { name: "Preview", selected: true });
        const bar = page.getByRole("toolbar", { name: "Suggestion review" });
        await expect(preview).toBeVisible(ready);
        await expect(bar).toBeHidden(ready);

        const [created, sent] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "PUT" &&
              new URL(response.url()).pathname.replace(/\/$/u, "") ===
                `/v1${suggestionsPath}`,
            ready,
          ),
          sendEdit(MOCK_CHAT_PROMPT.reviewDocument),
        ]);
        expect(created.ok()).toBe(true);
        const pending = await readSuggestions("pending");
        expect(pending).toHaveLength(1);
        const row = pending.at(0) ?? panic("Missing pending DOCX suggestion");
        const hash = sent.activeFile.docxEditSnapshot.blocks.find(
          ({ text }) => text === "Stella E2E test document.",
        )?.blockContentHash;
        expect(hash).toBeTruthy();
        expect(row).toMatchObject({
          origin: "chat",
          status: "pending",
          opPayload: {
            type: "replaceInBlock",
            find: "test document",
            replace: "revised agreement",
            precondition: { blockContentHash: hash },
          },
        });
        // Facet switches keep the editor mounted but hide the document.
        await expect(bar).toBeVisible(ready);
        await expect(preview).toBeVisible(ready);
        await expect(runs.first()).toBeVisible(ready);

        expect(await history()).toEqual(versions);
        if (status === "accepted") {
          await bar
            .getByRole("combobox", { name: "as", exact: true })
            .click(ready);
          await page
            .getByRole("option", { name: "Direct", exact: true })
            .click(ready);
        }
        const pathToResolve = `/v1${suggestionsPath}/suggestion/${row.id}/resolve`;
        const matchesDecision = (url: URL) =>
          url.pathname.replace(/\/$/u, "") === pathToResolve;
        let committedKey: string | null = null;
        if (tag === CORE_WORKFLOW.aiAcceptReplay) {
          // Commit through the real endpoint, then drop only its reply. The
          // browser's next request must reach the server without interception.
          await page.route(
            matchesDecision,
            async (route) => {
              const committed = await route.fetch(ready);
              expect(committed.ok()).toBe(true);
              expect(await committed.json()).toMatchObject({ updated: true });
              committedKey = await route
                .request()
                .headerValue("Idempotency-Key");
              await route.abort("connectionreset");
            },
            { times: 1 },
          );
        }
        const [resolved] = await Promise.all([
          page.waitForResponse(
            (response) =>
              response.request().method() === "PATCH" &&
              matchesDecision(new URL(response.url())),
            ready,
          ),
          // Narrow toolbars hide the label visually, leaving the icon clickable.
          bar.getByRole("button").filter({ hasText: button }).click(ready),
        ]);
        expect(resolved.ok()).toBe(true);
        if (tag === CORE_WORKFLOW.aiAcceptReplay) {
          expect(committedKey).toBeTruthy();
          expect(await resolved.request().headerValue("Idempotency-Key")).toBe(
            committedKey,
          );
          expect(await resolved.json()).toMatchObject({ updated: true });
        }
        await pane
          .locator('[data-slot="inspector-panel-header"]')
          .getByRole("button", { name: "Close", exact: true })
          .click(ready);
        await expect(runs).toHaveCount(0, ready);
        if (status === "accepted") {
          await expect.poll(history, ready).toHaveLength(versions.length + 1);
        }
        const published = await history();
        if (status === "accepted") {
          expect(published).toHaveLength(versions.length + 1);
          expect(published.slice(1)).toEqual(versions);
        } else {
          expect(published).toEqual(versions);
        }
        await page.reload({ waitUntil: "domcontentloaded" });
        await open();
        await expectParagraph(
          status === "accepted"
            ? "Stella E2E revised agreement."
            : "Stella E2E test document.",
        );
        expect(await readSuggestions("pending")).toEqual([]);
        expect(await readSuggestions(status)).toEqual([
          expect.objectContaining({
            id: row.id,
            status,
            appliedMode: status === "accepted" ? "direct" : null,
          }),
        ]);
        const reopened = await readDocumentHistory(
          request,
          `/entities/${workspace.id}/entity/${entityId}`,
        );
        expect(reopened.versions.map(({ id }) => id)).toEqual(published);
        const current = await currentField();
        const saved = await apiDownloadFileField(
          request,
          workspace.id,
          current.id,
        );
        if (status === "accepted") {
          expect(current.id).not.toBe(original.id);
          const latest =
            reopened.versions.at(0) ?? panic("Missing accepted version");
          expect(reopened.currentVersionId).toBe(latest.id);
          expect(latest.file?.fieldId).toBe(current.id);
          const xml = await readDocumentXml(saved);
          expect(xml).not.toMatch(/<w:(?:ins|del)\b/u);
          expect(plainDocumentText(xml)).toBe(
            originalText.replace("test document", "revised agreement"),
          );
        } else {
          expect(current.id).toBe(original.id);
          expect(saved.equals(bytes)).toBe(true);
        }
        await expect(bar).toBeHidden(ready);
      } finally {
        await deleteTestWorkspace(request, workspace.id, {
          leave: { page, testInfo },
        });
      }
    },
  );
}
