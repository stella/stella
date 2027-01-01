import type { APIRequestContext, Page } from "@playwright/test";
import { EventType } from "@tanstack/ai/client";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import * as v from "valibot";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { toSafeId } from "@stll/api-contract/safe-id";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiPost, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory } from "../helpers/docx";
import { closeNotice } from "../helpers/notice";
import { readPdfPages, textPdf } from "../helpers/pdf";
import {
  apiError,
  apiJson,
  emptyReply,
  eventStream,
  respond,
  staticBody,
} from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const original = "Rent 100";
const changed = "Rent 200";
const checkpointRoute = /\/desktop-edit-sessions\/[^/]+\/checkpoint$/u;
let workspace: TestWorkspace | null = null;

test.beforeEach(async ({ request }) => {
  workspace = await createTestWorkspace(request, "pdf-draft");
});

test.afterEach(async ({ page, request }, testInfo) => {
  if (workspace) {
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  }
});

const typeDraft = async (page: Page, request: APIRequestContext) => {
  const matter = workspace ?? panic("Missing PDF matter");
  const buffer = textPdf([[original]]);
  const { entityId, fieldId } = await apiUploadDocx(
    request,
    matter.id,
    matter.filePropertyId,
    {
      name: "Lease.pdf",
      mimeType: PDF_MIME_TYPE,
      buffer,
    },
  );
  const history = async () =>
    await readDocumentHistory(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
  const expectSaved = async () => {
    await expect
      .poll(async () => (await history()).versions.length, ready)
      .toBe(2);
    const saved =
      (await history()).versions.at(0)?.file?.fieldId ??
      panic("Missing saved PDF");
    const bytes = await apiDownloadFileField(request, matter.id, saved);
    expect((await readPdfPages(bytes)).map(({ text }) => text.trim())).toEqual([
      changed,
    ]);
    expect(
      (await apiDownloadFileField(request, matter.id, fieldId)).equals(buffer),
    ).toBe(true);
  };
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
    { waitUntil: "domcontentloaded" },
  );
  await page
    .locator("[data-text-layer] span", { hasText: original })
    .first()
    .click(ready);
  const draft = page.locator("[data-pdf-edit] textarea");
  await draft.fill(changed, ready);
  return {
    entityId,
    fieldId,
    draft,
    history,
    expectSaved,
  };
};

const matters = (page: Page) =>
  page.getByRole("link", { name: "Matters", exact: true }).first();

for (const exit of ["reload", "close", "back"] as const) {
  test(`an uncommitted PDF draft survives cancelling browser ${exit}`, async ({
    page,
    request,
  }) => {
    if (exit === "back") {
      await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
    }
    const { draft, history } = await typeDraft(page, request);
    const asked = page.waitForEvent("dialog", ready).then(async (dialog) => {
      const type = dialog.type();
      await dialog.dismiss();
      return type;
    });
    switch (exit) {
      case "reload":
        await page.evaluate(() => window.location.reload());
        break;
      case "back":
        await page.evaluate(() => window.history.back());
        break;
      case "close":
        await page.close({ runBeforeUnload: true });
        break;
    }
    expect(await asked).toBe("beforeunload");
    await expect(draft).toHaveValue(changed);
    expect((await history()).versions).toHaveLength(1);
    await draft.press("Escape");
  });
}

test("leaving a PDF for another page saves the typed line", async ({
  page,
  request,
}) => {
  const { expectSaved } = await typeDraft(page, request);
  await matters(page).click(ready);
  await expect(page).toHaveURL(
    ({ pathname }) => pathname === "/workspaces",
    ready,
  );
  await expectSaved();
});

for (const status of [401, 403] as const) {
  test(`a PDF edit survives a ${status} response and can be saved again`, async ({
    page,
    request,
    browserErrors,
  }) => {
    const { draft, history, expectSaved } = await typeDraft(page, request);
    browserErrors.expectCaptured(
      status === 401
        ? /the server responded with a status of 401|Error: Please sign in again/u
        : /the server responded with a status of 403|Error: You do not have permission to do this/u,
    );
    await page.route(
      checkpointRoute,
      async (requestRoute) =>
        await respond(
          requestRoute,
          apiError(status, {
            code: "permission_denied",
            message: "Save unavailable",
          }),
        ),
    );
    const refused = page.waitForResponse(
      (response) =>
        response.status() === status &&
        response.request().method() === "POST" &&
        checkpointRoute.test(new URL(response.url()).pathname),
      ready,
    );
    await draft.press("Enter");
    await refused;
    if (status === 401) {
      await expect(
        page
          .getByText(messages.session.expiredDescription, { exact: true })
          .first(),
      ).toBeVisible(ready);
    } else {
      await matters(page).click(ready);
      await page
        .getByRole("button", { name: messages.common.goBackToEditing })
        .click(ready);
    }
    await expect(
      page.locator("[data-text-layer] span", { hasText: changed }).first(),
    ).toBeVisible(ready);
    expect((await history()).versions).toHaveLength(1);
    await page.unroute(checkpointRoute);
    await page
      .getByRole("button", {
        name: messages.workspaces.pdf.pageEditor.saveVersion,
        exact: true,
      })
      .click(ready);
    await expectSaved();
  });
}

test("recover a divergent PDF after reopening and continue on the current version", async ({
  page,
  request,
}) => {
  const matter = workspace ?? panic("Missing PDF matter");
  const { entityId, draft, history } = await typeDraft(page, request);
  await draft.press("Escape");
  const base = (await history()).versions.at(0) ?? panic("Missing PDF version");
  await apiPost(
    request,
    `/entities/${matter.id}/entity/${entityId}/versions/${base.id}/restore`,
    {},
  );
  const restored = await history();
  const current =
    restored.versions.at(0)?.file?.fieldId ?? panic("Missing current field");
  page.once("dialog", async (dialog) => await dialog.accept());
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${current}`,
    { waitUntil: "domcontentloaded" },
  );
  await page
    .locator("[data-text-layer] span", { hasText: original })
    .first()
    .click(ready);
  // The PostgreSQL journey exercises both sides of the two-minute lease.
  // Start this browser at the expired checkpoint and save the next edit live.
  const sessionId = toSafeId<"desktopEditSession">(
    "019a0000-0000-7000-8000-000000000205",
  );
  const sessionPath = `**/desktop-edit-sessions/${sessionId}`;
  const retained = new URL("/retained.pdf", page.url()).href;
  await page.route(
    retained,
    async (route) =>
      await respond(
        route,
        staticBody({
          contentType: PDF_MIME_TYPE,
          body: textPdf([[changed]]),
        }),
      ),
  );
  await page.route(
    `${sessionPath}/events`,
    async (route) => await respond(route, emptyReply(204)),
  );
  await page.route(
    "**/desktop-edit-sessions/open",
    async (route) =>
      await respond(
        route,
        apiJson("v1/entities/:workspaceId/desktop-edit-sessions/open", "post", {
          sessionId,
          sessionToken: "retained",
          fileName: "Lease.pdf",
          fileType: "pdf",
          baseVersionNumber: 1,
          newerVersionNumber: 2,
          downloadUrl: retained,
          lastCheckpointAt: "2026-01-01T10:00:00Z",
          heldSuggestions: [],
          resumedFromCheckpoint: true,
          tookOverExistingSession: true,
        }),
      ),
    { times: 1 },
  );
  await page.route(`${sessionPath}/finalize`, async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      onConflict: "discard",
    });
    await respond(
      route,
      apiJson("v1/desktop-edit-sessions/:sessionId/finalize", "post", {
        outcome: "no_changes",
      }),
    );
  });
  await draft.fill("Rent 300");
  await draft.press("Enter");
  const dialog = page.getByRole("alertdialog", {
    name: messages.folio.versionConflictTitle,
  });
  await expect(dialog).toBeVisible(ready);
  const downloaded = page.waitForEvent("download", ready);
  await dialog.getByRole("button", { name: messages.common.download }).click();
  const bytes = await readFile(await (await downloaded).path());
  expect((await readPdfPages(bytes)).map(({ text }) => text.trim())).toEqual([
    changed,
  ]);
  expect(await history()).toEqual(restored);
  await dialog
    .getByRole("button", { name: messages.folio.discardChanges })
    .click();
  await expect(dialog).toBeHidden(ready);
  await page
    .getByRole("button", {
      name: messages.workspaces.pdf.pageEditor.saveVersion,
      exact: true,
    })
    .click(ready);
  await expect
    .poll(async () => (await history()).versions.length, ready)
    .toBe(3);
  const saved =
    (await history()).versions.at(0)?.file?.fieldId ??
    panic("Missing PDF version");
  const latest = await apiDownloadFileField(request, matter.id, saved);
  expect((await readPdfPages(latest)).map(({ text }) => text.trim())).toEqual([
    "Rent 300",
  ]);
  expect(
    (
      await readPdfPages(
        await apiDownloadFileField(request, matter.id, current),
      )
    ).map(({ text }) => text.trim()),
  ).toEqual([original]);
});

const QUESTION = "What rent does the lease specify?";
const ANSWER = "The rent shown in the lease is 200.";
const chatSend = v.object({
  forwardedProps: v.object({
    activeFile: v.object({
      entityId: v.string(),
      fileFieldId: v.string(),
    }),
    threadId: v.string(),
    runId: v.string(),
  }),
});

const mockFileChat = async (page: Page) => {
  const sent: v.InferOutput<typeof chatSend>["forwardedProps"]["activeFile"][] =
    [];
  await page.route(/\/v1\/chat\/?(?:\?|$)/u, async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    const body: unknown = route.request().postDataJSON();
    const {
      forwardedProps: { activeFile, threadId, runId },
    } = v.parse(chatSend, body);
    sent.push(activeFile);
    await respond(
      route,
      eventStream([
        { type: EventType.RUN_STARTED, threadId, runId },
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "019a0000-0000-7000-8000-000000000202",
          role: "assistant",
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "019a0000-0000-7000-8000-000000000202",
          delta: ANSWER,
        },
        {
          type: EventType.TEXT_MESSAGE_END,
          messageId: "019a0000-0000-7000-8000-000000000202",
        },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ]),
    );
  });
  const composer = page.locator('[data-slot="docked-chat-composer"]');
  return {
    sent,
    prompt: composer.getByRole("textbox"),
    send: composer.getByRole("button", { name: "Send message" }),
  };
};

test("sending a PDF chat question publishes the typed line before sending", async ({
  page,
  request,
}) => {
  const { entityId, fieldId, draft, history, expectSaved } = await typeDraft(
    page,
    request,
  );
  const { sent, prompt, send } = await mockFileChat(page);
  await prompt.fill(QUESTION, ready);
  expect((await history()).versions).toHaveLength(1);
  const release = Promise.withResolvers<undefined>();
  const finalizing = /\/desktop-edit-sessions\/[^/]+\/finalize$/u;
  await page.route(finalizing, async (route) => {
    await release.promise;
    await route.fallback();
  });
  const started = page.waitForRequest(finalizing, ready);
  try {
    await send.click(ready);
    await started;
    const line = page
      .locator("[data-text-layer] span", { hasText: changed })
      .first();
    await expect(line).toBeVisible(ready);
    const bounds = (await line.boundingBox()) ?? panic("Missing edited line");
    await page.mouse.click(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await expect(
      page.locator("section[inert]").filter({ has: line }),
    ).toHaveCount(1);
    await expect(draft).toHaveCount(0);
    expect(sent).toEqual([]);
  } finally {
    release.resolve(undefined);
  }
  await expect.poll(() => sent.length, ready).toBe(1);
  await expectSaved();
  const saved = await history();
  const publishedField = saved.versions.at(0)?.file?.fieldId;
  expect(publishedField).not.toBe(fieldId);
  expect(sent).toEqual([{ entityId, fileFieldId: publishedField }]);
});

test("chat uses the original PDF when undo leaves nothing to publish", async ({
  page,
  request,
}) => {
  const { draft, entityId, fieldId, history } = await typeDraft(page, request);
  const checkpoint = page.waitForResponse(
    (response) =>
      response.ok() && checkpointRoute.test(new URL(response.url()).pathname),
    ready,
  );
  await draft.press("Enter");
  await checkpoint;
  await page.keyboard.press("Control+z");
  await expect(
    page.locator("[data-text-layer] span", { hasText: original }).first(),
  ).toBeVisible(ready);
  const { sent, prompt, send } = await mockFileChat(page);
  await prompt.fill(QUESTION, ready);
  const finished = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith("/finalize") &&
      response.request().method() === "POST",
    ready,
  );
  await send.click(ready);
  expect(await (await finished).json()).toMatchObject({
    outcome: "no_changes",
  });
  await expect.poll(() => sent.length, ready).toBe(1);
  expect(sent).toEqual([{ entityId, fileFieldId: fieldId }]);
  expect((await history()).versions).toHaveLength(1);
});

test("a refused PDF checkpoint keeps the chat question in the composer", async ({
  page,
  request,
  browserErrors,
}) => {
  const { history, expectSaved } = await typeDraft(page, request);
  const { sent, prompt, send } = await mockFileChat(page);
  browserErrors.expectCaptured(
    /the server responded with a status of 403|Error: You do not have permission to do this/u,
  );
  await page.route(
    checkpointRoute,
    async (route) =>
      await respond(
        route,
        apiError(403, {
          code: "permission_denied",
          message: "Save unavailable",
        }),
      ),
  );
  await prompt.fill(QUESTION, ready);
  const refused = page.waitForResponse(
    (response) =>
      response.status() === 403 &&
      checkpointRoute.test(new URL(response.url()).pathname),
    ready,
  );
  await send.click(ready);
  await refused;
  await expect(send).toBeEnabled(ready);
  await expect(prompt).toHaveText(QUESTION);
  expect(sent).toEqual([]);
  expect((await history()).versions).toHaveLength(1);

  await page.unroute(checkpointRoute);
  await closeNotice(
    page,
    page.getByText(messages.errors.api.forbidden, { exact: true }),
    ready,
  );
  await send.click(ready);
  await expect.poll(() => sent.length, ready).toBe(1);
  await expectSaved();
});
