import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createApprovedTime,
  expectAmount,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { e2eEnv } from "../helpers/env";
import { readOrganizationSession } from "../helpers/member-test";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { EXPECTS_DEV_RUNTIME } from "../helpers/runtime-mode";
import { newWatchedContext } from "../helpers/storm-watch-fixture";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

type RateLines = ApiOk<"v1/rate-cards/:rateTableId/entries", "get">;
type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;

const CARD = "Hourly rates";
/** 4,200.00 an hour, in minor units. */
const NEW_RATE = 420_000;
const NARRATIVE = "Negotiated the supply terms";

test(
  "a rate that starts today prices new time once and leaves earlier time as it was",
  { tag: CORE_WORKFLOW.rateApplies },
  async ({ browser, browserErrors, ownOrganization, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    const admin = await ownOrganization.addMember("colleague", "admin");
    expect((await readOrganizationSession(admin)).user.id).not.toBe(
      (await readOrganizationSession(request)).user.id,
    );
    await apiPut(
      admin,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );

    // The browsers run in this process's time zone and offer their own today.
    const today = Temporal.Now.plainDateISO(BILLING_TIME_ZONE).toString();
    const lastDay = Temporal.PlainDate.from(today)
      .subtract({ days: 1 })
      .toString();
    const card = await apiPut<ApiOk<"v1/rate-cards", "put">>(
      request,
      "/rate-cards",
      {
        owner: { scope: "organization" },
        name: CARD,
        currency: BILLING_CURRENCY,
        isDefault: true,
      },
    );
    await apiPut(request, `/rate-cards/${card.id}/entries`, {
      currency: BILLING_CURRENCY,
      hourlyRate: HOURLY_RATE,
      effectiveFrom: "2024-01-01",
      effectiveTo: lastDay,
    });
    // A matter without rates of its own is priced from the team's card.
    const matterName = `supply-contract-${randomUUID().slice(0, 8)}`;
    const matter = await apiPut<{ id: string }>(request, "/workspaces", {
      name: matterName,
    });
    const earlier = await createApprovedTime(request, matter.id, {
      narrative: "Reviewed the supply terms",
      durationMinutes: 60,
    });
    const readTime = async (id: string) =>
      await apiGet<TimeEntry>(request, `/time-entries/${matter.id}/${id}`);
    const earlierTime = await readTime(earlier.id);
    expect(earlierTime).toMatchObject({
      rateAtEntry: HOURLY_RATE,
      currency: BILLING_CURRENCY,
    });

    const cards = (editor: Page) =>
      editor.getByRole("dialog", { name: "Rate cards" });
    // An opened card names the dialog after itself.
    const openCard = (editor: Page) =>
      editor.getByRole("dialog", { name: CARD, exact: true });
    const rateField = (editor: Page) =>
      openCard(editor).getByRole("textbox", { name: "Hourly rate (CZK)" });
    const openRateForm = async (editor: Page) => {
      await editor.goto("/settings/organization/billing", {
        waitUntil: "commit",
      });
      await editor
        .getByRole("button", { name: "Manage rate cards", exact: true })
        .click(ready);
      await cards(editor)
        .getByRole("button", { name: new RegExp(`^${CARD}`, "u") })
        .click(ready);
      await openCard(editor)
        .getByRole("button", { name: "Add rate", exact: true })
        .click(ready);
      await expect(rateField(editor)).toBeVisible(ready);
    };
    const saveRate = async (editor: Page) =>
      await openCard(editor)
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);

    const adminContext = await newWatchedContext(browser, {
      baseURL: e2eEnv.webOrigin,
      storageState: await admin.storageState(),
    });
    const stopWatching = watchColleague(adminContext);
    const colleague = await adminContext.newPage();
    const detachErrors = browserErrors.trackPage(colleague);
    try {
      // Both have the card open before either saves.
      await openRateForm(page);
      await openRateForm(colleague);
      await rateField(page).fill("4,200.00");
      await rateField(colleague).fill("4,500.00");
      await saveRate(page);
      await expect(rateField(page)).toHaveCount(0, ready);
      await expect(openCard(page).getByText(/4,200\.00\/hr/u)).toBeVisible(
        ready,
      );

      browserErrors.expectCaptured(/Failed to load resource:.*400/u);
      if (EXPECTS_DEV_RUNTIME) {
        browserErrors.expectCaptured(
          /rate_entry_overlap|overlaps with an existing entry/u,
        );
      }
      const [refused] = await Promise.all([
        colleague.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            new URL(response.url()).pathname.replace(/\/$/u, "") ===
              `/v1/rate-cards/${card.id}/entries`,
          ready,
        ),
        saveRate(colleague),
      ]);
      expect(
        refused.status(),
        "a day already priced takes no second rate",
      ).toBe(400);
      // The second person is told, and keeps what they typed.
      await expect(
        colleague.locator('[data-slot="toast-title"]').first(),
      ).toBeVisible(ready);
      await expectAmount(rateField(colleague), 450_000);

      const lines = (
        await apiGet<RateLines>(request, `/rate-cards/${card.id}/entries`)
      ).items.map(({ hourlyRate, effectiveFrom, effectiveTo }) => ({
        hourlyRate,
        effectiveFrom,
        effectiveTo,
      }));
      expect(lines).toEqual([
        {
          hourlyRate: HOURLY_RATE,
          effectiveFrom: "2024-01-01",
          effectiveTo: lastDay,
        },
        { hourlyRate: NEW_RATE, effectiveFrom: today, effectiveTo: null },
      ]);

      await page.goto(`/workspaces/${matter.id}/timesheets`, {
        waitUntil: "commit",
      });
      await page
        .getByRole("button", { name: "Log time", exact: true })
        .first()
        .click(ready);
      const form = page.getByRole("dialog", { name: "Log time" });
      await form.getByRole("spinbutton", { name: "Hours" }).fill("1");
      await form
        .getByRole("textbox", { name: "Description", exact: true })
        .fill(NARRATIVE);
      await form
        .getByRole("button", { name: "Save", exact: true })
        .click(ready);
      await expect(form).toBeHidden(ready);

      await page.reload({ waitUntil: "commit" });
      await expect(page.getByText(NARRATIVE).first()).toBeVisible(ready);
      const { items } = await apiGet<
        ApiOk<"v1/time-entries/:workspaceId", "get">
      >(request, `/time-entries/${matter.id}`);
      expect(items).toHaveLength(2);
      const { id } =
        items.find((entry) => entry.id !== earlier.id) ??
        panic("The time was not saved");
      expect(await readTime(id)).toMatchObject({
        dateWorked: today,
        narrative: NARRATIVE,
        durationMinutes: 60,
        rateAtEntry: NEW_RATE,
        currency: BILLING_CURRENCY,
      });

      // Neither the time already recorded nor time added late for an earlier
      // day takes the new rate.
      expect(await readTime(earlier.id)).toEqual(earlierTime);
      const late = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
        request,
        `/time-entries/${matter.id}`,
        {
          dateWorked: lastDay,
          timezoneId: BILLING_TIME_ZONE,
          durationMinutes: 30,
          narrative: "Called the supplier about delivery dates",
        },
      );
      expect(await readTime(late.id)).toMatchObject({
        dateWorked: lastDay,
        rateAtEntry: HOURLY_RATE,
      });
    } finally {
      stopWatching();
      detachErrors();
      await adminContext.close();
    }
  },
);
