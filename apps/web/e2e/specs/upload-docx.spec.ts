import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { verifyDocumentSave } from "../agent/document-save.flow";
import { CORE_WORKFLOW } from "../core/workflows";
import { apiStatus, apiUploadDocx } from "../helpers/api";
import { installContentSecurityPolicyCollector } from "../helpers/content-security-policy";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import {
  createTestWorkspace,
  deleteTestWorkspace,
  type TestWorkspace,
} from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");

test.describe("DOCX upload + inspector", () => {
  let workspace: TestWorkspace | null = null;

  test.beforeEach(async ({ request }) => {
    workspace = await createTestWorkspace(request, "upload-docx");
  });

  test.afterEach(async ({ page, request }, testInfo) => {
    if (workspace === null) {
      return;
    }

    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
    workspace = null;
  });

  test("uploaded DOCX opens from the matter with its AI overlay", async ({
    browserErrors,
    page,
    request,
  }) => {
    const policy = await installContentSecurityPolicyCollector(page);
    const testWorkspace = workspace;
    if (testWorkspace === null) {
      throw new Error("Test workspace was not created");
    }

    const docxBuffer = await readFile(DOCX_PATH);

    const uploaded = await apiUploadDocx(
      request,
      testWorkspace.id,
      testWorkspace.filePropertyId,
      {
        name: "stella-e2e.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: docxBuffer,
      },
    );
    expect(uploaded.entityId).toBeTruthy();

    const { cookies } = await request.storageState();
    await page.context().addCookies(cookies);

    await expect
      .poll(
        async () =>
          await apiStatus(page.request, `/workspaces/${testWorkspace.id}`),
        {
          message: "browser context can read the created workspace",
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_10_SECONDS_MS,
        },
      )
      .toBe(200);

    // Exercise the user path that originally exposed the route-context race:
    // enter the matter first, then mount the cold lazy file-chat overlay by
    // opening the file from the table. A direct document URL does not cover
    // this client-side transition.
    await page.goto(`/workspaces/${testWorkspace.id}/${testWorkspace.viewId}`, {
      waitUntil: "domcontentloaded",
    });

    // New matters land on their Overview view. Move through the visible Table
    // tab before opening the uploaded file so this remains a client-side user
    // transition instead of falling back to a direct document URL.
    await openSavedView(page, "Table", {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    const fileButton = page.getByRole("button", {
      exact: true,
      name: "stella-e2e.docx",
    });
    await expect(fileButton).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });

    await fileButton.click({ button: "right" });
    const translateAction = page.getByRole("menuitem", {
      exact: true,
      name: "Translate",
    });
    await expect(translateAction).toBeVisible();
    await translateAction.click();
    await expect(translateAction).toBeHidden();
    const translationDialog = page.getByRole("dialog", {
      name: "Translate document",
    });
    await expect(translationDialog).toBeVisible();
    await translationDialog
      .getByRole("button", { exact: true, name: "Close" })
      .filter({ hasText: "Close" })
      .click();
    await expect(translationDialog).toBeHidden();

    await fileButton.click();

    // Prove the optional overlay itself mounted; asserting only document text
    // would pass if its local error boundary had silently removed the overlay.
    await expect(
      page.getByRole("toolbar", { name: "AI message composer" }),
    ).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
    });

    // Positive proof the viewer actually rendered: the fixture's first
    // paragraph appears in the painted layout. This catches render crashes
    // (an error boundary fallback wouldn't contain this string) without an
    // arbitrary sleep. Generous timeout because in CI the Folio chunk
    // compiles + loads cold AND the DOCX file is fetched from the API +
    // parsed.
    //
    // Scope to `.layout-run-text` (emitted by the layout painter in
    // packages/folio/src/core/layout-painter/renderParagraph.ts) rather
    // than getByText so the assertion targets the *visible* painted span
    // only. The hidden ProseMirror at left:-9999px also contains the same
    // text inside a <p> under aria-label="Document content" — a bare
    // getByText hits both elements and trips Playwright strict mode.
    const docxText = page.locator(".layout-run-text", {
      hasText: "Stella E2E test document.",
    });
    try {
      await expect(docxText).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
      });
    } catch (error) {
      // Surface any errors collected so far — they're usually the real cause
      // of the viewer never mounting (network failure, render crash caught
      // by an error boundary, etc.).
      const errors = browserErrors.entries();
      if (errors.length > 0) {
        throw new Error(
          `viewer text never appeared; collected errors:\n${errors.join("\n\n")}`,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    await policy.assertClean();
  });

  test(
    "leaving browser edit creates a persisted DOCX version with the typed text",
    { tag: CORE_WORKFLOW.fullscreen },
    async ({ page, request }) => {
      const testWorkspace = workspace;
      if (testWorkspace === null) {
        throw new Error("Test workspace was not created");
      }

      await verifyDocumentSave({
        page,
        request,
        workspace: testWorkspace,
        surface: "document",
      });
    },
  );

  test(
    "closing a DOCX side panel persists the typed text in a new version",
    { tag: CORE_WORKFLOW.close },
    async ({ page, request }) => {
      if (workspace === null) {
        throw new Error("Test workspace was not created");
      }

      await verifyDocumentSave({
        page,
        request,
        workspace,
        surface: "inspector",
      });
    },
  );
});
