import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiUploadDocx, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const FILE_NAME = "Supply Agreement.docx";
const PLAYBOOK_NAME = "Commercial Supply Standard";

type ReviewRun = ApiOk<
  "v1/workspaces/:workspaceId/document-reviews/runs/:runId",
  "get"
>;

test(
  "playbook review grades a contract, keeps accept and dismiss decisions after reload, and carries them over on rerun",
  { tag: CORE_WORKFLOW.playbookReview },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const matter = await createTestWorkspace(request, "northwind-playbook");
    const buffer = await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    );
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: FILE_NAME,
      mimeType: DOCX_MIME_TYPE,
      buffer,
    });

    const created = await apiWrite(request, {
      method: "post",
      path: "v1/playbooks",
      body: {
        name: PLAYBOOK_NAME,
        positions: {
          version: 3,
          items: [
            {
              mode: "graded",
              sourceId: randomUUID(),
              issue: "Governing law",
              severity: "high",
              ask: {
                mode: "manual",
                question: "Which law governs?",
                content: { version: 1, type: "text" },
              },
              standard: {
                source: "tiers",
                tiers: {
                  acceptable: {
                    rules: [
                      {
                        id: randomUUID(),
                        text: "Governed by the laws of Czech Republic.",
                      },
                    ],
                  },
                  fallback: { entries: [] },
                  notAcceptable: { rules: [] },
                },
              },
              enabled: true,
            },
            {
              mode: "graded",
              sourceId: randomUUID(),
              issue: "Liability cap",
              severity: "medium",
              ask: {
                mode: "manual",
                question: "What is the liability cap?",
                content: { version: 1, type: "text" },
              },
              standard: {
                source: "tiers",
                tiers: {
                  acceptable: {
                    rules: [
                      {
                        id: randomUUID(),
                        text: "Liability capped at 100% of annual fees.",
                      },
                    ],
                  },
                  fallback: { entries: [] },
                  notAcceptable: { rules: [] },
                },
              },
              enabled: true,
            },
          ],
        },
      },
    });
    const playbook = await apiGet<ApiOk<"v1/playbooks/:playbookId", "get">>(
      request,
      `/playbooks/${created.id}`,
    );
    await apiWrite(request, {
      method: "post",
      path: "v1/playbooks/:playbookId/approve",
      params: { playbookId: created.id },
      body: { expectedUpdatedAt: playbook.updatedAt },
    });

    const openReviewTab = async () => {
      await openSavedView(page, "Table", ready);
      await page
        .getByRole("button", { name: FILE_NAME, exact: true })
        .first()
        .click(ready);
      const pane = page.locator('[data-slot="inspector-dock-pane"]');
      await expect(pane).toBeVisible(ready);
      await pane
        .locator('[data-slot="inspector-facet-bar"]:visible')
        .getByRole("tab", { name: /Review/u })
        .click(ready);
      return pane;
    };

    const startReviewRun = async (
      pane: ReturnType<typeof page.locator>,
    ): Promise<string> => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.replace(/\/$/u, "") ===
              `/v1/workspaces/${matter.id}/document-reviews/runs`,
          ready,
        ),
        pane
          .getByRole("button", { name: "Start review", exact: true })
          .click(ready),
      ]);
      expect(response.ok()).toBe(true);
      const payload = v.parse(
        v.object({ runId: v.pipe(v.string(), v.nonEmpty()) }),
        await response.json(),
      );
      return payload.runId;
    };

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    const pane = await openReviewTab();

    await pane.getByText(PLAYBOOK_NAME, { exact: true }).click(ready);
    const firstRunId = await startReviewRun(pane);

    await expect(pane.getByText("Governing law")).toBeVisible(ready);
    await expect(pane.getByText("Liability cap")).toBeVisible(ready);

    // The Deviations list expands the first finding by default and collapses
    // subsequent findings until toggled.
    const governingLawToggle = pane.getByRole("button", {
      name: /^Governing law\b/u,
    });
    const liabilityCapToggle = pane.getByRole("button", {
      name: /^Liability cap\b/u,
    });
    await expect(governingLawToggle).toBeVisible(ready);
    await expect(liabilityCapToggle).toBeVisible(ready);

    const acceptButton = pane
      .getByRole("button", { name: "Accept finding", exact: true })
      .first();
    const dismissButton = pane
      .getByRole("button", { name: "Dismiss finding", exact: true })
      .first();

    if ((await governingLawToggle.getAttribute("aria-expanded")) !== "true") {
      await governingLawToggle.click(ready);
    }
    await expect(acceptButton).toBeVisible(ready);
    await acceptButton.click(ready);
    await expect(governingLawToggle).toHaveCount(0, ready);

    if ((await liabilityCapToggle.getAttribute("aria-expanded")) !== "true") {
      await liabilityCapToggle.click(ready);
    }
    await expect(dismissButton).toBeVisible(ready);
    await dismissButton.click(ready);

    await expect(
      pane.getByText("Every finding here has been decided."),
    ).toBeVisible(ready);

    const readRun = async (runId: string) =>
      await apiGet<ReviewRun>(
        request,
        `/workspaces/${matter.id}/document-reviews/runs/${runId}`,
      );

    const firstRun = await readRun(firstRunId);
    // A rerun may list the same findings in another order.
    const decisionsOf = ({ findings }: ReviewRun) =>
      findings
        .map(({ positionId, decision }) => ({ positionId, decision }))
        .toSorted((left, right) =>
          left.positionId.localeCompare(right.positionId),
        );
    const firstDecisions = decisionsOf(firstRun);
    expect(firstDecisions).toHaveLength(2);
    expect(firstDecisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ decision: "accepted" }),
        expect.objectContaining({ decision: "dismissed" }),
      ]),
    );

    await page.reload({ waitUntil: "commit" });
    const reloadedPane = await openReviewTab();
    await expect(
      reloadedPane.getByText("2 of 2 positions flagged · 2 decided"),
    ).toBeVisible(ready);
    await expect(
      reloadedPane.getByRole("button", { name: /^Governing law Accepted\b/u }),
    ).toBeVisible(ready);
    await expect(
      reloadedPane.getByRole("button", { name: /^Liability cap Dismissed\b/u }),
    ).toBeVisible(ready);

    // Interruption: start another review setup, then rerun against the same playbook.
    await reloadedPane
      .getByRole("button", {
        name: "Run another review",
        exact: true,
      })
      .first()
      .click(ready);
    await reloadedPane.getByText(PLAYBOOK_NAME, { exact: true }).click(ready);

    const secondRunId = await startReviewRun(reloadedPane);
    expect(secondRunId).not.toBe(firstRunId);

    await expect
      .poll(async () => (await readRun(secondRunId)).run.status, ready)
      .toBe("completed");
    const secondRun = await readRun(secondRunId);
    expect(
      decisionsOf(secondRun),
      "rerun must carry over prior accept and dismiss decisions",
    ).toEqual(firstDecisions);
  },
);
