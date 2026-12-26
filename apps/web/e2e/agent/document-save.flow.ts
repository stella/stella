import { type APIRequestContext, expect } from "@playwright/test";
import { panic, Result } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiStatus, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { drawnSavedViewTabs, openSavedView } from "../helpers/saved-views";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";
import type { DriveScriptContext } from "./drive-context";

const editToken = "E2ESAVETOKEN";
const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

type DocumentSaveOptions = Pick<DriveScriptContext, "page"> &
  Partial<Pick<DriveScriptContext, "snap" | "measureAction">> & {
    request: APIRequestContext;
    workspace: TestWorkspace;
  } & (
    | { surface: "resume"; interrupted: DriveScriptContext["page"] }
    | {
        interrupted?: never;
        surface:
          | "inspector"
          | "document"
          | "handoff"
          | "switchFile"
          | "checkpoints"
          | "lostAutosave"
          | "lostFinish"
          | "pageExit"
          | "unchanged";
      }
  );

export const verifyDocumentSave = async ({
  page: recoveryPage,
  interrupted,
  request,
  workspace,
  surface,
  snap,
  measureAction,
}: DocumentSaveOptions) => {
  let page = interrupted ?? recoveryPage;
  const buffer = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const originalText = plainDocumentText(await readDocumentXml(buffer));
  const firstLine = "Stella E2E test document.";
  expect(originalText).toContain(firstLine);
  expect(originalText).not.toContain(editToken);
  const fileName = "Retainer agreement.docx";
  const uploaded = await apiUploadDocx(
    request,
    workspace.id,
    workspace.filePropertyId,
    {
      name: fileName,
      mimeType: DOCX_MIME_TYPE,
      buffer,
    },
  );
  const secondFile = "Engagement terms.docx";
  const sibling =
    surface === "switchFile"
      ? await apiUploadDocx(request, workspace.id, workspace.filePropertyId, {
          name: secondFile,
          mimeType: DOCX_MIME_TYPE,
          buffer,
        })
      : undefined;
  const currentField = async (entityId = uploaded.entityId) =>
    findFileFieldForProperty(
      await readEntity(request, workspace.id, entityId),
      workspace.filePropertyId,
    );
  const expectUnchanged = async ({ entityId, fieldId }: typeof uploaded) => {
    const current =
      (await currentField(entityId)) ?? panic("Unedited file missing");
    expect(current.id).toBe(fieldId);
    const untouched = await apiDownloadFileField(
      request,
      workspace.id,
      current.id,
    );
    expect(untouched.equals(buffer)).toBe(true);
  };
  const entityPath = `/entities/${workspace.id}/entity/${uploaded.entityId}`;
  const previousVersions = await readDocumentVersionIds(request, entityPath);
  const original =
    (await currentField()) ?? panic("Uploaded DOCX field missing");
  if (request !== page.request) {
    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);
  }
  await expect
    .poll(
      async () => await apiStatus(page.request, `/workspaces/${workspace.id}`),
      {
        message: "browser context can read the created workspace",
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
      },
    )
    .toBe(200);
  const moveToMain = async () => {
    await page
      .getByRole("button", { exact: true, name: "Move to main view" })
      .click(ready);
    await expect(page).toHaveURL(
      ({ pathname }) => pathname.endsWith("/document"),
      ready,
    );
    await expect(
      page.locator('[data-slot="inspector-dock-pane"] .layout-run-text'),
    ).toHaveCount(0, ready);
  };
  const closePanel = async () => {
    await page
      .locator('[data-slot="inspector-panel-header"]')
      .getByRole("button", { exact: true, name: "Close" })
      .click(ready);
  };
  const waitForFinish = async () =>
    await page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/desktop-edit-sessions/") &&
        response.url().endsWith("/finalize"),
      ready,
    );
  /** Closes the panel; the page has the answer to its save before it goes on. */
  const closePanelAndSave = async () => {
    const [finished] = await Promise.all([waitForFinish(), closePanel()]);
    expect(finished.ok()).toBe(true);
  };
  const openInInspector = async () => {
    await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Table", ready);
    await page
      .getByRole("button", { exact: true, name: fileName })
      .filter({ hasText: fileName })
      .click(ready);
    await expect(
      page
        .locator('[data-slot="inspector-dock-pane"] .layout-run-text')
        .first(),
    ).toBeVisible(ready);
  };
  const editor = () =>
    page.locator('[aria-label="Document content"][contenteditable="true"]');
  await openInInspector();
  if (surface === "document") {
    await moveToMain();
  }
  const paragraph = page.locator(".layout-run-text", {
    hasText: firstLine,
  });
  await expect(paragraph).toBeVisible(ready);
  await paragraph.click();
  await expect(editor()).toBeVisible(ready);
  if (surface === "unchanged") {
    await closePanelAndSave();
    expect(await readDocumentVersionIds(request, entityPath)).toEqual(
      previousVersions,
    );
    await expectUnchanged(uploaded);
    return;
  }
  const waitForCheckpoint = async () =>
    await page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/desktop-edit-sessions/") &&
        response.url().endsWith("/checkpoint"),
      ready,
    );
  // Commit through the real endpoint, then drop only the reply.
  const loseReplies = async (
    action: "checkpoint" | "finalize",
    times: number,
  ) => {
    const lost: { token: string; committed: unknown }[] = [];
    let dropped = 0;
    await page.route(
      ({ pathname }) =>
        pathname.includes("/desktop-edit-sessions/") &&
        pathname.endsWith(`/${action}`),
      async (route) => {
        const response = await route.fetch(ready);
        expect(response.ok()).toBe(true);
        lost.push({
          token:
            route
              .request()
              .postDataBuffer()
              ?.toString("latin1")
              .match(/[a-f0-9]{64}/u)
              ?.at(0) ?? panic("The request carried no edit token"),
          committed: await response.json(),
        });
        await route.abort("connectionreset");
        dropped += 1;
      },
      { times },
    );
    // Collaborative editing saves through its room and sends neither request.
    const allDropped = async () =>
      await expect
        .poll(() => dropped, {
          ...ready,
          message: `edit session "${action}" replies dropped; none means the page saved another way, such as through a collaboration room`,
        })
        .toBe(times);
    return { lost, allDropped };
  };
  // The editor asks once more at once, so both of those replies are lost and
  // the next edit meets a token the server has already replaced.
  const lostAutosaves =
    surface === "lostAutosave" ? await loseReplies("checkpoint", 2) : undefined;
  const lostFinish =
    surface === "lostFinish" ? await loseReplies("finalize", 1) : undefined;
  const checkpoint =
    surface === "resume" || surface === "checkpoints" || surface === "pageExit"
      ? waitForCheckpoint()
      : undefined;
  await snap?.("before-edit");
  await paragraph.click();
  // Put the caret before the full stop independently of font metrics.
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type(editToken);
  const edited = () => page.locator(".layout-run-text", { hasText: editToken });
  await expect(edited()).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_20_SECONDS_MS,
  });
  await snap?.("edited");
  if (surface === "handoff") {
    await moveToMain();
    await expect(edited()).toBeVisible(ready);
    await expect(editor()).toBeVisible(ready);
    await edited().click();
    await page.keyboard.press("End");
    await page.keyboard.type("CONTINUED");
    await expect(
      page.locator(".layout-run-text", { hasText: "CONTINUED" }),
    ).toBeVisible(ready);
  }
  if (checkpoint) {
    const acknowledged = await checkpoint;
    expect(acknowledged.ok()).toBe(true);
    expect(await readDocumentVersionIds(request, entityPath)).toEqual(
      previousVersions,
    );
    if (surface === "checkpoints") {
      const secondCheckpoint = waitForCheckpoint();
      await page.keyboard.type("SECONDPASS");
      expect((await secondCheckpoint).ok()).toBe(true);
      expect(await readDocumentVersionIds(request, entityPath)).toEqual(
        previousVersions,
      );
      await page.keyboard.type("LASTKEYS");
      await expect(
        page.locator(".layout-run-text", { hasText: "LASTKEYS" }),
      ).toBeVisible(ready);
    } else if (surface === "resume") {
      // A navigation can finish a keepalive outside Playwright routing.
      // Terminate only the editing renderer and require its crash event.
      const client = await page.context().newCDPSession(page);
      const crashed = page.waitForEvent("crash", ready);
      const command = Result.tryPromise(
        async () => await client.send("Page.crash"),
      );
      await crashed;
      await page.close();
      // Closing the crashed target may reject the outstanding CDP command.
      await command;
      page = recoveryPage;
      expect(await readDocumentVersionIds(request, entityPath)).toEqual(
        previousVersions,
      );
      const reopening = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/desktop-edit-sessions/open"),
        ready,
      );
      await openInInspector();
      await page
        .locator('[data-slot="inspector-dock-pane"] .layout-run-text')
        .first()
        .click(ready);
      const reopened = await reopening;
      expect(reopened.ok()).toBe(true);
      expect(await reopened.json()).toMatchObject({
        resumedFromCheckpoint: true,
        sessionId: new URL(acknowledged.url()).pathname.split("/").at(-2),
      });
      expect(await readDocumentVersionIds(request, entityPath)).toEqual(
        previousVersions,
      );
      await expect(editor()).toBeVisible(ready);
      await expect(edited()).toBeVisible(ready);
    }
  }
  if (lostAutosaves) {
    await lostAutosaves.allDropped();
    const [first, repeated] = lostAutosaves.lost;
    expect(repeated).toMatchObject({
      token: first?.token,
      committed: {
        rotatedSessionToken: expect.any(String),
        noop: true,
      },
    });
    const recovered = waitForCheckpoint();
    await page.keyboard.type("SECONDPASS");
    expect((await recovered).ok()).toBe(true);
    expect(await readDocumentVersionIds(request, entityPath)).toEqual(
      previousVersions,
    );
    await page.keyboard.type("LASTKEYS");
    await expect(
      page.locator(".layout-run-text", { hasText: "LASTKEYS" }),
    ).toBeVisible(ready);
  }
  const leaveDocument = async () => {
    const [finalized] = await Promise.all([
      waitForFinish(),
      page.locator(`a[href="/workspaces/${workspace.id}"]`).click(),
    ]);
    expect(finalized.ok()).toBe(true);
    await expect(page).toHaveURL(({ pathname }) => {
      const prefix = `/workspaces/${workspace.id}/`;
      return (
        pathname.startsWith(prefix) &&
        /^[^/]+\/?$/u.test(pathname.slice(prefix.length))
      );
    }, ready);
    await expect(drawnSavedViewTabs(page).first()).toBeVisible(ready);
  };
  const save = async () => {
    if (surface === "pageExit") {
      await page.goto("about:blank");
    } else if (surface === "document" || surface === "handoff") {
      await leaveDocument();
    } else {
      if (surface === "switchFile") {
        await page
          .getByRole("button", { exact: true, name: secondFile })
          .filter({ hasText: secondFile })
          .click(ready);
        await expect(paragraph).toBeVisible(ready);
      } else if (lostFinish) {
        // Its reply never reaches the page.
        await closePanel();
      } else {
        await closePanelAndSave();
      }
      await expect(edited()).toBeHidden(ready);
    }
    await expect
      .poll(
        async () => {
          const field = await currentField();
          return field !== undefined && field.id !== original.id;
        },
        {
          message: "saved DOCX version appears on the entity",
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        },
      )
      .toBe(true);
  };
  if (measureAction) {
    await measureAction("document: save a browser edit", save);
  } else {
    await save();
  }
  const saved = (await currentField()) ?? panic("Saved DOCX version missing");
  expect(saved.id).not.toBe(original.id);
  const versions = await readDocumentVersionIds(request, entityPath);
  expect(versions.slice(1)).toEqual(previousVersions);
  expect(versions).toHaveLength(previousVersions.length + 1);
  const bytes = await apiDownloadFileField(request, workspace.id, saved.id);
  const text = plainDocumentText(await readDocumentXml(bytes));
  if (lostFinish) {
    await lostFinish.allDropped();
    expect(lostFinish.lost).toEqual([
      expect.objectContaining({
        committed: expect.objectContaining({
          outcome: "finalized",
          fieldId: saved.id,
        }),
      }),
    ]);
    await expect(page.getByText("Could not upload save")).toHaveCount(0);
  }
  const typedTwice = surface === "checkpoints" || surface === "lostAutosave";
  const typed = typedTwice ? `${editToken}SECONDPASSLASTKEYS` : editToken;
  const continued = surface === "handoff" ? "CONTINUED" : "";
  expect(text).toBe(
    originalText.replace(
      firstLine,
      () => `${firstLine.slice(0, -1)}${typed}.${continued}`,
    ),
  );
  await openInInspector();
  await expect(edited()).toBeVisible(ready);
  if (
    surface === "pageExit" ||
    surface === "resume" ||
    surface === "lostFinish"
  ) {
    expect(await readDocumentVersionIds(request, entityPath)).toEqual(versions);
  }
  if (typedTwice) {
    for (const token of ["SECONDPASS", "LASTKEYS"]) {
      await expect(
        page.locator(".layout-run-text", { hasText: token }),
      ).toBeVisible(ready);
    }
    expect(await readDocumentVersionIds(request, entityPath)).toEqual(versions);
  }
  if (sibling) {
    await expectUnchanged(sibling);
  }
  await snap?.("reopened-saved-version");
};

export default async function runDocumentSave(context: DriveScriptContext) {
  const { page } = context;
  const workspace = await createTestWorkspace(page.request, "document-save");
  try {
    await verifyDocumentSave({
      ...context,
      request: page.request,
      workspace,
      surface: "document",
    });
    await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  } finally {
    await deleteTestWorkspace(page.request, workspace.id);
  }
}
