import { panic } from "better-result";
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

const COLUMN_NAME = "Notice period";
// The stand-in ends every answer with a reading of its own.
const GENERATED_ANSWER =
  /^Thirty days written notice required\. Reading \S+\.$/u;
const CORRECTED_ANSWER = "Sixty days written notice by registered mail.";
const AGENT_ANSWER = "Ninety days written notice to the registered office.";
/** Leaves one document of the matter out of its page. */
const AGREEMENTS_VIEW = "Agreements";
const LEFT_OUT = "Side Letter.docx";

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

    const third = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Addendum Two.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer,
      },
    );

    const outside = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: LEFT_OUT, mimeType: DOCX_MIME_TYPE, buffer },
    );
    await apiWrite(request, {
      method: "put",
      path: "v1/views/:workspaceId",
      params: { workspaceId: matter.id },
      body: {
        id: randomUUID(),
        name: AGREEMENTS_VIEW,
        layout: {
          type: "table",
          version: 1,
          columnOrder: [],
          columnPinning: [matter.filePropertyId],
          filters: [
            {
              type: "predicate",
              operand: {
                type: "property",
                propertyId: matter.filePropertyId,
              },
              op: "not_contains",
              value: "Side Letter",
            },
          ],
          sorts: [],
          hiddenProperties: [],
        },
      },
    });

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
    await openSavedView(page, AGREEMENTS_VIEW, ready);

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
      expect(
        v.parse(v.object({ status: v.string() }), await started.json()).status,
      ).toBe("started");
    };
    const readWorkflow = async () =>
      await apiGet<ApiOk<"v1/workspaces/:workspaceId/workflow", "get">>(
        request,
        `/workspaces/${matter.id}/workflow`,
      );
    /** Starts a run and waits until that run, not an earlier one, is done. */
    const rerun = async (start: () => Promise<void>) => {
      const earlier = (await readWorkflow()).run?.id;
      await start();
      await expect
        .poll(async () => {
          const { run, running } = await readWorkflow();
          return { isNew: run?.id !== earlier, running, status: run?.status };
        }, ready)
        .toEqual({ isNew: true, running: false, status: "completed" });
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
    await openSavedView(page, AGREEMENTS_VIEW, ready);

    const columnStatus = async () => {
      const columns = await apiGet<ApiOk<"v1/properties/:workspaceId", "get">>(
        request,
        `/properties/${matter.id}`,
      );
      return columns.find(({ id }) => id === property.id)?.status;
    };
    await expect
      .poll(
        async () => {
          const { run, running } = await readWorkflow();
          return { running, status: run?.status };
        },
        { ...ready, message: "the page's run ends" },
      )
      .toEqual({ running: false, status: "completed" });
    for (const { entityId } of [first, second, third]) {
      expect(await readCellValue(entityId)).toMatch(GENERATED_ANSWER);
    }
    expect(
      await readCellValue(outside.entityId),
      "a run of the page leaves the document outside it alone",
    ).toBeUndefined();
    expect(
      await columnStatus(),
      "the column stays open for the document outside the page",
    ).toBe("stale");
    await expect(
      page.getByRole("row").filter({ hasText: "Addendum One.docx" }),
    ).toBeVisible(ready);
    await expect(
      page.getByRole("row").filter({ hasText: LEFT_OUT }),
    ).toHaveCount(0);
    const firstReading = await readCellValue(second.entityId);
    if (firstReading === undefined) {
      panic("The second row has no answer");
    }

    // An agent corrects the third row without a browser.
    await apiWrite(request, {
      method: "post",
      path: "v1/fields/:workspaceId",
      params: { workspaceId: matter.id },
      body: {
        entityId: third.entityId,
        propertyId: property.id,
        content: { version: 1, type: "text", value: AGENT_ANSWER },
      },
    });

    // Manually correct the first row's cell.
    const firstRow = page
      .getByRole("row")
      .filter({ hasText: "Master Supply Agreement.docx" });
    const cell = firstRow.getByRole("button", {
      name: GENERATED_ANSWER,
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
    await expect
      .poll(async () => (await readWorkflow()).running, ready)
      .toBe(false);
    // The reloaded table shows the stored locks, not what the page assumed.
    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, AGREEMENTS_VIEW, ready);
    const unlock = { name: "Unlock cell", exact: true };
    await expect(
      firstRow.getByRole("button", unlock),
      "a corrected cell is locked against a rerun",
    ).toBeVisible(ready);
    await expect(
      page
        .getByRole("row")
        .filter({ hasText: "Addendum Two.docx" })
        .getByRole("button", unlock),
      "a cell corrected outside the table is locked too",
    ).toBeVisible(ready);

    await page
      .getByRole("button", { name: COLUMN_NAME, exact: true })
      .first()
      .click(ready);
    await rerun(
      async () =>
        await waitForWorkflowStart(async () => {
          await page
            .getByRole("button", {
              name: "Rerun column (this page)",
              exact: true,
            })
            .click(ready);
        }),
    );
    const secondReading = await readCellValue(second.entityId);
    expect(secondReading).toMatch(GENERATED_ANSWER);
    expect(secondReading, "the rerun answers an open cell again").not.toBe(
      firstReading,
    );
    expect(
      await readCellValue(first.entityId),
      "manually corrected cell must survive a column rerun",
    ).toBe(CORRECTED_ANSWER);

    // The table leaves locked cells out of its own request. A run asked for
    // the whole matter names no document, so the server must leave them out.
    await rerun(async () => {
      const { status } = await apiWrite(request, {
        method: "post",
        path: "v1/workspaces/:workspaceId/workflow/start",
        params: { workspaceId: matter.id },
        body: { propertyIds: [property.id] },
      });
      expect(status).toBe("started");
    });
    const thirdReading = await readCellValue(second.entityId);
    expect(thirdReading).toMatch(GENERATED_ANSWER);
    expect(thirdReading).not.toBe(secondReading);
    expect(
      await readCellValue(outside.entityId),
      "a run of the whole matter answers the document outside the page",
    ).toMatch(GENERATED_ANSWER);
    expect(await columnStatus()).toBe("fresh");
    expect(
      [
        await readCellValue(first.entityId),
        await readCellValue(third.entityId),
      ],
      "corrected cells must survive a run of the whole matter",
    ).toEqual([CORRECTED_ANSWER, AGENT_ANSWER]);

    await page.reload({ waitUntil: "commit" });
    await openSavedView(page, "Table", ready);
    await expect(
      firstRow.getByText(CORRECTED_ANSWER, { exact: true }),
      "manually corrected cell must survive a column rerun",
    ).toBeVisible(ready);
    await expect(
      page
        .getByRole("row")
        .filter({ hasText: LEFT_OUT })
        .getByText(GENERATED_ANSWER),
    ).toBeVisible(ready);
    expect(
      await readCellValue(first.entityId),
      "the corrected answer is stored after the last reload",
    ).toBe(CORRECTED_ANSWER);
  },
);
