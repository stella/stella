import type { Locator, Page, Route } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { relay } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { openSavedView } from "../helpers/saved-views";
import { expect, test as base } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const LEASE = "Heron lease.docx";
const ANNEX = "Heron annex.docx";
const TYPED = "LASTWORDING";

type OpenedMatter = TestWorkspace & { leaseFieldId: string; leaseId: string };

const test = base.extend<{ matter: OpenedMatter }>({
  matter: async ({ page, request }, runFixture, testInfo) => {
    const matter = await createTestWorkspace(request, "late-finish");
    try {
      const buffer = await readFile(
        path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
      );
      const upload = async (name: string) =>
        await apiUploadDocx(request, matter.id, matter.filePropertyId, {
          name,
          mimeType: DOCX_MIME_TYPE,
          buffer,
        });
      const lease = await upload(LEASE);
      await upload(ANNEX);
      await runFixture({
        ...matter,
        leaseFieldId: lease.fieldId,
        leaseId: lease.entityId,
      });
    } finally {
      await deleteTestWorkspace(request, matter.id, {
        leave: { page, testInfo },
      });
    }
  },
});

const isFinish = ({ pathname }: URL) =>
  pathname.includes("/desktop-edit-sessions/") &&
  pathname.endsWith("/finalize");

const panelHeader = (page: Page) =>
  page.locator('[data-slot="inspector-panel-header"]');
const closePanel = async (page: Page) =>
  await panelHeader(page)
    .getByRole("button", { exact: true, name: messages.common.close })
    .click(ready);
const savingSign = (page: Page) =>
  page.getByRole("status").filter({ hasText: messages.folio.savingDocument });
const outsideHeader = (page: Page, sign: Locator) =>
  sign.and(page.locator(':not([data-slot="inspector-panel-header"] *)'));
const failure = (page: Page) =>
  page
    .getByRole("alert")
    .filter({ hasText: messages.folio.saveCheckpointFailedTitle });
const failureToast = (page: Page) =>
  page.getByText(messages.folio.editSaveFailedTitle, { exact: true });

const openFile = async (page: Page, name: string) =>
  await page
    .getByRole("grid")
    .getByRole("button", { exact: true, name })
    .click(ready);

/** Opens the lease beside the table and types into its first line. */
const typeIntoLease = async (page: Page, matter: TestWorkspace) => {
  await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
    waitUntil: "domcontentloaded",
  });
  await openSavedView(page, "Table", ready);
  await openFile(page, LEASE);
  await typeIntoFirstLine(page);
};

const typeIntoFirstLine = async (page: Page) => {
  await page.locator(".layout-run-text").first().click(ready);
  await expect(
    page.locator('[aria-label="Document content"][contenteditable="true"]'),
  ).toBeVisible(ready);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type(TYPED);
  await expect(
    page.locator(".layout-run-text", { hasText: TYPED }),
  ).toBeVisible(ready);
};

test("a document that takes longer to save on closing says so, and nothing else", async ({
  matter,
  page,
}) => {
  const answer = Promise.withResolvers<undefined>();
  let finishes = 0;
  await page.route(isFinish, async (route: Route) => {
    finishes += 1;
    const response = await route.fetch(ready);
    await answer.promise;
    await relay(route, response);
  });
  await typeIntoLease(page, matter);
  await closePanel(page);

  // The version is stored, and the panel moves on to it. Outside its header the
  // page says "Saving" only once it has let go of the editor.
  const saving = outsideHeader(page, savingSign(page));
  await expect(saving).toBeVisible(ready);
  await expect(failure(page)).toHaveCount(0);

  answer.resolve(undefined);
  await expect(panelHeader(page)).toHaveCount(0, ready);
  await expect(saving).toHaveCount(0, ready);
  await expect(failure(page)).toHaveCount(0);
  await expect(failureToast(page)).toHaveCount(0);
  expect(finishes).toBe(1);
});

test("a link pressed in a phone's menu says above it that the document is still being saved", async ({
  matter,
  page,
}) => {
  const answer = Promise.withResolvers<undefined>();
  await page.route(isFinish, async (route: Route) => {
    await answer.promise;
    await route.continue();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `/workspaces/${matter.id}/${matter.viewId}/document?entity=${matter.leaseId}&field=${matter.leaseFieldId}`,
    { waitUntil: "domcontentloaded" },
  );
  await typeIntoFirstLine(page);
  await page
    .getByRole("button", {
      exact: true,
      name: messages.navigation.toggleSidebar,
    })
    .first()
    .click(ready);
  const contacts = page
    .getByRole("dialog")
    .getByRole("link", { exact: true, name: messages.navigation.contacts });
  await contacts.click(ready);

  // The menu stays open until the next page is there. A trial click fails on
  // an element that something covers.
  const saving = savingSign(page);
  await saving.click({ ...ready, trial: true });

  // Pressed again, the link still waits for the save.
  let isAnswered = false;
  const leftAfterAnswer: boolean[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      leftAfterAnswer.push(isAnswered);
    }
  });
  await contacts.click(ready);
  await saving.click({ ...ready, trial: true });

  isAnswered = true;
  answer.resolve(undefined);
  await expect(page).toHaveURL(/\/contacts/u, ready);
  expect(leftAfterAnswer).not.toContain(false);
  await expect(saving).toHaveCount(0, ready);
  await expect(failure(page)).toHaveCount(0);
});

test("two documents closed one after the other share one sign until both are saved", async ({
  matter,
  page,
}) => {
  const held: PromiseWithResolvers<undefined>[] = [];
  await page.route(isFinish, async (route: Route) => {
    const response = await route.fetch(ready);
    const answer = Promise.withResolvers<undefined>();
    held.push(answer);
    await answer.promise;
    await relay(route, response);
  });
  await typeIntoLease(page, matter);
  await closePanel(page);
  await expect.poll(() => held.length, ready).toBe(1);
  await openFile(page, ANNEX);
  await expect(panelHeader(page)).toContainText(path.parse(ANNEX).name, ready);
  await typeIntoFirstLine(page);
  await closePanel(page);
  await expect.poll(() => held.length, ready).toBe(2);

  const saving = outsideHeader(page, savingSign(page));
  await expect(saving).toHaveCount(1, ready);
  const firstSaved = page.waitForResponse(
    (response) => isFinish(new URL(response.url())),
    ready,
  );
  held.at(0)?.resolve(undefined);
  await firstSaved;
  // The first one is done once it opens again; the second is still on its way.
  await openFile(page, LEASE);
  await expect(panelHeader(page)).toContainText(path.parse(LEASE).name, ready);
  await expect(saving).toHaveCount(1);

  held.at(1)?.resolve(undefined);
  await expect(saving).toHaveCount(0, ready);
  await expect(failure(page)).toHaveCount(0);
  await expect(failureToast(page)).toHaveCount(0);
});

test("a document left while the connection is gone is saved with every letter by Try again", async ({
  browserErrors,
  matter,
  page,
  request,
}) => {
  if (EXPECTS_DEV_RUNTIME) {
    browserErrors.expectCaptured(/Failed to fetch/u);
  }
  let isConnected = false;
  await page.route(isFinish, async (route: Route) => {
    if (isConnected) {
      await route.continue();
      return;
    }
    await route.abort("connectionreset");
  });
  await typeIntoLease(page, matter);
  await openFile(page, ANNEX);
  await expect(failure(page)).toBeVisible(ready);
  await expect(failureToast(page)).toBeVisible(ready);

  isConnected = true;
  await failure(page)
    .getByRole("button", { exact: true, name: messages.common.retry })
    .click(ready);
  await expect(failure(page)).toHaveCount(0, ready);
  await expect(failureToast(page)).toHaveCount(0, ready);

  expect(
    await readDocumentVersionIds(
      request,
      `/entities/${matter.id}/entity/${matter.leaseId}`,
    ),
  ).toHaveLength(2);
  const stored =
    findFileFieldForProperty(
      await readEntity(request, matter.id, matter.leaseId),
      matter.filePropertyId,
    ) ?? panic("The lease has no file");
  const text = plainDocumentText(
    await readDocumentXml(
      await apiDownloadFileField(request, matter.id, stored.id),
    ),
  );
  expect(text).toContain(TYPED);
});
