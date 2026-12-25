import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import {
  BILLING_TIME_ZONE,
  createBilledMatter,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
const LEASE_WORK = "Draft the handover protocol";
const DEPOSIT_WORK = "Look up the deposit account";
const NARRATIVE = "Drafted the handover protocol of the flat";
const MINUTES = 90;
const COURIER = "Courier with the signed protocol";
// 45.50 at first, corrected to 54.50; both in cents.
const CORRECTED = 5450;

test(
  "suggested time is recorded once as corrected, a dismissed one stays away, and the expense and the report follow",
  { tag: CORE_WORKFLOW.timeCosts },
  async ({ page, request }) => {
    await setUpBilling(request);
    const lease = await createBilledMatter(request, { label: "lease" });
    const deposit = await createBilledMatter(request, { label: "deposit" });
    for (const [matter, name] of [
      [lease, LEASE_WORK],
      [deposit, DEPOSIT_WORK],
    ] as const) {
      await apiPut(request, `/tasks/${matter.id}`, { name });
    }
    const today = Temporal.Now.plainDateISO(BILLING_TIME_ZONE).toString();
    const suggestedMatters = async () => {
      const { days } = await apiGet<
        ApiOk<"v1/time-entries/me/suggestions", "get">
      >(
        request,
        `/time-entries/me/suggestions?${new URLSearchParams({
          startDate: today,
          endDate: today,
          timezoneId: BILLING_TIME_ZONE,
        })}`,
      );
      return days
        .flatMap(({ matters }) => matters)
        .map(({ matter }) => matter.id);
    };
    expect(new Set(await suggestedMatters())).toEqual(
      new Set([lease.id, deposit.id]),
    );

    /** The API answers the first request, and the reply gets lost. */
    const loseFirstReply = async (address: string, method: string) => {
      let replyLost = false;
      await page.route(
        ({ pathname }) => pathname.replace(/\/$/u, "") === address,
        async (route) => {
          if (replyLost || route.request().method() !== method) {
            await route.fallback();
            return;
          }
          replyLost = true;
          const saved = await route.fetch(ready);
          expect(saved.ok()).toBe(true);
          await route.abort("connectionreset");
        },
      );
    };
    const replyLost = page
      .getByRole("heading", { name: /^Network error\./u })
      .first();

    await page.goto("/time", { waitUntil: "commit" });
    const main = page.getByRole("main");
    const suggestion = (matterName: string) =>
      main
        .getByRole("listitem")
        .filter({ hasText: matterName })
        .filter({ has: page.getByRole("button", { name: /^Dismiss/u }) });
    await expect(suggestion(lease.name)).toContainText(LEASE_WORK, ready);
    await expect(suggestion(deposit.name)).toContainText(DEPOSIT_WORK);

    await suggestion(lease.name)
      .getByRole("button", { name: /^Edit/u })
      .click(ready);
    const dialog = page.getByRole("dialog", {
      name: "Suggested from your activity",
      exact: true,
    });
    await dialog.getByRole("spinbutton", { name: "Hours" }).fill("1", ready);
    await dialog.getByRole("spinbutton", { name: "Minutes" }).fill("30");
    await dialog
      .getByRole("textbox", { name: "Description", exact: true })
      .fill(NARRATIVE);
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    await loseFirstReply(
      `/v1/time-entries/${lease.id}/suggestions/decisions`,
      "POST",
    );
    await save.click(ready);
    await expect(replyLost).toBeVisible(ready);
    await save.click(ready);
    await expect(dialog).toBeHidden(ready);
    await expect(suggestion(lease.name)).toHaveCount(0, ready);

    await suggestion(deposit.name)
      .getByRole("button", { name: /^Dismiss/u })
      .click(ready);
    await expect(suggestion(deposit.name)).toHaveCount(0, ready);

    await page.reload({ waitUntil: "commit" });
    const recorded = main.getByRole("listitem").filter({ hasText: NARRATIVE });
    await expect(recorded).toHaveCount(1, ready);
    await expect(recorded, "the corrected time is recorded").toContainText(
      "1 hr 30 min",
    );
    await expect(suggestion(lease.name)).toHaveCount(0);
    await expect(suggestion(deposit.name)).toHaveCount(0);
    expect(
      await suggestedMatters(),
      "work that is recorded or dismissed is not suggested again",
    ).toEqual([]);
    const { items: entries } = await apiGet<
      ApiOk<"v1/time-entries/:workspaceId", "get">
    >(request, `/time-entries/${lease.id}`);
    expect(entries, "the repeated save is one entry").toHaveLength(1);
    const { id: entryId } =
      entries.at(0) ?? panic("The accepted time is not recorded");
    const entry = await apiGet<
      ApiOk<"v1/time-entries/:workspaceId/:id", "get">
    >(request, `/time-entries/${lease.id}/${entryId}`);
    expect(entry).toMatchObject({
      dateWorked: today,
      durationMinutes: MINUTES,
      narrative: NARRATIVE,
    });

    const expenses = async () =>
      (
        await apiGet<ApiOk<"v1/expenses/:workspaceId", "get">>(
          request,
          `/expenses/${lease.id}`,
        )
      ).items;
    await page.goto(`/workspaces/${lease.id}/expenses`, {
      waitUntil: "commit",
    });
    await expect(main.getByText("No expenses for this period")).toBeVisible(
      ready,
    );
    await main
      .getByRole("button", { name: "Add entry", exact: true })
      .click(ready);
    const form = page.getByRole("dialog", { name: "Add entry", exact: true });
    await form.getByRole("combobox", { name: "Matter" }).click(ready);
    await page
      .getByRole("option", { name: LEASE_WORK, exact: true })
      .click(ready);
    await form.getByRole("textbox", { name: "Amount" }).fill("45.50");
    await form.getByRole("textbox", { name: "Currency" }).fill("EUR");
    await form
      .getByRole("textbox", { name: "Description", exact: true })
      .fill(COURIER);
    const saveExpense = form.getByRole("button", { name: "Save", exact: true });
    await loseFirstReply(`/v1/expenses/${lease.id}`, "PUT");
    await saveExpense.click(ready);
    await expect(replyLost).toBeVisible(ready);
    await saveExpense.click(ready);
    await expect(form).toBeHidden(ready);
    await expect(main.getByText(COURIER, { exact: true })).toHaveCount(
      1,
      ready,
    );
    await expect(main.getByText("Total: €45.50", { exact: true })).toBeVisible(
      ready,
    );
    expect(await expenses(), "the repeated expense is one").toHaveLength(1);

    await main.getByRole("button", { name: "Edit", exact: true }).click(ready);
    const edit = page.getByRole("dialog", { name: "Edit entry", exact: true });
    await edit.getByRole("textbox", { name: "Amount" }).fill("54.50", ready);
    await edit.getByRole("button", { name: "Save", exact: true }).click(ready);
    await expect(edit).toBeHidden(ready);
    await page.reload({ waitUntil: "commit" });
    await expect(main.getByText("Total: €54.50", { exact: true })).toBeVisible(
      ready,
    );
    expect(
      (await expenses()).map(({ amount, currency, description }) => ({
        amount,
        currency,
        description,
      })),
    ).toEqual([{ amount: CORRECTED, currency: "EUR", description: COURIER }]);

    await page.goto("/time", { waitUntil: "commit" });
    await page
      .getByRole("link", { name: "Team time report", exact: true })
      .click(ready);
    await page.getByRole("tab", { name: "Matters", exact: true }).click(ready);
    const reported = page.getByRole("row").filter({ hasText: lease.name });
    await expect(reported).toContainText("1 hr 30 min", ready);
    await expect(
      page.getByRole("row").filter({ hasText: deposit.name }),
      "a dismissed suggestion is no recorded time",
    ).toHaveCount(0);
    await page.reload({ waitUntil: "commit" });
    await expect(reported).toContainText("1 hr 30 min", ready);
    await page
      .getByRole("main")
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .getByRole("menuitem", { name: "Export CSV", exact: true })
        .click(ready),
    ]);
    const exported = await readFile(await download.path(), "utf-8");
    expect(
      exported.split("\r\n").filter((line) => line.includes(lease.name)),
      "the exported table states the matter once, in hours",
    ).toEqual([expect.stringMatching(/,"1\.5"$/u)]);

    const report = await apiGet<ApiOk<"v1/time-entries/report", "get">>(
      request,
      `/time-entries/report?${new URLSearchParams({
        from: today,
        to: today,
        groupBy: "matter",
        bucket: "day",
      })}`,
    );
    expect(
      report.rows.map(({ rowId, bucket, minutes }) => ({
        rowId,
        bucket,
        minutes,
      })),
    ).toEqual([{ rowId: lease.id, bucket: today, minutes: MINUTES }]);
  },
);
