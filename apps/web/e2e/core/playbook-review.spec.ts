import type { Locator } from "@playwright/test";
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

    const startReviewRun = async (pane: Locator): Promise<string> => {
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.replace(/\/$/u, "") ===
              `/v1/workspaces/${matter.id}/document-reviews/runs`,
          ready,
        ),
        pane
          .getByRole("button", { name: "Check the document", exact: true })
          .click(ready),
      ]);
      expect(response.ok()).toBe(true);
      const payload = v.parse(
        v.object({ runId: v.pipe(v.string(), v.nonEmpty()) }),
        await response.json(),
      );
      return payload.runId;
    };

    const title = (pane: Locator, name: string) =>
      pane.getByRole("heading", { name, exact: true });
    /** The point to change leads; the one accepted as it is stands apart. */
    const expectAnswered = async (pane: Locator) => {
      await expect(title(pane, "You marked 1 point for change")).toBeVisible(
        ready,
      );
      const pointsUnder = (heading: string) =>
        pane
          .locator('[data-slot="list-group"]')
          .filter({ has: page.getByRole("heading", { name: heading }) })
          .getByRole("listitem");
      await expect(pointsUnder("Serious")).toHaveCount(1, ready);
      await expect(pointsUnder("Serious")).toContainText("Governing law");
      const accepted = pointsUnder("You accepted these as they are");
      await expect(accepted).toHaveCount(1, ready);
      await expect(accepted).toContainText("Liability cap");
    };

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    const pane = await openReviewTab();

    // The only playbook is proposed, with its points.
    await expect(
      pane.getByRole("button", {
        name: `Check against: ${PLAYBOOK_NAME}`,
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(title(pane, "2 points")).toBeVisible(ready);
    const firstRunId = await startReviewRun(pane);

    // Each answer opens the next open point; the last one leads back.
    await expect(title(pane, "2 of 2 points differ")).toBeVisible(ready);
    await pane
      .getByRole("button", { name: "Go to the first point", exact: true })
      .click(ready);
    await expect(title(pane, "Governing law")).toBeVisible(ready);
    await pane
      .getByRole("button", { name: "Needs a change", exact: true })
      .click(ready);
    await expect(title(pane, "Liability cap")).toBeVisible(ready);
    await pane
      .getByRole("button", { name: "Fine as it is", exact: true })
      .click(ready);
    await expectAnswered(pane);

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
    await expectAnswered(reloadedPane);

    // The same document is checked against the same playbook once more.
    await reloadedPane
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Check again", exact: true })
      .click(ready);
    await expect(title(reloadedPane, "2 points")).toBeVisible(ready);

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
