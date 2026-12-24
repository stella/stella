import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiUploadDocx, apiWrite } from "../helpers/api";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const COLUMN_NAME = "Notice period";
const GENERATED_ANSWER = "Thirty days written notice required.";
const CORRECTED_ANSWER = "Sixty days written notice by registered mail.";

type EntityResponse = {
  fields: {
    propertyId: string;
    content: { type: string; value?: string };
  }[];
};

test(
  "an AI table column runs across reload, and a manually corrected cell survives a rerun",
  { tag: CORE_WORKFLOW.tableReview },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    const matter = await createTestWorkspace(request, "northwind-table");
    const buffer = await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    );

    const first = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Master Supply Agreement.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer,
      },
    );
    const second = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Addendum One.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer,
      },
    );

    const property = await apiWrite(request, {
      method: "put",
      path: "v1/properties/:workspaceId",
      params: { workspaceId: matter.id },
      body: {
        name: COLUMN_NAME,
        contentType: "text",
        toolType: "ai-model",
        prompt: "Extract the termination notice period. journey:table-review",
        dependencies: [
          { dependsOnPropertyId: matter.filePropertyId, condition: null },
        ],
      },
    });

    const readCellValue = async (entityId: string) => {
      const entity = await apiGet<EntityResponse>(
        request,
        `/entities/${matter.id}/entity/${entityId}`,
      );
      const field = entity.fields.find(
        ({ propertyId }) => propertyId === property.id,
      );
      return field?.content.type === "text" ? field.content.value : undefined;
    };

    const tableUrl = `/workspaces/${matter.id}/${matter.viewId}`;
    await page.goto(tableUrl, { waitUntil: "commit" });
    await openSavedView(page, "Table", ready);

    const startWorkflowPath = `/v1/workspaces/${matter.id}/workflow/start`;
    const waitForWorkflowStart = async (trigger: () => Promise<void>) => {
      const [started] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            new URL(res.url()).pathname.replace(/\/$/u, "") ===
              startWorkflowPath,
          ready,
        ),
        trigger(),
      ]);
      expect(started.ok()).toBe(true);
    };

    await page
      .getByRole("button", { name: COLUMN_NAME, exact: true })
      .first()
      .click(ready);
    await waitForWorkflowStart(async () => {
      await page
        .getByRole("button", { name: "Run column (this page)", exact: true })
        .click(ready);
    });

    // Interruption: leave the table while the background table job runs.
    await page.goto("/workspaces", { waitUntil: "commit" });
    await page.goto(tableUrl, { waitUntil: "commit" });
    await openSavedView(page, "Table", ready);

    await expect
      .poll(async () => await readCellValue(first.entityId), ready)
      .toBe(GENERATED_ANSWER);
    await expect
      .poll(async () => await readCellValue(second.entityId), ready)
      .toBe(GENERATED_ANSWER);

    // Manually correct the first row's cell.
    const firstRow = page
      .getByRole("row")
      .filter({ hasText: "Master Supply Agreement.docx" });
    const cell = firstRow.getByRole("button", {
      name: GENERATED_ANSWER,
      exact: true,
    });
    await expect(cell).toBeVisible(ready);
    await cell.click(ready);
    const editor = firstRow.getByRole("textbox").first();
    await expect(editor).toBeVisible(ready);
    await editor.fill(CORRECTED_ANSWER);
    const [fieldSaved] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname.replace(/\/$/u, "") ===
            `/v1/fields/${matter.id}`,
        ready,
      ),
      editor.press("Enter"),
    ]);
    expect(fieldSaved.ok()).toBe(true);

    await expect
      .poll(async () => await readCellValue(first.entityId), ready)
      .toBe(CORRECTED_ANSWER);
    // Wait for the manual edit's cell lock and any automatic post-edit workflow
    // to settle so the column popover shows the enabled rerun action.
    await expect(
      firstRow.getByRole("button", { name: "Unlock cell", exact: true }),
      "a corrected cell is locked against a rerun",
    ).toBeVisible(ready);
    await expect
      .poll(async () => {
        const status = await apiGet<
          ApiOk<"v1/workspaces/:workspaceId/workflow", "get">
        >(request, `/workspaces/${matter.id}/workflow`);
        return status.running;
      }, ready)
      .toBe(false);

    // Rerun the AI column; wait for POST /workflow/start to commit, then wait
    // for the job to finish before reading back.
    await page
      .getByRole("button", { name: COLUMN_NAME, exact: true })
      .first()
      .click(ready);
    await waitForWorkflowStart(async () => {
      await page
        .getByRole("button", { name: "Rerun column (this page)", exact: true })
        .click(ready);
    });

    await expect
      .poll(async () => {
        const status = await apiGet<
          ApiOk<"v1/workspaces/:workspaceId/workflow", "get">
        >(request, `/workspaces/${matter.id}/workflow`);
        return status.running;
      }, ready)
      .toBe(false);

    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, "Table", ready);
    await expect(
      firstRow.getByText(CORRECTED_ANSWER, { exact: true }),
      "manually corrected cell must survive a column rerun",
    ).toBeVisible(ready);
    expect(
      await readCellValue(first.entityId),
      "manually corrected cell must survive a column rerun",
    ).toBe(CORRECTED_ANSWER);
    expect(await readCellValue(second.entityId)).toBe(GENERATED_ANSWER);
  },
);
