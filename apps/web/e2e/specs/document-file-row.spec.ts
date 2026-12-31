import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiUploadDocx } from "../helpers/api";
import { apiError, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

const DOCX_PATH = path.resolve(import.meta.dirname, "../fixtures/simple.docx");
/** With the side panel open, 1024 leaves the row the least room. */
const COMPUTER_WIDTHS = [1920, 1440, 1024] as const;
/** Room for the start of a name; an icon alone names no file. */
const READABLE_NAME_PX = 48;

/** Boxes in the trail, and how much of each the trail's edge cuts away. */
const measureRow = async (page: Page) =>
  page.getByRole("navigation", { name: "Breadcrumb" }).evaluate((trail) => {
    const edge = trail.getBoundingClientRect();
    const crumb = [
      ...trail.querySelectorAll('[data-slot="breadcrumb-item"]'),
    ].at(-1);
    const name = crumb?.querySelector("a")?.getBoundingClientRect();
    const status = crumb
      ?.querySelector("[role=alert]")
      ?.getBoundingClientRect();
    return {
      cutFromStatus: status ? Math.max(0, status.right - edge.right) : null,
      nameWidth: name?.width ?? 0,
    };
  });

test("a failed save stands whole beside a file name that can be read", async ({
  browserErrors,
  page,
  request,
}) => {
  const workspace = await createTestWorkspace(request, "Warehouse lease");
  try {
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      workspace.id,
      workspace.filePropertyId,
      {
        buffer: await readFile(DOCX_PATH),
        mimeType: DOCX_MIME_TYPE,
        name: "Lease agreement for the northern warehouse.docx",
      },
    );
    // Pause before the refusal starts the automatic retry timer. The manual
    // retry must be the first write after the copy destination comes back.
    let copyOffline = true;
    await page.clock.install({ time: new Date("2026-10-08T10:00:00Z") });
    browserErrors.expectCaptured(/Failed to load resource:.*413.*checkpoint/u);
    await page.route(/\/checkpoint$/u, async (route) => {
      if (copyOffline) {
        await page.clock.pauseAt(new Date("2026-10-08T10:01:00Z"));
      }
      await respond(route, apiError(413, { message: "Checkpoint too large" }));
    });
    // A refused checkpoint can still leave the changes in a private copy.
    // Keep both destinations unavailable while measuring the warning.
    const copies = `/entities/${workspace.id}/entity/${entityId}/unsaved-copies/`;
    browserErrors.expectCaptured(
      new RegExp(`net::ERR_FAILED .*${copies}`, "u"),
    );
    await page.route(`**${copies}*`, async (route) => {
      if (copyOffline && route.request().method() === "PUT") {
        await route.abort();
        return;
      }
      await route.fallback();
    });
    await page.setViewportSize({ height: 800, width: COMPUTER_WIDTHS[0] });
    await page.goto(
      `/workspaces/${workspace.id}/${workspace.viewId}/document` +
        `?entity=${entityId}&field=${fieldId}&editing=true`,
      { waitUntil: "commit" },
    );
    const line = page.locator(".layout-paragraph").first();
    await expect(line).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    // The page is painted before it takes edits; keys typed earlier are lost.
    await expect(
      page.locator('[aria-label="Document content"][contenteditable="true"]'),
    ).toBeAttached({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
    await line.click();
    await page.keyboard.type("Annex");
    await expect(line).toContainText("Annex");
    const failed = page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("alert");
    await expect(failed).toHaveText("Not saved", {
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    for (const width of COMPUTER_WIDTHS) {
      await page.setViewportSize({ height: 800, width });
      await expect(failed).toBeVisible();
      await expect
        .poll(async () => (await measureRow(page)).cutFromStatus, {
          message: `the status is cut at ${width} px`,
        })
        .toBe(0);
      expect(
        (await measureRow(page)).nameWidth,
        `the name at ${width} px`,
      ).toBeGreaterThanOrEqual(READABLE_NAME_PX);
    }

    // Only the copy can now reach the server. The document still refuses writes.
    copyOffline = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    const kept = page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("button", { name: "Kept as a copy" });
    await expect(kept).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await page.clock.resume();
    await kept.click();
    await expect(
      page.getByRole("button", { name: "Download copy", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Leave, keep my copy" }),
    ).toBeVisible();
  } finally {
    await deleteTestWorkspace(request, workspace.id);
  }
});
