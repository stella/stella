import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { MOCK_CHAT_PROMPT } from "@stll/api-contract/chat-mock-prompts";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { toSafeId } from "@/lib/safe-id";

import { apiGet, apiUploadDocx, E2E_API_ORIGIN } from "../helpers/api";
import {
  findFileFieldForProperty,
  readDocumentVersionIds,
  readEntity,
} from "../helpers/docx";
import { test } from "../helpers/member-test";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import type { ApiOk } from "../helpers/route-mock";
import { apiJson, respond } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

/**
 * Pictures of a suggestion accepted in an unfinished draft: the finding card
 * and the chat card, as the person editing and as a colleague see them.
 *
 * The suggestion, the edit session and the draft are real. Only the two reads
 * of a review run are answered here, with one finding whose staged fix is that
 * suggestion.
 */

type SuggestionList = ApiOk<
  "v1/docx-suggestions/:workspaceId/entity/:entityId",
  "get"
>;
type ViewList = ApiOk<"v1/views/:workspaceId", "get">;
type RunDetail = ApiOk<
  "v1/workspaces/:workspaceId/document-reviews/runs/:runId",
  "get"
>;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const FILE_NAME = "Review agreement.docx";
const RUN_ID = "0198f2c4-1e55-7c31-9a10-3b1d2f4c5e71";
const POSITION_ID = "0198f2c4-1e55-7c31-9a10-3b1d2f4c5e90";

const LABEL = {
  en: "Accepted in a draft, not finished yet",
  cs: "Přijato v rozpracované verzi, zatím nedokončeno",
} as const;

type RunDetailOptions = {
  entityId: string;
  fileFieldId: string;
  entityVersionId: string;
  suggestionId: string;
};

const runDetail = ({
  entityId,
  fileFieldId,
  entityVersionId,
  suggestionId,
}: RunDetailOptions): RunDetail => ({
  run: {
    id: toSafeId<"documentReviewRun">(RUN_ID),
    status: "completed",
    executor: "worker",
    errorCode: null,
    withheldSources: [],
    entityId: toSafeId<"entity">(entityId),
    fileFieldId: toSafeId<"field">(fileFieldId),
    entityVersionId: toSafeId<"entityVersion">(entityVersionId),
    contentSha256:
      "9f2c1d7c4b6a58e30f1d2c3b4a5968770e1d2c3b4a5968779f2c1d7c4b6a58e3",
    basis: {
      playbook: {
        definitionId: null,
        versionId: null,
        provenance: "ephemeral",
        definitionSnapshot: {
          name: "Positions confirmed for this review",
          positions: {
            version: 3,
            items: [
              {
                mode: "graded",
                sourceId: POSITION_ID,
                issue: "Name of the agreement",
                severity: "medium",
                standard: {
                  source: "reference",
                  termKind: "language",
                  passages: [],
                },
                ask: { mode: "auto" },
                enabled: true,
              },
            ],
          },
          scope: null,
        },
      },
      perspective: { type: "party", role: "Buyer", name: null },
      references: [],
    },
    skipped: [],
    total: 1,
    completed: 1,
    fixesWithheld: 0,
    pipelineVersion: 2,
    createdAt: "2026-08-12T08:00:00.000Z",
    startedAt: "2026-08-12T08:00:01.000Z",
    finishedAt: "2026-08-12T08:00:30.000Z",
    playbookStale: false,
    playbookMissing: false,
    decisionCounts: { open: 1, accepted: 0, dismissed: 0 },
  },
  findings: [
    {
      id: toSafeId<"documentReviewFinding">(
        "0198f2c4-1e55-7c31-9a10-3b1d2f4c5ea5",
      ),
      positionId: POSITION_ID,
      positionTitle: "Name of the agreement",
      outcome: "deviation",
      flags: [],
      payload: {
        finding: {
          positionId: POSITION_ID,
          issue: "Name of the agreement",
          severity: "medium",
          standardSource: "reference",
          verdict: "deviation",
          delta: { kind: "language" },
          extracted: { value: "test document", text: "test document" },
          rationale: "The document should name itself a revised agreement.",
          citations: [],
          fix: null,
        },
      },
      decision: "open",
      decidedBy: null,
      decidedAt: null,
      applicationStatus: "pending",
      appliedBy: null,
      appliedAt: null,
      suggestionId: toSafeId<"docxSuggestion">(suggestionId),
    },
  ],
});

const answerReviewRun = async (page: Page, detail: RunDetail) => {
  const { run } = detail;
  await page.route(/\/document-reviews\/runs\/?(?:\?.*)?$/u, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await respond(
      route,
      apiJson("v1/workspaces/:workspaceId/document-reviews/runs", "get", {
        items: [
          {
            id: run.id,
            status: run.status,
            executor: run.executor,
            errorCode: run.errorCode,
            entityVersionId: run.entityVersionId,
            total: run.total,
            completed: run.completed,
            createdAt: run.createdAt,
            finishedAt: run.finishedAt,
            decisionCounts: run.decisionCounts,
            basis: {
              playbookName: "Positions confirmed for this review",
              playbookProvenance: "ephemeral",
              referenceCount: 0,
              perspectiveRole: "Buyer",
            },
          },
        ],
        latest: detail,
        limit: 20,
        nextCursor: null,
      }),
    );
  });
  await page.route(
    new RegExp(`/document-reviews/runs/${RUN_ID}/?(?:\\?.*)?$`, "u"),
    async (route) => {
      await respond(
        route,
        apiJson(
          "v1/workspaces/:workspaceId/document-reviews/runs/:runId",
          "get",
          detail,
        ),
      );
    },
  );
};

const openDocument = async (page: Page, tablePath: string) => {
  await page.goto(tablePath, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { exact: true, name: FILE_NAME })
    .filter({ hasText: FILE_NAME })
    .click(ready);
};

const openReview = async (page: Page) => {
  const pane = page.locator('[data-slot="inspector-dock-pane"]');
  const tab = pane.locator('[role="tab"][data-facet-value="playbook"]');
  const overflow = pane.locator(
    '[data-slot="inspector-facet-overflow-trigger"]',
  );
  await expect(tab.or(overflow).first()).toBeVisible(ready);
  if (await tab.isVisible()) {
    await tab.click(ready);
    return;
  }
  await overflow.click(ready);
  await page.locator('[data-facet-overflow-value="playbook"]').click(ready);
};

type TakePicturesOptions = {
  page: Page;
  testInfo: TestInfo;
  name: string;
  label: string;
};

/** The finding's own card and the chat's card carry the same words. */
const takePictures = async ({
  page,
  testInfo,
  name,
  label,
}: TakePicturesOptions) => {
  const labels = page.getByText(label, { exact: true });
  await expect.poll(async () => await labels.count(), ready).toBeGreaterThan(1);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect
      .poll(
        async () =>
          await page.evaluate(() =>
            document.documentElement.classList.contains("dark"),
          ),
        ready,
      )
      .toBe(colorScheme === "dark");
    await labels.first().scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`${name}-${colorScheme}.png`),
    });
  }
};

const setLocale = async (api: APIRequestContext, locale: "en" | "cs") => {
  const response = await api.post(`${E2E_API_ORIGIN}/api/auth/update-user`, {
    data: { locale },
  });
  expect(response.ok()).toBe(true);
};

test("a suggestion accepted in an unfinished draft, for its editor and a colleague", async ({
  baseURL,
  browser,
  member,
  page,
  request,
}, testInfo) => {
  const webUrl = baseURL ?? panic("The capture needs a web base URL");
  const viewport = { width: 1600, height: 1000 };
  const workspace = await createTestWorkspace(request, "accepted-draft", {
    memberUserIds: [member.userId],
  });
  try {
    const { entityId } = await apiUploadDocx(
      request,
      workspace.id,
      workspace.filePropertyId,
      {
        name: FILE_NAME,
        mimeType: DOCX_MIME_TYPE,
        buffer: await readFile(
          path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
        ),
      },
    );
    // Opened by id: a view's name follows the reader's language.
    const views = await apiGet<ViewList>(request, `/views/${workspace.id}`);
    const table =
      views.find((view) => "layout" in view && view.layout.type === "table") ??
      panic("Missing table view");
    const tablePath = `/workspaces/${workspace.id}/${table.id}`;
    const [versionId] = await readDocumentVersionIds(
      request,
      `/entities/${workspace.id}/entity/${entityId}`,
    );
    const entity = await readEntity(request, workspace.id, entityId);
    const field =
      findFileFieldForProperty(entity, workspace.filePropertyId) ??
      panic("Missing DOCX field");

    await page.setViewportSize(viewport);
    await page.context().addCookies((await request.storageState()).cookies);
    await setPresentationPrefs({
      context: page.context(),
      url: webUrl,
      patch: { theme: "system" },
    });
    await openDocument(page, tablePath);

    const pane = page.locator('[data-slot="inspector-dock-pane"]');
    const chat = pane.locator('[data-slot="docked-chat-column"]');
    await chat
      .getByRole("button", { name: "Open attachments and tools menu" })
      .click(ready);
    await page.getByRole("menuitem", { name: "Edit mode" }).hover(ready);
    await page
      .getByRole("menuitemradio", { name: /Manual review/u })
      .press("Enter", ready);
    await chat
      .locator('.folio-ai-bar-editor [contenteditable="true"]')
      .fill(MOCK_CHAT_PROMPT.reviewDocument, ready);
    await chat.getByRole("button", { name: "Send message" }).click(ready);

    const accept = page
      .getByRole("toolbar", { name: "Suggestion review" })
      .getByRole("button")
      .filter({ hasText: /^Accept$/u });
    await expect(accept).toBeVisible(ready);
    const { items } = await apiGet<SuggestionList>(
      request,
      `/docx-suggestions/${workspace.id}/entity/${entityId}?status=pending`,
    );
    const suggestion = items.at(0) ?? panic("Missing suggestion");
    const detail = runDetail({
      entityId,
      fileFieldId: field.id,
      entityVersionId: versionId ?? panic("Missing version"),
      suggestionId: suggestion.id,
    });
    await answerReviewRun(page, detail);

    const [stored] = await Promise.all([
      page.waitForResponse(
        (response) =>
          /\/desktop-edit-sessions\/[^/]+\/checkpoint$/u.test(
            new URL(response.url()).pathname,
          ),
        ready,
      ),
      accept.click(ready),
    ]);
    expect(stored.ok()).toBe(true);

    await openReview(page);
    await takePictures({ page, testInfo, name: "own-en", label: LABEL.en });

    // The same person in another tab, where the draft is not open.
    const elsewhere = await newWatchedContext(browser, {
      baseURL: webUrl,
      viewport,
      storageState: await request.storageState(),
    });
    try {
      await setPresentationPrefs({
        context: elsewhere,
        url: webUrl,
        patch: { theme: "system" },
      });
      const preview = await elsewhere.newPage();
      await answerReviewRun(preview, detail);
      await openDocument(preview, tablePath);
      await openReview(preview);
      await expect(
        preview.getByRole("button", { name: "Continue the draft" }).first(),
      ).toBeVisible(ready);
      await takePictures({
        page: preview,
        testInfo,
        name: "own-other-tab-en",
        label: LABEL.en,
      });
    } finally {
      await elsewhere.close();
    }

    for (const locale of ["en", "cs"] as const) {
      await setLocale(member.api, locale);
      const context = await newWatchedContext(browser, {
        baseURL: webUrl,
        viewport,
        storageState: await member.api.storageState(),
      });
      try {
        await setPresentationPrefs({
          context,
          url: webUrl,
          patch: { theme: "system", visitorLocale: locale },
        });
        const colleague = await context.newPage();
        await answerReviewRun(colleague, detail);
        await openDocument(colleague, tablePath);
        await openReview(colleague);
        await takePictures({
          page: colleague,
          testInfo,
          name: `colleague-${locale}`,
          label: LABEL[locale],
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await setLocale(member.api, "en");
    await deleteTestWorkspace(request, workspace.id, {
      leave: { page, testInfo },
    });
  }
});
