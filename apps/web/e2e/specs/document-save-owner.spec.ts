import type { APIRequestContext, Page } from "@playwright/test";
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
import { apiError, respond } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { signInWithEmailOtp } from "../helpers/sign-in";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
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
  return { line, url, workspaceId: matter.id, entityId };
};

test("a document resumes saving when the other tab switches back", async ({
  page,
  request,
  organizations: { first, second, email, outside },
}) => {
  const { line, workspaceId, entityId } = await openDocument(page, request);
  await page.evaluate(() => {
    document.documentElement.dataset["openEdit"] = "";
  });
  const other = await page.context().newPage();
  await other.goto("/chat", { waitUntil: "commit" });
  await switchOrganization(other, { email, name: second.name });
  const notice = otherOrganizationNotice(page, {
    shown: first.name,
    open: second.name,
  });
  await expect(notice.title).toBeVisible(ready);
  const posted: string[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "POST" &&
      new URL(r.url()).pathname.endsWith("/checkpoint")
    ) {
      posted.push(r.url());
    }
  });
  await line.click();
  await page.keyboard.type(typed);
  await expect(
    page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
  ).toBeVisible(ready);
  expect(posted).toHaveLength(0);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname.endsWith("/checkpoint"),
      ready,
    ),
    switchOrganization(other, { email, name: first.name }),
  ]);
  expect(saved.ok()).toBe(true);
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
});

memberTest(
  "the author can download a confirmed private copy after signing in again",
  async ({ browser, browserErrors, ownOrganization, page, request }) => {
    const { line, url } = await openDocument(page, request);
    browserErrors.expectCaptured(/Failed to load resource:.*503.*checkpoint/u);
    await page.route(
      /\/checkpoint$/u,
      async (route) =>
        await respond(
          route,
          apiError(503, { message: "Saving is unavailable" }),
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
