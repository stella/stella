import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiWrite } from "../helpers/api";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const EXAMPLE = "NDA intake review";
const NAME = "Check of incoming NDAs";
const PROMPT = "List every clause that differs from our own NDA.";
const COLLEAGUE_NOTE = "Ask the partner before the first run.";

const readWorkflows = async (request: APIRequestContext) =>
  (await apiGet<ApiOk<"v1/flows", "get">>(request, "/flows")).items;

test(
  "a workflow started from an example is saved once, keeps a change made elsewhere, and can be deleted",
  { tag: CORE_WORKFLOW.workflowLibrary },
  async ({ browserErrors, page, request }) => {
    const openWorkflows = async () =>
      await page.goto("/knowledge/workflows", { waitUntil: "commit" });
    const row = page.getByRole("listitem").filter({ hasText: NAME });
    const edit = row.getByRole("button", { name: /Edit$/u });
    const save = page.getByRole("button", { name: "Save", exact: true });
    // The workflow's own name comes before the names of its steps.
    const name = page
      .getByRole("textbox", { name: "Name", exact: true })
      .first();
    const description = page.getByRole("textbox", {
      name: "Description",
      exact: true,
    });
    const prompt = page.getByRole("textbox", { name: "Prompt", exact: true });

    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === "/v1/flows",
      async (route) => {
        if (replyLost || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await openWorkflows();
    await page
      .getByRole("button", { name: new RegExp(`^${EXAMPLE}`, "u") })
      .click(ready);
    await expect(name).toHaveValue(EXAMPLE, ready);
    await name.fill(NAME, ready);
    await save.click(ready);
    await closeNotice(
      page,
      page.getByRole("heading", {
        name: "Couldn't save the workflow.",
        exact: true,
      }),
      ready,
    );
    await save.click(ready);
    await expect(row, "the repeated save keeps one workflow").toHaveCount(
      1,
      ready,
    );
    const [created, ...others] = await readWorkflows(request);
    expect(others).toEqual([]);
    const flowId = created?.id ?? panic("The workflow was not saved");
    const readWorkflow = async () =>
      await apiGet<ApiOk<"v1/flows/:flowId", "get">>(
        request,
        `/flows/${flowId}`,
      );

    // The same workflow is changed in another window while it is open here.
    await edit.click(ready);
    await expect(name).toHaveValue(NAME, ready);
    const { steps, trigger, enabled, updatedAt } = await readWorkflow();
    await apiWrite(request, {
      method: "put",
      path: "v1/flows/:flowId",
      params: { flowId },
      body: {
        name: NAME,
        description: COLLEAGUE_NOTE,
        steps,
        trigger,
        enabled,
        expectedUpdatedAt: updatedAt,
      },
    });
    await prompt.fill(PROMPT, ready);
    browserErrors.expectCaptured(/status of 409 \(Conflict\).*\/v1\/flows\//u);
    await save.click(ready);
    await page
      .getByRole("alert")
      .getByRole("button", { name: "Reload", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Unsaved changes" })
      .getByRole("button", { name: "Reload", exact: true })
      .click(ready);
    await expect(
      description,
      "the change from the other window is shown",
    ).toHaveValue(COLLEAGUE_NOTE, ready);
    await prompt.fill(PROMPT, ready);
    await save.click(ready);
    await expect(row).toHaveCount(1, ready);

    await openWorkflows();
    await edit.click(ready);
    await expect(prompt, "the new instructions are kept").toHaveValue(
      PROMPT,
      ready,
    );
    await expect(description).toHaveValue(COLLEAGUE_NOTE);
    const changed = await readWorkflow();
    expect(changed).toMatchObject({
      name: NAME,
      description: COLLEAGUE_NOTE,
      enabled: true,
      trigger: { type: "manual" },
    });
    expect(changed.steps).toEqual(
      steps.map((step) =>
        step.kind === "ai" ? { ...step, prompt: PROMPT } : step,
      ),
    );

    await page
      .getByRole("button", { name: "Delete workflow", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", { name: "Delete workflow" })
      .getByRole("button", { name: "Delete", exact: true })
      .click(ready);
    await expect(
      page.getByRole("button", { name: "Start blank", exact: true }),
    ).toBeVisible(ready);
    await openWorkflows();
    await expect(
      page.getByRole("button", { name: "Start blank", exact: true }),
    ).toBeVisible(ready);
    await expect(row).toHaveCount(0);
    expect(await readWorkflows(request)).toEqual([]);
  },
);
