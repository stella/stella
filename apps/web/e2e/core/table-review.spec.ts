import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiGet, apiPut, apiUploadDocx } from "../helpers/api";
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

    const property = await apiPut<ApiOk<"v1/properties/:workspaceId", "put">>(
      request,
      `/properties/${matter.id}`,
      {
        name: COLUMN_NAME,
        contentType: "text",
        toolType: "ai-model",
        prompt: "Extract the termination notice period. [journey:table-review]",
        dependencies: [
          { dependsOnPropertyId: matter.filePropertyId, condition: null },
        ],
      },
    );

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

    await page
      .getByRole("columnheader", { name: COLUMN_NAME })
      .or(page.getByRole("button", { name: COLUMN_NAME }))
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Run column (this page)" })
      .or(page.getByRole("button", { name: "Run column (this page)" }))
      .first()
      .click(ready);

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
    const cell = firstRow.getByText(GENERATED_ANSWER, { exact: true });
    await expect(cell).toBeVisible(ready);
    await cell.dblclick(ready);
    const editor = firstRow.getByRole("textbox").first();
    await expect(editor).toBeVisible(ready);
    await editor.fill(CORRECTED_ANSWER);
    await editor.press("Enter");

    await expect
      .poll(async () => await readCellValue(first.entityId), ready)
      .toBe(CORRECTED_ANSWER);

    // Rerun the AI column; the manually corrected cell must survive.
    await page
      .getByRole("columnheader", { name: COLUMN_NAME })
      .or(page.getByRole("button", { name: COLUMN_NAME }))
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Rerun column (this page)" })
      .or(page.getByRole("button", { name: "Rerun column (this page)" }))
      .first()
      .click(ready);

    const confirmDialog = page
      .getByRole("alertdialog")
      .or(page.getByRole("dialog"));
    if (await confirmDialog.isVisible()) {
      await confirmDialog
        .getByRole("button", { name: /Rerun|Confirm|Run/iu })
        .first()
        .click(ready);
    }

    await expect
      .poll(async () => {
        const status = await apiGet<
          ApiOk<"v1/workspaces/:workspaceId/workflow", "get">
        >(request, `/workspaces/${matter.id}/workflow`);
        return status.isRunning;
      }, ready)
      .toBe(false);

    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, "Table", ready);
    await expect(
      firstRow.getByText(CORRECTED_ANSWER, { exact: true }),
    ).toBeVisible(ready);
    expect(await readCellValue(first.entityId)).toBe(CORRECTED_ANSWER);
    expect(await readCellValue(second.entityId)).toBe(GENERATED_ANSWER);
  },
);
