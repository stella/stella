import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import { BILLING_TIME_ZONE, enrolInBilling } from "../helpers/billing";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

test(
  "the first hourly rate prices a single time entry after a reload",
  { tag: CORE_WORKFLOW.firstMatterRate },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await enrolInBilling(request);
    const { user } = await readOrganizationSession(request);
    const { id } = await apiPut<{ id: string }>(request, "/workspaces", {
      name: `Lease ${randomUUID().slice(0, 8)}`,
    });
    const today = Temporal.Now.plainDateISO(BILLING_TIME_ZONE).toString();
    const narrative = "Reviewed the lease schedule";
    await page.goto(`/workspaces/${id}/timesheets`, { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Log time", exact: true })
      .first()
      .click(ready);
    const form = page.getByRole("dialog", { name: "Log time" });
    await form
      .getByRole("textbox", { name: "Duration", exact: true })
      .fill("1h");
    await form
      .getByRole("textbox", { name: "Description", exact: true })
      .fill(narrative);
    await form.getByLabel("Hourly rate", { exact: true }).fill("250");
    await form.getByLabel("Currency", { exact: true }).click();
    await page.getByRole("option", { name: "EUR", exact: true }).click();
    await form
      .getByRole("button", { name: "Save rate and log time", exact: true })
      .click();
    await expect(form).toBeHidden(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText(narrative).first()).toBeVisible(ready);
    const tables = await apiGet<ApiOk<"v1/rates/:workspaceId", "get">>(
      request,
      `/rates/${id}`,
    );
    expect(tables.items).toHaveLength(1);
    const [table = panic("Expected the matter's first rate table")] =
      tables.items;
    expect(table.currency).toBe("EUR");
    const lines = await apiGet<
      ApiOk<"v1/rates/:workspaceId/:rateTableId/entries", "get">
    >(request, `/rates/${id}/${table.id}/entries`);
    expect(lines.items).toHaveLength(1);
    expect(lines.items[0]).toMatchObject({
      userId: user.id,
      hourlyRate: 25_000,
      effectiveFrom: today,
      effectiveTo: null,
      activityCodeId: null,
    });
    const times = await apiGet<ApiOk<"v1/time-entries/:workspaceId", "get">>(
      request,
      `/time-entries/${id}`,
    );
    expect(times.items).toHaveLength(1);
    const [entry = panic("Expected one time entry")] = times.items;
    expect(
      await apiGet<ApiOk<"v1/time-entries/:workspaceId/:id", "get">>(
        request,
        `/time-entries/${id}/${entry.id}`,
      ),
    ).toMatchObject({
      dateWorked: today,
      narrative,
      durationMinutes: 60,
      rateAtEntry: 25_000,
      currency: "EUR",
    });
  },
);
