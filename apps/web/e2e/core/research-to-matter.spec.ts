import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiGet, apiWrite, E2E_API_ORIGIN } from "../helpers/api";
import { waitForHydratedPage } from "../helpers/decision-reader";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type ReaderAnnotations = ApiOk<"v1/reader/annotations", "get">;
type MatterLinks = ApiOk<"v1/case/matter-links/:workspaceId", "get">;

const TARGET_CASE_NUMBER = "DEMO 21 Cdo 901/2025";
const SEARCH_TERM = "výpovědní doba";
const PASSAGE_QUOTE = "výpovědní doby, která začíná dnem doručení";
const COMMENT_BODY = "Notice period starts on delivery, not dispatch.";
const RESEARCH_QUESTION = "When does the notice period start?";
const MATTER_LINK_NOTE = "Key Supreme Court holding on notice period start.";

const searchDecisionSchema = v.object({
  hits: v.array(
    v.object({
      decisionId: v.string(),
      caseNumber: v.string(),
      slug: v.nullable(v.string()),
    }),
  ),
});

const createdLinkSchema = v.object({
  id: v.string(),
  decisionId: v.string(),
  note: v.nullable(v.string()),
});

test(
  "annotating a decision, running a research question column, and linking to a matter with replay",
  { tag: CORE_WORKFLOW.researchToMatter },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "notice-period-dispute");

    // Wait for the real search index to serve the seeded decision.
    let decisionId = "";
    await expect
      .poll(async () => {
        const response = await request.post(
          `${E2E_API_ORIGIN}/v1/case/decisions/search`,
          {
            data: {
              country: "CZE",
              query: SEARCH_TERM,
            },
          },
        );
        const raw = await response.text();
        if (!response.ok()) {
          return `${String(response.status())}: ${raw.slice(0, 400)}`;
        }
        const parsed = v.safeParse(searchDecisionSchema, JSON.parse(raw));
        if (!parsed.success) {
          return `unparsed: ${raw.slice(0, 400)}`;
        }
        const match = parsed.output.hits.find(
          ({ caseNumber }) => caseNumber === TARGET_CASE_NUMBER,
        );
        if (match) {
          decisionId = match.decisionId;
          return match.caseNumber;
        }
        return parsed.output.hits.map(({ caseNumber }) => caseNumber);
      }, ready)
      .toBe(TARGET_CASE_NUMBER);

    // Open the decision from the search results and move it to the main reader.
    await page.goto(
      `/law/cases?country=cze&q=${encodeURIComponent(SEARCH_TERM)}`,
      {
        waitUntil: "commit",
      },
    );
    await waitForHydratedPage(page);
    const targetRow = page
      .getByRole("main")
      .getByRole("link", { name: TARGET_CASE_NUMBER, exact: true });
    await expect(targetRow).toBeVisible(ready);
    await targetRow.click(ready);
    const inspector = page.locator('[data-slot="inspector-dock-pane"]');
    await inspector
      .getByRole("link", { name: "Move to main view", exact: true })
      .click(ready);
    await expect(page).toHaveURL(/\/law\/cze\/cases\//u, ready);

    // The analysis stands above the text: the passage is brought into view
    // once it is there, the way a reader scrolls to what they want to mark.
    await expect(
      page
        .getByRole("paragraph")
        .filter({ hasText: /^Mock holding from \d+ paragraphs\./u }),
    ).toBeVisible(ready);

    // Select a passage in the decision body and save a comment annotation.
    const paragraph = page.getByText(PASSAGE_QUOTE).first();
    await expect(paragraph).toBeVisible(ready);
    await paragraph.evaluate((element) =>
      element.scrollIntoView({ behavior: "instant", block: "center" }),
    );
    await expect(paragraph).toBeInViewport(ready);
    const selected = await paragraph.evaluate((element, quote) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null) {
        const text = node.textContent ?? "";
        const start = text.indexOf(quote);
        if (start !== -1) {
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + quote.length);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          document.dispatchEvent(new Event("selectionchange"));
          element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
          return true;
        }
        node = walker.nextNode();
      }
      return false;
    }, PASSAGE_QUOTE);
    expect(selected).toBe(true);

    await page
      .getByRole("button", { name: "Comment", exact: true })
      .click(ready);
    const commentBox = page.getByRole("textbox", {
      name: "Comment",
      exact: true,
    });
    await expect(commentBox).toBeVisible(ready);
    await commentBox.fill(COMMENT_BODY);
    await page.getByRole("button", { name: "Save", exact: true }).click(ready);
    await expect(commentBox).toBeHidden(ready);
    const savedComment = page.getByRole("button", { name: COMMENT_BODY });
    await expect(savedComment).toBeVisible(ready);

    // Reload and verify the annotation persisted both on screen and through the API.
    await page.reload({ waitUntil: "commit" });
    await expect(savedComment).toBeVisible(ready);
    const storedAnnotations = await apiGet<ReaderAnnotations>(
      request,
      `/reader/annotations?targetType=decision&targetId=${encodeURIComponent(decisionId)}`,
    );
    expect(
      storedAnnotations.items.some(
        (item) => item.kind === "comment" && item.body === COMMENT_BODY,
      ),
    ).toBe(true);

    // Return to the case-law table, add a research question column, and run AI cells.
    await page.goto(
      `/law/cases?country=cze&q=${encodeURIComponent(SEARCH_TERM)}`,
      {
        waitUntil: "domcontentloaded",
      },
    );
    await waitForHydratedPage(page);
    await expect(targetRow).toBeVisible(ready);
    const newColumnButton = page
      .getByRole("button", { name: "New column", exact: true })
      .first();
    const columnDialog = page.getByRole("dialog", {
      name: "Add columns",
      exact: true,
    });
    await expect(newColumnButton).toBeVisible(ready);
    const hydrated = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS };
    await expect(async () => {
      await newColumnButton.click(hydrated);
      await expect(columnDialog).toBeVisible(hydrated);
    }).toPass(ready);
    await columnDialog.getByRole("textbox").first().fill(RESEARCH_QUESTION);
    await columnDialog
      .getByRole("button", { name: "Add columns", exact: true })
      .click(ready);
    await expect(columnDialog).toBeHidden(ready);

    const columnHeader = page.getByRole("button", {
      name: new RegExp(
        RESEARCH_QUESTION.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
        "u",
      ),
    });
    await expect(columnHeader).toBeVisible(ready);
    await columnHeader.click(ready);
    await page
      .getByRole("button", { name: "Run column (this page)", exact: true })
      .click(ready);
    const confirmDialog = page.getByRole("alertdialog", {
      name: "Answer this page",
      exact: true,
    });
    await expect(confirmDialog).toBeVisible(ready);
    await confirmDialog
      .getByRole("button", { name: "Answer now", exact: true })
      .click(ready);
    await expect(confirmDialog).toBeHidden(ready);

    // Wait for the background AI cell job to complete, then verify the answer on screen and after reload.
    let answeredText = "";
    await expect
      .poll(async () => {
        const answers = await apiWrite(request, {
          method: "post",
          path: "v1/case/research/answers/lookup",
          body: { decisionIds: [decisionId] },
        });
        const match = answers.items.find(
          (answer) =>
            answer.decisionId === decisionId && answer.state === "answered",
        );
        if (match?.answer?.type === "text" && match.answer.value.length > 0) {
          answeredText = match.answer.value;
          return true;
        }
        return false;
      }, ready)
      .toBe(true);
    const targetDecisionRow = page.getByRole("row").filter({
      has: page.getByRole("link", { name: TARGET_CASE_NUMBER, exact: true }),
    });
    const answerCell = targetDecisionRow.getByRole("gridcell", {
      name: answeredText,
      exact: true,
    });
    await expect(answerCell).toBeVisible(ready);
    await page.reload({ waitUntil: "commit" });
    await expect(columnHeader).toBeVisible(ready);
    await expect(answerCell).toBeVisible(ready);

    // Matter links currently have no screen; exercise the write and idempotent replay via API.
    const idempotencyKey = randomUUID();
    const linkRequest = async () =>
      await request.post(
        `${E2E_API_ORIGIN}/v1/case/matter-links/${matter.id}`,
        {
          headers: { "Idempotency-Key": idempotencyKey },
          data: {
            decisionId,
            note: MATTER_LINK_NOTE,
          },
        },
      );
    const firstReply = await linkRequest();
    expect(firstReply.ok()).toBe(true);
    const firstLink = v.parse(createdLinkSchema, await firstReply.json());
    const replayedReply = await linkRequest();
    expect(replayedReply.ok()).toBe(true);
    const replayedLink = v.parse(createdLinkSchema, await replayedReply.json());
    expect(replayedLink.id).toBe(firstLink.id);

    const matterLinks = await apiGet<MatterLinks>(
      request,
      `/case/matter-links/${matter.id}`,
    );
    const storedLink =
      matterLinks.links.find((item) => item.decisionId === decisionId) ??
      panic("Linked decision was not stored on the matter");
    expect(matterLinks.links).toHaveLength(1);
    expect(storedLink.id).toBe(firstLink.id);
    expect(storedLink.note, "the link keeps its note").toBe(MATTER_LINK_NOTE);
  },
);
