import type { APIRequestContext, Page } from "@playwright/test";
import { panic } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import { readDocumentHistory } from "../helpers/docx";
import { readPdfPages, textPdf } from "../helpers/pdf";
import { apiError, respond } from "../helpers/route-mock";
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
