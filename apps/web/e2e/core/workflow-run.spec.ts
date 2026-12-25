import { panic } from "better-result";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiPut,
  apiWrite,
} from "../helpers/api";
import {
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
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
    const savedOutputs = async () => {
      const { items } = await apiPost<FilesystemTree>(
        request,
        `/entities/${matter.id}/filesystem-tree`,
        {},
      );
      return items.filter(({ name }) => name?.includes(OUTPUT_TITLE));
    };
    expect(
      (await readRun()).stepRuns.find(({ index }) => index === 2)?.status,
      "nothing is saved before the review",
    ).toBe("pending");
    expect(await savedOutputs(), "nothing is saved before the review").toEqual(
      [],
    );

    // Second person approves the paused review gate.
    const theirs = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(theirs.context);
    const colleague = theirs.page;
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
        .poll(async () => (await readRun()).status, {
          ...ready,
          message: "an approved run completes",
        })
        .toBe("completed");

      expect(await savedOutputs()).toHaveLength(1);
      const { stepRuns } = await readRun();
      const [drafted, , saved] = stepRuns.map(({ output }) => output);
      if (drafted?.kind !== "ai" || saved?.kind !== "create-document") {
        return panic("The completed run keeps no draft or no document");
      }
      const memo = await readEntity(request, matter.id, saved.entityId);
      const file =
        memo.fields.find(({ content }) => content.type === "file") ??
        panic("The saved memo has no stored file");
      expect(drafted.markdown).not.toBe("");
      expect(
        plainDocumentText(
          await readDocumentXml(
            await apiDownloadFileField(request, matter.id, file.id),
          ),
        ),
        "the saved memo holds the draft that was approved",
      ).toContain(drafted.markdown);

      await page.reload({ waitUntil: "commit" });
      await page.getByText(FLOW_NAME, { exact: true }).first().click(ready);
      await expect(
        page.getByText("Open document", { exact: true }),
      ).toBeVisible(ready);
      expect((await readRun()).status).toBe("completed");
    } finally {
      stopWatching();
      await theirs.close();
    }
  },
);
