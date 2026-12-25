import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  apiGet,
  apiPost,
  apiPut,
  apiUploadDocx,
  apiWrite,
} from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { dragOnto } from "../helpers/drag";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const VIEW_NAME = "Contracts by stage";
const PRESET = "Contract board";
const STAGE = { name: "Stage", from: "Draft", to: "Signed" };
const URGENCY = { name: "Urgency", from: "Later", to: "Urgent" };
const MOVED = "Lease of the hall";
const SETTLED = "Supply of paper";

/** The cell of the board where both contracts stand. */
const sharedCell = (page: Page) =>
  page
    .getByRole("main")
    .locator("div:has(> [data-index])")
    .filter({ hasText: MOVED })
    .filter({ hasText: SETTLED });

test(
  "a contract moved across the board keeps its stage and urgency, and the board saved once as a preset opens in another matter",
  { tag: CORE_WORKFLOW.boardPreset },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "contracts");
    const other = await createTestWorkspace(request, "renewals");
    const columns: string[] = [];
    for (const { name, from, to } of [STAGE, URGENCY]) {
      const { id } = await apiPut<ApiOk<"v1/properties/:workspaceId", "put">>(
        request,
        `/properties/${matter.id}`,
        {
          name,
          contentType: "single-select",
          toolType: "manual-input",
          options: [
            { value: from, color: "gray" },
            { value: to, color: "green" },
          ],
        },
      );
      columns.push(id);
    }
    const [stageId, urgencyId] = columns;
    const addContract = async (
      { id, filePropertyId }: typeof matter,
      name: string,
    ) =>
      await apiUploadDocx(request, id, filePropertyId, {
        name: `${name}.docx`,
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs([name]),
      });
    const contracts = [
      { name: MOVED, stage: STAGE.from, urgency: URGENCY.from },
      { name: SETTLED, stage: STAGE.to, urgency: URGENCY.to },
    ];
    for (const { name, stage, urgency } of contracts) {
      const { entityId } = await addContract(matter, name);
      for (const [propertyId, value] of [
        [stageId, stage],
        [urgencyId, urgency],
      ]) {
        await apiPost(request, `/fields/${matter.id}`, {
          entityId,
          propertyId,
          content: { version: 1, type: "single-select", value },
        });
      }
    }
    await addContract(other, "Renewal of the lease");
    const viewId = crypto.randomUUID();
    await apiPut(request, `/views/${matter.id}`, {
      id: viewId,
      name: VIEW_NAME,
      layout: {
        version: 1,
        type: "kanban",
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
        groupByPropertyId: stageId,
        subgroupByPropertyId: urgencyId,
      },
    });
    const placeOf = async (name: string) => {
      const { items } = await apiWrite(request, {
        method: "post",
        path: "v1/entities/:workspaceId/query",
        params: { workspaceId: matter.id },
        body: { fieldMode: "full" },
      });
      const contract =
        items.find((item) => item.name?.startsWith(name)) ??
        panic("The contract left the matter");
      return columns.map((propertyId) => {
        const content = contract.fields.find(
          (field) => field.propertyId === propertyId,
        )?.content;
        return content?.type === "single-select" ? content.value : undefined;
      });
    };

    const board = `/workspaces/${matter.id}/${viewId}`;
    await page.goto(board, { waitUntil: "commit" });
    const card = (name: string) =>
      page.getByRole("main").locator("[data-index]").filter({ hasText: name });
    await expect(card(MOVED)).toHaveCount(1, ready);
    await expect(card(SETTLED)).toHaveCount(1, ready);
    await expect(sharedCell(page)).toHaveCount(0);
    const moved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/fields/${matter.id}/kanban-placement`,
      ready,
    );
    await dragOnto(page, card(MOVED), card(SETTLED), ready);
    expect((await moved).ok()).toBe(true);
    await page.reload({ waitUntil: "commit" });
    await expect(
      sharedCell(page),
      "the moved contract stands beside the signed one",
    ).toHaveCount(1, ready);
    expect(await placeOf(MOVED)).toEqual([STAGE.to, URGENCY.to]);
    expect(await placeOf(SETTLED)).toEqual([STAGE.to, URGENCY.to]);

    await page
      .getByRole("tab", { name: VIEW_NAME, exact: true })
      .click({ ...ready, button: "right" });
    await page
      .getByRole("menuitem", { name: "Save as preset…", exact: true })
      .click(ready);
    const saveDialog = page.getByRole("dialog", { name: "Save as preset…" });
    await saveDialog
      .getByRole("textbox", { name: "Preset name", exact: true })
      .fill(PRESET, ready);
    const save = saveDialog.getByRole("button", {
      name: "Save preset",
      exact: true,
    });
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === `/v1/view-templates/${matter.id}`,
      async (route) => {
        if (replyLost || route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await save.click(ready);
    await closeNotice(
      page,
      page.getByRole("heading", {
        name: "Failed to save template",
        exact: true,
      }),
      ready,
    );
    await save.click(ready);
    await expect(saveDialog).toBeHidden(ready);

    await page.goto(`/workspaces/${other.id}/${other.viewId}`, {
      waitUntil: "commit",
    });
    await page
      .getByRole("button", { name: "Add view", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Use preset…", exact: true })
      .click(ready);
    const presets = page.getByRole("dialog", { name: "View presets" });
    const preset = presets.getByRole("listitem").filter({ hasText: PRESET });
    await expect(preset, "the repeated save keeps one preset").toHaveCount(
      1,
      ready,
    );
    await preset
      .getByRole("button", { name: "Use preset", exact: true })
      .click(ready);
    await expect(presets).toBeHidden(ready);
    await expect(
      page.getByRole("tab", { name: PRESET, exact: true }),
    ).toHaveAttribute("aria-selected", "true", ready);
    await page.reload({ waitUntil: "commit" });
    const header = (name: string) =>
      page
        .getByRole("main")
        .locator("[data-kanban-column-header]")
        .filter({ hasText: name });
    await expect(
      header(STAGE.to),
      "the other matter gets the columns of the board",
    ).toHaveCount(1, ready);
    await expect(header(STAGE.from)).toHaveCount(1);

    const ownColumns = await apiGet<ApiOk<"v1/properties/:workspaceId", "get">>(
      request,
      `/properties/${other.id}`,
    );
    const idOf = (name: string) =>
      ownColumns.find((column) => column.name === name)?.id ??
      panic(`The other matter has no column ${name}`);
    const copies = (
      await apiGet<ApiOk<"v1/views/:workspaceId", "get">>(
        request,
        `/views/${other.id}`,
      )
    ).flatMap((view) =>
      "layout" in view && view.name === PRESET ? [view.layout] : [],
    );
    expect(copies).toEqual([
      expect.objectContaining({
        type: "kanban",
        groupByPropertyId: idOf(STAGE.name),
        subgroupByPropertyId: idOf(URGENCY.name),
      }),
    ]);
    expect(columns).not.toContain(idOf(STAGE.name));
    const saved = await apiGet<ApiOk<"v1/view-templates/:workspaceId", "get">>(
      request,
      `/view-templates/${matter.id}`,
    );
    expect(saved.map(({ name }) => name)).toEqual([PRESET]);
  },
);
