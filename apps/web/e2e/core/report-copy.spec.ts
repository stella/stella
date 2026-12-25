import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut, apiUploadDocx } from "../helpers/api";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const jobReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
const REPORT = "Due Diligence Report";
const COPY = `${REPORT} (copy)`;
const CONTRACTS = ["Lease of the warehouse", "Supply of electricity"] as const;

test(
  "a report made from the firm's own copy of the template waits at the bell and opens in its matter",
  { tag: CORE_WORKFLOW.reportCopy },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "due-diligence");
    for (const name of CONTRACTS) {
      await apiUploadDocx(request, matter.id, matter.filePropertyId, {
        name: `${name}.docx`,
        mimeType: DOCX_MIME_TYPE,
        buffer: await docxWithParagraphs([name]),
      });
    }
    const viewId = crypto.randomUUID();
    await apiPut(request, `/views/${matter.id}`, {
      id: viewId,
      name: "Contracts",
      layout: {
        version: 1,
        type: "table",
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
        columnOrder: [],
        columnPinning: [],
      },
    });
    const dialog = page.getByRole("dialog", {
      name: "Export report",
      exact: true,
    });
    const openExport = async () => {
      await page.goto(`/workspaces/${matter.id}/${viewId}`, {
        waitUntil: "commit",
      });
      await expect(page.getByText(CONTRACTS[0]).first()).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Export table", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", {
          name: "Export DOCX from template…",
          exact: true,
        })
        .click(ready);
      await expect(
        dialog.getByRole("combobox", { name: "Report template" }),
      ).toContainText(REPORT, ready);
    };

    // The firm takes its own copy of the template that stella brings.
    await openExport();
    await dialog
      .getByRole("button", { name: "Customize", exact: true })
      .click(ready);
    await expect(page).toHaveURL(/\/knowledge\/templates/u, ready);
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("main").getByText(COPY, { exact: true }).first(),
      "the copy stands among the firm's templates",
    ).toBeVisible(ready);

    // The report is made from the copy, and the person leaves meanwhile.
    await openExport();
    await dialog
      .getByRole("combobox", { name: "Report template" })
      .click(ready);
    const offered = page.getByRole("option", { name: COPY, exact: true });
    await expect(
      offered,
      "the copy is offered beside the built-in template",
    ).toHaveCount(1, ready);
    await offered.click(ready);
    await dialog
      .getByRole("checkbox", { name: "Include AI summaries" })
      .click(ready);
    await dialog
      .getByRole("radio", { name: "Save to matter", exact: true })
      .click(ready);
    const [started] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/workspaces/${matter.id}/reports/export`,
        ready,
      ),
      dialog
        .getByRole("button", { name: "Export report", exact: true })
        .click(ready),
    ]);
    expect(started.ok()).toBe(true);
    const { stored } = await apiGet<
      ApiOk<"v1/workspaces/:workspaceId/reports/templates", "get">
    >(request, `/workspaces/${matter.id}/reports/templates`);
    expect(stored.map(({ name }) => name)).toEqual([COPY]);
    expect(started.request().postDataJSON()).toMatchObject({
      templateRef: { type: "stored", templateId: stored.at(0)?.id },
    });
    await page.goto("/workspaces", { waitUntil: "commit" });

    await page
      .getByRole("button", { name: "1 unread notification", exact: true })
      .click(jobReady);
    await page
      .getByRole("dialog", { name: "Notifications", exact: true })
      .getByText("Your report is ready", { exact: true })
      .click(ready);
    await expect(page).toHaveURL(
      new RegExp(`/workspaces/${matter.id}/reports/[^/?]+`, "u"),
      ready,
    );
    await expect(
      page.getByRole("heading", { name: "Report ready", exact: true }),
    ).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Open report", exact: true })
      .click(ready);
    const report = page.getByTestId("folio-editor");
    const expectContracts = async () => {
      for (const name of CONTRACTS) {
        await expect(
          report.getByText(name).first(),
          "the report names every contract of the view",
        ).toBeVisible(ready);
      }
    };
    await expectContracts();
    await page.reload({ waitUntil: "commit" });
    await expectContracts();

    const { items } = await apiGet<
      ApiOk<"v1/workspaces/:workspaceId/reports", "get">
    >(request, `/workspaces/${matter.id}/reports?limit=10`);
    const [made] = items;
    expect(items).toHaveLength(1);
    const detail = await apiGet<
      ApiOk<"v1/workspaces/:workspaceId/reports/:exportId", "get">
    >(
      request,
      `/workspaces/${matter.id}/reports/${made?.id ?? panic("No report was made")}`,
    );
    expect(detail).toMatchObject({ status: "completed", error: null });
    expect(new URL(page.url()).searchParams.get("entity")).toBe(
      detail.resultEntityId,
    );
  },
);
