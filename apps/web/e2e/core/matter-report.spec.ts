import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { CORE_WORKFLOW } from "../core/workflows";
import {
  API_REQUEST_TIMEOUT_MS,
  apiDelete,
  apiGet,
  apiUploadDocx,
} from "../helpers/api";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { readDownload } from "./evidence";

type ViewList = ApiOk<"v1/views/:workspaceId", "get">;
type ReportExportDetail = ApiOk<
  "v1/workspaces/:workspaceId/reports/:exportId",
  "get"
>;

const ROW_ONE = "Brno warehouse lease";
const ROW_TWO = "Plzen grid connection";

const exportIdSchema = v.object({
  exportId: v.pipe(v.string(), v.nonEmpty()),
});

const createdViewSchema = v.object({
  id: v.pipe(v.string(), v.nonEmpty()),
});

test(
  "a shared matter view exports a DOCX report whose rows match the view and survives view deletion during a second export",
  { tag: CORE_WORKFLOW.matterReport },
  async ({ colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const jobReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

    const matter = await createTestWorkspace(request, "portfolio-report", {
      memberUserIds: [member.userId],
    });
    const fixtureBytes = await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    );
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: `${ROW_ONE}.docx`,
      mimeType: DOCX_MIME_TYPE,
      buffer: fixtureBytes,
    });
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: `${ROW_TWO}.docx`,
      mimeType: DOCX_MIME_TYPE,
      buffer: fixtureBytes,
    });

    // Create a new table view from the matter view switcher.
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await page
      .getByRole("button", { name: "Add view", exact: true })
      .click(ready);
    const [createdViewResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/views/${matter.id}`,
        ready,
      ),
      page.getByRole("menuitem", { name: "Table", exact: true }).click(ready),
    ]);
    expect(createdViewResponse.ok()).toBe(true);
    const { id: viewId } = v.parse(
      createdViewSchema,
      await createdViewResponse.json(),
    );
    await page.waitForURL(
      new RegExp(`/workspaces/${matter.id}/${viewId}(?:\\?|$)`, "u"),
      ready,
    );

    // Colleague sees the shared view on the matter.
    const colleagueViews = await apiGet<ViewList>(
      member.api,
      `/views/${matter.id}`,
    );
    expect(colleagueViews.some((view) => view.id === viewId)).toBe(true);

    // Export the new table view as a DOCX report through the toolbar dialog.
    const startReportExport = async () => {
      await page
        .locator('[data-slot="workspace-view-toolbar"]')
        .getByRole("button", { name: "Actions", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", { name: "Export table", exact: true })
        .click(ready);
      await page
        .getByRole("menuitem", {
          name: "Export DOCX from template…",
          exact: true,
        })
        .click(ready);
      const dialog = page.getByRole("dialog", { name: "Export report" });
      await expect(dialog).toBeVisible(ready);
      const [exportResponse] = await Promise.all([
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
      expect(exportResponse.ok()).toBe(true);
      await expect(dialog).toBeHidden(ready);
      return v.parse(exportIdSchema, await exportResponse.json()).exportId;
    };

    const firstExportId = await startReportExport();
    const readExport = async (exportId: string) =>
      await apiGet<ReportExportDetail>(
        request,
        `/workspaces/${matter.id}/reports/${exportId}`,
      );

    await expect
      .poll(async () => (await readExport(firstExportId)).status, jobReady)
      .toBe("completed");

    const completed = await readExport(firstExportId);
    const downloadUrl =
      completed.downloadUrl ??
      panic("Completed report export returned no download URL");
    const docxBytes = await readDownload(async () => {
      const response = await request.get(downloadUrl, {
        timeout: API_REQUEST_TIMEOUT_MS,
      });
      expect(response.ok()).toBe(true);
      return response;
    });
    const text = plainDocumentText(await readDocumentXml(docxBytes));
    expect(text, "exported report DOCX contains the first view row").toContain(
      ROW_ONE,
    );
    expect(text).toContain(ROW_TWO);

    // Interruption: start a second export and delete the view while it runs.
    const secondExportId = await startReportExport();
    await apiDelete(request, `/views/${matter.id}/view/${viewId}`);

    await expect
      .poll(async () => {
        const state = await readExport(secondExportId);
        return state.status === "completed" || state.status === "failed";
      }, jobReady)
      .toBe(true);

    const interrupted = await readExport(secondExportId);
    if (interrupted.status === "failed") {
      expect(interrupted.error).toBe(
        "The report source is no longer available.",
      );
    }

    // Reload and confirm the first completed export remains readable.
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(ROW_ONE).first()).toBeVisible(ready);
    const reloadedFirst = await readExport(firstExportId);
    expect(reloadedFirst.status).toBe("completed");
  },
);
