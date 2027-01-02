import type { APIRequestContext, Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiPost, apiUploadDocx } from "../helpers/api";
import {
  closeEditedDocument,
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../helpers/docx";
import { apiError, respond } from "../helpers/route-mock";
import type { ApiOk } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const FILE_NAME = "Annex.docx";
const FINALIZE_PATH = /\/desktop-edit-sessions\/[^/]+\/finalize\/?$/u;

const simpleDocument = async () =>
  await readFile(path.resolve(import.meta.dirname, "../fixtures/simple.docx"));

const showFile = async (
  page: Page,
  request: APIRequestContext,
  buffer: Buffer,
) => {
  const matter = await createTestWorkspace(request, "Lease review");
  const { entityId, fieldId } = await apiUploadDocx(
    request,
    matter.id,
    matter.filePropertyId,
    { name: FILE_NAME, mimeType: DOCX_MIME_TYPE, buffer },
  );
  await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
    waitUntil: "domcontentloaded",
  });
  await openSavedView(page, "Table", ready);
  await page
    .getByRole("grid")
    .getByRole("button", { exact: true, name: FILE_NAME })
    .click(ready);
  return {
    entityId,
    entityPath: `/entities/${matter.id}/entity/${entityId}`,
    fieldId,
    propertyId: matter.filePropertyId,
    workspaceId: matter.id,
  };
};

const showDocument = async (
  page: Page,
  request: APIRequestContext,
  buffer: Buffer,
) => {
  const shown = await showFile(page, request, buffer);
  await expect(page.locator(".layout-paragraph").first()).toBeVisible(ready);
  return shown;
};

const openDocument = async (
  page: Page,
  request: APIRequestContext,
  buffer?: Buffer,
) => {
  const shown = await showDocument(
    page,
    request,
    buffer ?? (await simpleDocument()),
  );
  await page.locator(".layout-paragraph").first().click();
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  return shown;
};

const panelButton = (page: Page, name: string) =>
  page
    .locator('[data-slot="inspector-panel-header"]')
    .getByRole("button", { exact: true, name });

const downloadedText = async (page: Page) =>
  await textOfDownload(
    page,
    async () => await panelButton(page, messages.common.download).click(ready),
  );

const textOfDownload = async (page: Page, press: () => Promise<void>) =>
  plainDocumentText(await readDocumentXml(await bytesOfDownload(page, press)));

const bytesOfDownload = async (page: Page, press: () => Promise<void>) => {
  const [download] = await Promise.all([
    page.waitForEvent("download", ready),
    press(),
  ]);
  expect(download.suggestedFilename()).toBe(FILE_NAME);
  return await readFile(await download.path());
};

test("a document downloads as it stands on the screen while it is edited", async ({
  page,
  request,
}) => {
  const { entityPath } = await openDocument(page, request);
  const before = await readDocumentHistory(request, entityPath);

  await page.keyboard.type("Return the signed annex. ");
  await expect(
    page.getByText(messages.common.saved, { exact: true }),
  ).toBeVisible(ready);
  expect(await downloadedText(page)).toContain("Return the signed annex.");

  // Without waiting for the next save.
  await page.locator(".layout-paragraph").first().click();
  await page.keyboard.type("Keep one copy. ");
  expect(await downloadedText(page)).toContain("Keep one copy.");

  // The edit goes on, and nothing of it became a version.
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible();
  const during = await readDocumentHistory(request, entityPath);
  expect(during.versions.map(({ id }) => id)).toEqual(
    before.versions.map(({ id }) => id),
  );

  await closeEditedDocument(page);
});

/** Holds the first matching request until it is let go. */
const holdRequest = async (
  page: Page,
  matches: (method: string, pathname: string) => boolean,
) => {
  const asked = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  await page.route(
    () => true,
    async (route) => {
      const sent = route.request();
      if (matches(sent.method(), new URL(sent.url()).pathname)) {
        asked.resolve(undefined);
        await gate.promise;
      }
      await route.fallback();
    },
  );
  return { asked: asked.promise, letGo: () => gate.resolve(undefined) };
};

test("a download never falls back to the old text while the edit closes", async ({
  page,
  request,
}) => {
  const { entityPath } = await openDocument(page, request);
  await page.keyboard.type("Return the signed annex. ");

  const finish = await holdRequest(
    page,
    (method, pathname) => method === "POST" && FINALIZE_PATH.test(pathname),
  );
  await panelButton(page, messages.common.close).click(ready);
  // The new version is asked for and not there yet.
  await finish.asked;
  expect(await downloadedText(page)).toContain("Return the signed annex.");

  // The new version is there, and the page has not read it yet. Reads sent
  // before the answer to the finish do not count.
  let finished = false;
  page.on("response", (response) => {
    if (FINALIZE_PATH.test(new URL(response.url()).pathname)) {
      finished = response.request().method() === "POST" && response.ok();
    }
  });
  const reread = await holdRequest(
    page,
    (method, pathname) =>
      finished && method === "GET" && /\/v1\/entities\//u.test(pathname),
  );
  const links: string[] = [];
  page.on("request", (sent) => {
    const { pathname, searchParams } = new URL(sent.url());
    if (searchParams.get("purpose") === "download") {
      links.push(pathname);
    }
  });
  finish.letGo();
  await reread.asked;
  expect(await downloadedText(page)).toContain("Return the signed annex.");
  const { versions } = await readDocumentHistory(request, entityPath);
  expect(versions).toHaveLength(2);
  expect(links).toHaveLength(1);
  expect(links.at(0)).toContain(versions.at(0)?.file?.fieldId ?? "no file");
  reread.letGo();
});

test("a save without an answer does not hold the download back", async ({
  page,
  request,
}) => {
  await openDocument(page, request);
  const save = await holdRequest(
    page,
    (method, pathname) =>
      method === "POST" &&
      /\/desktop-edit-sessions\/[^/]+\/checkpoint\/?$/u.test(pathname),
  );
  await page.keyboard.type("Return the signed annex. ");
  await save.asked;
  expect(await downloadedText(page)).toContain("Return the signed annex.");
  save.letGo();
  await closeEditedDocument(page);
});

test("words downloaded at once still reach the server by themselves", async ({
  page,
  request,
}) => {
  const shown = await openDocument(page, request);
  const saved = page.waitForResponse(
    (response) =>
      /\/desktop-edit-sessions\/[^/]+\/checkpoint\/?$/u.test(
        new URL(response.url()).pathname,
      ) && response.ok(),
    ready,
  );
  await page.keyboard.type("Return the signed annex. ");
  expect(await downloadedText(page)).toContain("Return the signed annex.");
  await saved;

  // What the server holds of the edit, as the next editor would receive it.
  const held = await apiPost<
    ApiOk<"v1/entities/:workspaceId/desktop-edit-sessions/open", "post">
  >(request, `/entities/${shown.workspaceId}/desktop-edit-sessions/open`, {
    entityId: shown.entityId,
    propertyId: shown.propertyId,
    shownFieldId: shown.fieldId,
    onExpiry: "finalize",
    force: true,
  });
  expect(held.resumedFromCheckpoint).toBe(true);
  const file = await request.get(held.downloadUrl, ready);
  expect(plainDocumentText(await readDocumentXml(await file.body()))).toContain(
    "Return the signed annex.",
  );
});

test("a document protected by a password downloads as it is stored", async ({
  browserErrors,
  page,
  request,
}) => {
  browserErrors.expectCaptured(/action-failure\] docx-editor/u);
  if (EXPECTS_DEV_RUNTIME) {
    browserErrors.expectCaptured(/Error: Action failed/u);
  }
  const stored = await readFile(
    path.resolve(
      import.meta.dirname,
      "../../../api/src/lib/files/__fixtures__/password-protected-docx.cfb",
    ),
  );
  await showFile(page, request, stored);
  await expect(
    page.getByText(messages.fileDetail.displayProtected, { exact: true }),
  ).toBeVisible(ready);
  await panelButton(page, messages.common.download).click(ready);
  // No copy of a protected file is inspected, so the person is asked first.
  await expect(
    page.getByText(messages.workspaces.files.docxInspectionUnavailable, {
      exact: true,
    }),
  ).toBeVisible(ready);
  const bytes = await bytesOfDownload(
    page,
    async () => await page.locator('[data-slot="toast-action"]').click(ready),
  );
  expect(bytes.equals(stored)).toBe(true);
});

test("the version list downloads the stored version during an edit", async ({
  page,
  request,
}) => {
  await openDocument(page, request);
  await page.keyboard.type("Return the signed annex. ");
  await expect(
    page.getByText(messages.common.saved, { exact: true }),
  ).toBeVisible(ready);
  await page.getByRole("tab", { name: "Version history" }).click(ready);
  await page
    .getByRole("button", { name: /^v1\s+Current/u })
    .click({ ...ready, button: "right" });
  const text = await textOfDownload(
    page,
    async () =>
      await page
        .getByRole("menuitem", {
          exact: true,
          name: messages.common.download,
        })
        .click(ready),
  );
  expect(text).toContain("Stella E2E test document.");
  expect(text).not.toContain("Return the signed annex.");
});

test("a refused download hands over no text from the screen", async ({
  browserErrors,
  page,
  request,
}) => {
  await openDocument(page, request);
  await page.keyboard.type("Return the signed annex. ");
  browserErrors.expectCaptured(
    /the server responded with a status of 403|You do not have permission to do this/u,
  );
  await page.route(
    ({ searchParams }) => searchParams.get("purpose") === "download",
    async (route) =>
      await respond(
        route,
        apiError(403, {
          code: "permission_denied",
          message: "Download unavailable",
        }),
      ),
  );
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  await panelButton(page, messages.common.download).click(ready);
  await expect(
    page
      .getByText("You do not have permission to do this.", { exact: true })
      .first(),
  ).toBeVisible(ready);
  expect(downloads).toBe(0);
});

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MADE = `w:author="Reviewer" w:date="2026-01-05T10:00:00Z"`;

/** One line with a deleted and an inserted word and a comment on the last. */
const reviewedDocument = async () => {
  const zip = await ZipArchive.read(await simpleDocument());
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>
</Types>`,
  );
  zip.set(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>
</Relationships>`,
  );
  zip.set(
    "word/comments.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:comments xmlns:w="${WORD}"><w:comment w:id="3" ${MADE} w:initials="R"><w:p><w:r><w:t>Is the notice long enough?</w:t></w:r></w:p></w:comment></w:comments>`,
  );
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="${WORD}"><w:body><w:p>
  <w:r><w:t xml:space="preserve">Notice: </w:t></w:r>
  <w:del w:id="7" ${MADE}><w:r><w:delText>30</w:delText></w:r></w:del>
  <w:ins w:id="8" ${MADE}><w:r><w:t>60</w:t></w:r></w:ins>
  <w:commentRangeStart w:id="3"/><w:r><w:t xml:space="preserve"> days</w:t></w:r><w:commentRangeEnd w:id="3"/>
  <w:r><w:commentReference w:id="3"/></w:r>
</w:p></w:body></w:document>`,
  );
  return Buffer.from(await zip.generate({ compression: "store" }));
};

test("a download from No Markup keeps the changes and the comment", async ({
  page,
  request,
}) => {
  await openDocument(page, request, await reviewedDocument());
  await page.keyboard.press("End");
  await page.keyboard.type(" in writing");
  const view = (label: string) =>
    page
      .locator('[data-slot="select-trigger"]:visible')
      .filter({ hasText: label });
  const { allMarkup, noMarkup } = messages.folio.markupView;
  await page.getByRole("button", { name: "More formatting" }).click(ready);
  await view(allMarkup).click(ready);
  await page.getByRole("option", { exact: true, name: noMarkup }).click(ready);
  await expect(view(noMarkup)).toBeVisible(ready);
  await page.keyboard.press("Escape");
  await expect(view(noMarkup)).toBeHidden(ready);

  const bytes = await bytesOfDownload(page, async () => {
    await panelButton(page, messages.common.download).click(ready);
    // The document says that it still carries changes before it is handed over.
    await page
      .getByRole("button", {
        exact: true,
        name: messages.common.downloadAnyway,
      })
      .click(ready);
  });
  const xml = await readDocumentXml(bytes);
  expect(plainDocumentText(xml)).toBe("Notice: 60 days in writing");
  expect(xml).toMatch(/<w:del [^>]*w:author="Reviewer"/u);
  expect(xml).toMatch(/<w:delText[^>]*>30<\/w:delText>/u);
  expect(xml).toMatch(/<w:ins [^>]*w:author="Reviewer"/u);
  expect(xml).toMatch(/<w:commentReference [^>]*w:id="3"/u);
  const comments = (await ZipArchive.read(bytes)).entry("word/comments.xml");
  expect(await comments?.text()).toContain("Is the notice long enough?");
});

test("a download while the edit opens says so and hands over no file", async ({
  browserErrors,
  page,
  request,
}) => {
  const opening = await holdRequest(
    page,
    (method, pathname) =>
      method === "POST" && /\/desktop-edit-sessions\/open\/?$/u.test(pathname),
  );
  await showDocument(page, request, await simpleDocument());
  await page.locator(".layout-paragraph").first().click();
  await opening.asked;
  if (EXPECTS_DEV_RUNTIME) {
    browserErrors.expectCaptured(/The edit is still opening/u);
  }
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  await panelButton(page, messages.common.download).click(ready);
  await expect(
    page
      .getByText(messages.folio.downloadCopyFailedTitle, { exact: true })
      .first(),
  ).toBeVisible(ready);
  expect(downloads).toBe(0);
  opening.letGo();
});

test("an edit closed right after its download keeps its last words", async ({
  page,
  request,
}) => {
  const { entityPath, workspaceId } = await openDocument(page, request);
  // Nothing typed is the stored version, also right after the edit opened.
  expect(await downloadedText(page)).not.toContain("Return the signed annex.");
  await page.locator(".layout-paragraph").first().click();
  await page.keyboard.type("Return the signed annex. ");
  expect(await downloadedText(page)).toContain("Return the signed annex.");
  await closeEditedDocument(page);

  const { versions } = await readDocumentHistory(request, entityPath);
  expect(versions).toHaveLength(2);
  const stored = await apiDownloadFileField(
    request,
    workspaceId,
    versions.at(0)?.file?.fieldId ?? "no file",
  );
  expect(plainDocumentText(await readDocumentXml(stored))).toContain(
    "Return the signed annex.",
  );
});
