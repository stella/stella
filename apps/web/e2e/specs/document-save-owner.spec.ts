import type {
  APIRequestContext,
  Page,
  Request,
  Response,
} from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  apiDownloadFileField,
  apiUploadDocx,
  E2E_API_ORIGIN,
} from "../helpers/api";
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
import {
  type BrowserErrorCollector,
  createBrowserErrorCollector,
  expect,
} from "../helpers/test";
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
  { workspaceId, entityId, fieldId }: Awaited<ReturnType<typeof openDocument>>,
) => {
  const entities = `entities/${workspaceId}`;
  const workspace = `workspaces/${workspaceId}`;
  const document = `${entities}/entity/${entityId}`;
  const reads = new Set([
    `GET ${workspace}/activity?limit=3`,
    `GET docx-suggestions/${workspaceId}/entity/${entityId}?status=pending&limit=200`,
    "GET inbox/count",
    `GET files/${workspaceId}/url/${fieldId}?purpose=native-display`,
    `GET ${entities}/summaries/count`,
    `GET ${document}`,
    `GET ${document}/versions`,
    // readJustifications selects stored rows and readEntitiesWindow queries a page. Both use POST.
    `POST ${workspace}/justifications/query`,
    `POST ${entities}/query-window`,
  ]);
  const unexpected: string[] = [];
  let switches = 0;
  other.on("response", (response) => {
    if (response.status() === 412) {
      unexpected.push(
        `other tab: ${response.request().method()} ${new URL(response.url()).pathname}`,
      );
    }
    if (
      response.request().method() === "POST" &&
      response.url() === `${E2E_API_ORIGIN}/api/auth/organization/set-active` &&
      response.ok()
    ) {
      switches += 1;
    }
  });
  const pending = new Set<Request>();
  const refused: Response[] = [];
  const posted: string[] = [];
  const writes: [string, number][] = [];
  page.on("request", (request) => {
    const prefix = `${E2E_API_ORIGIN}/v1/`;
    const url = request.url();
    if (
      request.method() === "POST" &&
      new URL(url).pathname.endsWith("/checkpoint")
    ) {
      posted.push(url);
    }
    if (
      switches === 1 &&
      url.startsWith(prefix) &&
      reads.has(`${request.method()} ${url.slice(prefix.length)}`)
    ) {
      pending.add(request);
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
    if (response.status() === 412) {
      if (switches === 1 && pending.has(request)) {
        refused.push(response);
      } else {
        unexpected.push(`${request.method()} ${pathname}`);
      }
    }
  });
  return {
    posted,
    checkReads: async (errors: BrowserErrorCollector) => {
      expect(switches).toBe(2);
      for (const response of refused) {
        expect(await response.json()).toMatchObject({
          code: PAGE_MEMBER_CHANGED_CODE,
        });
        const { origin, pathname } = new URL(response.url());
        const url = (origin + pathname).replaceAll(
          /[.*+?^${}()|[\]\\]/gu,
          "\\$&",
        );
        const pattern = new RegExp(
          String.raw`^console\.error: Failed to load resource: the server responded with a status of 412 \(Precondition Failed\) \(${url}\)$`,
          "u",
        );
        if (errors.entries().some((entry) => pattern.test(entry))) {
          errors.expectCaptured(pattern);
        }
      }
      errors.assertEmpty("unexpected errors during the organization switch");
    },
    checkWrites: (checkpoint: string) => {
      expect(unexpected).toEqual([]);
      expect(writes).toEqual([
        [checkpoint, 200],
        [checkpoint, 200],
        [checkpoint.replace(/checkpoint$/u, "finalize"), 200],
      ]);
    },
  };
};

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
  const watch = watchSwitch(page, other, opened);
  await switchOrganization(other, { email, name: second.name });
  const notice = otherOrganizationNotice(page, {
    shown: first.name,
    open: second.name,
  });
  await expect(notice.title).toBeVisible(ready);
  await line.click();
  await page.keyboard.type(typed);
  await expect(
    page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
  ).toBeVisible(ready);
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
  await watch.checkReads(browserErrors);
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
  otherErrors.assertEmpty("unexpected errors in the switching tab");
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
  watch.checkWrites(new URL(saved.url()).pathname);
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
    await expect(
      page.getByRole("alert").filter({ hasText: messages.common.notSaved }),
    ).toBeVisible(ready);
    await expect(line).toContainText(typed);
    const recovered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/checkpoint") &&
        response.status() === 200,
      ready,
    );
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
