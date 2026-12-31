import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PAGE_ORGANIZATION_HEADER } from "@stll/api-contract/page-member";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../helpers/docx";
import { e2eEnv } from "../helpers/env";
import { test as memberTest } from "../helpers/own-organization-test";
import {
  matterReadsSentAsPost,
  watchOwnSwitches,
  watchPageRefusals,
} from "../helpers/repeated-session-refusal";
import { apiError, respond } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { createBrowserErrorCollector, expect } from "../helpers/test";
import {
  activateOrganization,
  otherOrganizationNotice,
  switchOrganization,
  test,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const typed = "Return the signed annex";
const openDocument = async (page: Page, request: APIRequestContext) => {
  const matter = await createTestWorkspace(request, "Lease review");
  const { entityId, fieldId } = await apiUploadDocx(
    request,
    matter.id,
    matter.filePropertyId,
    {
      name: "Annex.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: await readFile(
        path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
      ),
    },
  );
  const url = `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`;
  await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
    waitUntil: "domcontentloaded",
  });
  await openSavedView(page, "Table", ready);
  await page
    .getByRole("grid")
    .getByRole("button", { exact: true, name: "Annex.docx" })
    .click(ready);
  const line = page.locator(".layout-paragraph").first();
  await expect(line).toBeVisible(ready);
  await line.click();
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  return { line, url, workspaceId: matter.id, entityId, fieldId };
};

const watchSwitch = (
  page: Page,
  other: Page,
  workspaceId: string,
  firstId: string,
  secondId: string,
) => {
  const postReads = matterReadsSentAsPost(workspaceId);
  const switching = watchOwnSwitches(other, [firstId, secondId]);
  const held = watchPageRefusals(page, [firstId], switching.started, () =>
    switching.switched() === 2 ? 1 : 0,
  );
  const posted: string[] = [];
  const writes: [string, number][] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (
      request.method() === "POST" &&
      new URL(url).pathname.endsWith("/checkpoint")
    ) {
      posted.push(url);
    }
  });
  page.on("response", (response) => {
    const request = response.request();
    const { pathname } = new URL(response.url());
    if (
      request.method() === "POST" &&
      /^\/v1\/desktop-edit-sessions\/[^/]+\/(?:checkpoint|finalize)$/u.test(
        pathname,
      )
    ) {
      writes.push([pathname, response.status()]);
    }
  });
  return {
    posted,
    checkReads: async () => {
      expect(switching.started()).toBe(2);
      expect(switching.switched()).toBe(2);
      await held.checkRefusals(postReads);
      await switching.checkRefusals(postReads);
    },
    checkWrites: (checkpoint: string) => {
      expect(held.unexpected).toEqual([]);
      expect(switching.unexpected).toEqual([]);
      expect(writes).toEqual([
        [checkpoint, 200],
        [checkpoint, 200],
        [checkpoint.replace(/checkpoint$/u, "finalize"), 200],
      ]);
    },
  };
};

/** The document's own label; the organization notice says "Not saved" too. */
const documentNotSaved = (page: Page) =>
  page
    .getByRole("alert")
    .and(page.getByText(messages.common.notSaved, { exact: true }));

test("a document resumes saving when the other tab switches back", async ({
  page,
  request,
  browserErrors,
  organizations: { first, second, email, outside },
}) => {
  const opened = await openDocument(page, request);
  const { line, workspaceId, entityId } = opened;
  await page.evaluate(() => {
    document.documentElement.dataset["openEdit"] = "";
  });
  const other = await page.context().newPage();
  const otherErrors = createBrowserErrorCollector();
  const detach = otherErrors.trackPage(other);
  await other.goto("/chat", { waitUntil: "commit" });
  browserErrors.assertEmpty("before switching organizations");
  const watch = watchSwitch(page, other, workspaceId, first.id, second.id);
  await switchOrganization(other, { email, name: second.name });
  const notice = otherOrganizationNotice(page, {
    shown: first.name,
    open: second.name,
  });
  await expect(notice.title).toBeVisible(ready);
  await line.click();
  await page.keyboard.type(typed);
  await expect(documentNotSaved(page)).toBeVisible(ready);
  expect(watch.posted).toHaveLength(0);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname.endsWith("/checkpoint"),
      ready,
    ),
    switchOrganization(other, { email, name: first.name }),
  ]);
  expect(saved.status()).toBe(200);
  expect(saved.request().headers()[PAGE_ORGANIZATION_HEADER]).toBe(first.id);
  await expect(notice.title).toBeHidden(ready);
  await expect(page.locator("html[data-open-edit]")).toHaveCount(1);
  await expect(
    page
      .locator('[data-slot="inspector-dock-pane"]')
      .getByRole("status")
      .filter({ hasText: messages.common.saved }),
  ).toBeVisible(ready);
  await expect(line).toContainText(typed);
  await other.close();
  detach();
  await page
    .locator('[data-slot="inspector-panel-header"]')
    .getByRole("button", { exact: true, name: "Close" })
    .click(ready);
  await expect(line).toBeHidden(ready);
  const api = await outside(first);
  const history = async () =>
    (
      await readDocumentHistory(
        api,
        `/entities/${workspaceId}/entity/${entityId}`,
      )
    ).versions;
  await expect.poll(history, ready).toHaveLength(2);
  const file = (await history()).at(0)?.file ?? panic("Missing saved document");
  const bytes = await apiDownloadFileField(api, workspaceId, file.fieldId);
  expect(plainDocumentText(await readDocumentXml(bytes))).toContain(typed);
  await watch.checkReads();
  browserErrors.assertEmpty("unexpected errors during the organization switch");
  otherErrors.assertEmpty("unexpected errors in the switching tab");
  watch.checkWrites(new URL(saved.url()).pathname);
});

/** What a phone's keyboard covers at the lower edge of the page. */
const KEYBOARD_HEIGHT = 336;
const PHONE = { width: 390, height: 844 };

test("an open document on a phone offers every way on and saves after switching back", async ({
  page,
  request,
  browserErrors,
  organizations: { first, second, email, outside },
}) => {
  const { line, workspaceId, entityId } = await openDocument(page, request);
  const other = await page.context().newPage();
  const otherErrors = createBrowserErrorCollector();
  const detach = otherErrors.trackPage(other);
  await other.goto("/chat", { waitUntil: "commit" });
  const postReads = matterReadsSentAsPost(workspaceId);
  const switching = watchOwnSwitches(other, [first.id, second.id]);
  let returned = 0;
  const held = watchPageRefusals(
    page,
    [first.id],
    switching.started,
    () => returned,
  );
  await switchOrganization(other, { email, name: second.name });
  await expect(
    otherOrganizationNotice(page, { shown: first.name, open: second.name })
      .title,
  ).toBeVisible(ready);
  await line.click();
  await page.keyboard.type(typed);
  await expect(documentNotSaved(page)).toBeVisible(ready);

  await page.setViewportSize(PHONE);
  const sheet = page.getByRole("dialog", { name: messages.inspector.title });
  const notice = sheet
    .getByRole("alert")
    .filter({ hasText: messages.session.otherOrganization.title });
  const switchBack = notice.getByRole("button", {
    name: messages.session.otherOrganization.switchBack,
  });
  const goOn = notice.getByRole("button", {
    name: messages.session.otherOrganization.continueIn.replace(
      "{organization}",
      () => second.name,
    ),
  });
  const boxes = [];
  for (const action of [switchBack, goOn]) {
    await expect(action).toBeInViewport({ ratio: 1, ...ready });
    const box = (await action.boundingBox()) ?? panic("Missing button box");
    expect(box.y + box.height).toBeLessThanOrEqual(
      PHONE.height - KEYBOARD_HEIGHT,
    );
    boxes.push(box);
  }
  const [back, on] = boxes;
  expect(on?.width).toBe(back?.width);
  expect(on?.y).toBeGreaterThan(back?.y ?? Infinity);
  const fillOf = async (button: Locator) =>
    await button.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
  expect(await fillOf(switchBack)).not.toBe(await fillOf(goOn));
  // Nothing in the document asks the server again while it refuses the page.
  for (const name of [messages.common.retry, messages.common.tryAgain]) {
    await expect(sheet.getByRole("button", { name })).toHaveCount(0);
  }

  // The file holds the text up to its last letter, however late that came.
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type("Z");
  const [download] = await Promise.all([
    page.waitForEvent("download", ready),
    sheet
      .getByRole("button", { name: messages.common.downloadCopy, exact: true })
      .click(ready),
  ]);
  const copy = await readFile(await download.path());
  const shown = (await line.textContent()) ?? "";
  expect(shown).toContain(typed);
  expect(shown).toContain("Z");
  expect(plainDocumentText(await readDocumentXml(copy))).toContain(shown);

  await goOn.click(ready);
  const question = page.getByRole("alertdialog", {
    name: messages.common.leaveUnsavedTitle,
  });
  await expect(question).toContainText(
    messages.common.leaveUnsavedDescription,
    ready,
  );
  await expect(question).not.toContainText(
    messages.session.otherOrganization.title,
  );
  await question
    .getByRole("button", { name: messages.common.goBackToEditing })
    .click(ready);
  await expect(question).toBeHidden(ready);
  await expect(line).toContainText(typed);

  page.on("response", (response) => {
    if (
      response.ok() &&
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/auth/organization/set-active"
    ) {
      returned += 1;
    }
  });
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/checkpoint"),
      ready,
    ),
    switchBack.click(ready),
  ]);
  expect(saved.status()).toBe(200);
  expect(saved.request().headers()[PAGE_ORGANIZATION_HEADER]).toBe(first.id);
  await expect(notice).toBeHidden(ready);
  // A phone says what needs attention only, so nothing stands there once saved.
  await expect(documentNotSaved(page)).toBeHidden(ready);
  await expect(line).toContainText(typed);
  await other.close();
  detach();

  await sheet
    .getByRole("button", { exact: true, name: messages.common.close })
    .click(ready);
  await expect(sheet).toBeHidden(ready);
  const api = await outside(first);
  const history = async () =>
    (
      await readDocumentHistory(
        api,
        `/entities/${workspaceId}/entity/${entityId}`,
      )
    ).versions;
  await expect.poll(history, ready).toHaveLength(2);
  const file = (await history()).at(0)?.file ?? panic("Missing saved document");
  const bytes = await apiDownloadFileField(api, workspaceId, file.fieldId);
  expect(plainDocumentText(await readDocumentXml(bytes))).toContain(typed);
  expect(held.unexpected).toEqual([]);
  expect(switching.unexpected).toEqual([]);
  await held.checkRefusals(postReads);
  await switching.checkRefusals(postReads);
  browserErrors.assertEmpty("unexpected errors during the organization switch");
  otherErrors.assertEmpty("unexpected errors in the switching tab");
});

memberTest(
  "a 503 keeps the text visible and retries without another edit, publishing it once",
  async ({ browserErrors, page, request }) => {
    const { line, workspaceId, entityId } = await openDocument(page, request);
    const history = async () =>
      (
        await readDocumentHistory(
          request,
          `/entities/${workspaceId}/entity/${entityId}`,
        )
      ).versions;
    expect(await history()).toHaveLength(1);
    let unavailable = true;
    browserErrors.expectCaptured(/Failed to load resource:.*503.*checkpoint/u);
    await page.route(/\/checkpoint$/u, async (route) => {
      if (unavailable) {
        await respond(
          route,
          apiError(503, { message: "Saving is unavailable" }),
        );
        return;
      }
      await route.fallback();
    });
    await line.click();
    await page.keyboard.type(typed);
    await expect(documentNotSaved(page)).toBeVisible(ready);
    await expect(line).toContainText(typed);
    const recovered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/checkpoint") &&
        response.status() === 200,
      ready,
    );
    const stored: string[] = [];
    page.on("response", (response) => {
      const { pathname } = new URL(response.url());
      if (pathname.endsWith("/checkpoint") && response.status() === 200) {
        stored.push(pathname);
      }
    });
    unavailable = false;
    // Closing takes another snapshot. Check the automatic retry itself
    // before a final save could hide stale bytes.
    const retry = (await recovered).request();
    const body = retry.postDataBuffer() ?? panic("Missing checkpoint bytes");
    const contentType =
      retry.headers()["content-type"] ??
      panic("Missing checkpoint content type");
    const form = await new globalThis.Response(new Uint8Array(body), {
      headers: { "content-type": contentType },
    }).formData();
    const uploaded = form.get("file");
    if (!uploaded || typeof uploaded === "string") {
      panic("Missing checkpoint document");
    }
    const checkpoint = Buffer.from(await uploaded.arrayBuffer());
    expect(
      plainDocumentText(await readDocumentXml(checkpoint)).split(typed),
    ).toHaveLength(2);
    await expect(
      page
        .locator('[data-slot="inspector-dock-pane"]')
        .getByRole("status")
        .filter({ hasText: messages.common.saved }),
    ).toBeVisible(ready);
    await expect(line).toContainText(typed);
    // The retry stored the document; nobody typed, so nothing follows it.
    expect(stored).toHaveLength(1);
    await page
      .locator('[data-slot="inspector-panel-header"]')
      .getByRole("button", { exact: true, name: "Close" })
      .click(ready);
    await expect(line).toBeHidden(ready);
    await expect.poll(history, ready).toHaveLength(2);
    const published = await history();
    expect(published).toHaveLength(2);
    const file = published.at(0)?.file ?? panic("Missing saved document");
    const bytes = await apiDownloadFileField(
      request,
      workspaceId,
      file.fieldId,
    );
    expect(
      plainDocumentText(await readDocumentXml(bytes)).split(typed),
    ).toHaveLength(2);
  },
);

memberTest(
  "the author can download a confirmed private copy after signing in again",
  async ({ browser, browserErrors, ownOrganization, page, request }) => {
    const { line, url } = await openDocument(page, request);
    browserErrors.expectCaptured(/Failed to load resource:.*413.*checkpoint/u);
    await page.route(
      /\/checkpoint$/u,
      async (route) =>
        await respond(
          route,
          apiError(413, { message: "Checkpoint too large" }),
        ),
    );
    await line.click();
    await page.keyboard.type(typed);
    await expect(
      page.getByRole("button", { name: messages.folio.unsavedCopyStatus }),
    ).toBeVisible(ready);
    await page.close();
    const returning = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: { cookies: [], origins: [] },
      extraHTTPHeaders: { origin: new URL(e2eEnv.webOrigin).origin },
    });
    try {
      await signInWithEmailOtp(returning.request, ownOrganization.email);
      await activateOrganization(
        returning.request,
        ownOrganization.organizationId,
      );
      await returning.setExtraHTTPHeaders({});
      const fresh = await returning.newPage();
      await fresh.goto(url, { waitUntil: "commit" });
      await expect(fresh.getByText(messages.folio.unsavedCopySafe)).toBeVisible(
        ready,
      );
      const [download] = await Promise.all([
        fresh.waitForEvent("download", ready),
        fresh
          .getByRole("status")
          .filter({ hasText: messages.folio.unsavedCopySafe })
          .getByRole("button", { name: messages.common.download, exact: true })
          .click(ready),
      ]);
      const bytes = await readFile(await download.path());
      expect(plainDocumentText(await readDocumentXml(bytes))).toContain(typed);
    } finally {
      await returning.close();
    }
  },
);
// Trial of the repeat workflow; removed before merge.
