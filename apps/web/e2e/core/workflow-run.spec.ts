import { randomUUID } from "node:crypto";
import * as v from "valibot";

import { apiGet, apiPost, apiPut, apiWrite } from "../helpers/api";
import { e2eEnv } from "../helpers/env";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";
import { CORE_WORKFLOW } from "./workflows";

const FLOW_NAME = "Summary Approval Flow";
const OUTPUT_TITLE = "Summary Memo";

type FlowRun = ApiOk<"v1/workspaces/:workspaceId/flows/runs/:runId", "get">;
type FilesystemTree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;

test(
  "a two-step workflow pauses for review, is approved by a second person, and saves the output file",
  { tag: CORE_WORKFLOW.workflowRun },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const matter = await apiPut<{ id: string }>(request, "/workspaces", {
      name: `northwind-flow-${randomUUID().slice(0, 8)}`,
      memberUserIds: [member.userId],
    });

    await apiWrite(request, {
      method: "post",
      path: "v1/flows",
      body: {
        name: FLOW_NAME,
        description: "Summarize terms and require partner sign-off.",
        enabled: true,
        trigger: { type: "manual" },
        steps: [
          {
            kind: "ai",
            name: "Draft summary",
            prompt: "Draft a concise summary of the supply terms.",
            includeDocuments: false,
          },
          {
            kind: "review-gate",
            name: "Partner sign-off",
            instructions: "Review the drafted summary before saving the memo.",
          },
          {
            kind: "create-document",
            name: "Save summary memo",
            documentTitle: OUTPUT_TITLE,
          },
        ],
      },
    });

    await page.goto(`/workspaces/${matter.id}/workflows`, {
      waitUntil: "commit",
    });
    await page
      .getByRole("combobox", { name: "Choose a workflow", exact: true })
      .click(ready);
    await page.getByRole("option", { name: FLOW_NAME }).click(ready);

    const [started] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname.replace(/\/$/u, "") ===
            `/v1/workspaces/${matter.id}/flows/runs`,
        ready,
      ),
      page.getByRole("button", { name: "Start", exact: true }).click(ready),
    ]);
    expect(started.ok()).toBe(true);
    const { runId } = v.parse(
      v.object({ runId: v.pipe(v.string(), v.nonEmpty()) }),
      await started.json(),
    );

    const readRun = async () =>
      await apiGet<FlowRun>(
        request,
        `/workspaces/${matter.id}/flows/runs/${runId}`,
      );

    await expect
      .poll(async () => (await readRun()).status, ready)
      .toBe("awaiting_review");

    // Second person approves the paused review gate.
    const colleagueContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await member.api.storageState(),
    });
    const stopWatching = watchColleague(colleagueContext);
    const colleague = await colleagueContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    try {
      await colleague.goto(`/workspaces/${matter.id}/workflows`, {
        waitUntil: "commit",
      });
      await colleague
        .getByText(FLOW_NAME, { exact: true })
        .first()
        .click(ready);
      await expect(
        colleague.getByText("Review required", { exact: true }),
      ).toBeVisible(ready);
      await colleague
        .getByRole("button", { name: "Approve", exact: true })
        .click(ready);

      await expect
        .poll(async () => (await readRun()).status, ready)
        .toBe("completed");

      const completed = await readRun();
      expect(completed.status, "approved workflow run must complete").toBe(
        "completed",
      );

      const tree = await apiPost<FilesystemTree>(
        request,
        `/entities/${matter.id}/filesystem-tree`,
        {},
      );
      expect(
        tree.items.some(
          ({ name }) => name !== null && name.includes(OUTPUT_TITLE),
        ),
      ).toBe(true);

      await page.reload({ waitUntil: "commit" });
      await page.getByText(FLOW_NAME, { exact: true }).first().click(ready);
      await expect(
        page.getByText("Open document", { exact: true }),
      ).toBeVisible(ready);
      expect((await readRun()).status).toBe("completed");
    } finally {
      stopWatching();
      detachErrors();
      await colleagueContext.close();
    }
  },
);
