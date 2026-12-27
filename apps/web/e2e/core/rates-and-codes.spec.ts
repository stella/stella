import type { Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createBilledClient,
  expectAmount,
  setUpBilling,
} from "../helpers/billing";
import { matterActions } from "../helpers/matter-page";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;
type RateCards = ApiOk<"v1/rate-cards", "get">;
type Codes = ApiOk<"v1/billing-codes/:workspaceId", "get">;
type Arrangement = ApiOk<"v1/rates/:workspaceId/arrangement", "get">;

const TEAM_CODE = { code: "A103", label: "Drafting" };
const MATTER_CODE = { code: "N100", label: "Negotiation" };
const CLIENT_CARD = "Agreed client rates";
const MATTER_TABLE = "Arbitration rates";
// An hour of the client's work, the matter's and its negotiation, in minor
// units.
const CLIENT_RATE = 300_000;
const MATTER_RATE = 400_000;
const NEGOTIATION_RATE = 500_000;
/** 20,000.00 in minor units. */
const CAP = 2_000_000;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const press = async (within: Locator, name: string) =>
  await within.getByRole("button", { name, exact: true }).click(ready);

const createCode = async (
  codes: Locator,
  { code, label }: { code: string; label: string },
) => {
  await codes.getByRole("tab", { name: "Activity", exact: true }).click(ready);
  await press(codes, "Create code");
  await codes.getByRole("textbox", { name: "Code", exact: true }).fill(code);
  await codes.getByRole("textbox", { name: "Label", exact: true }).fill(label);
  await press(codes, "Save");
  await expect(codes.getByText(label, { exact: true })).toBeVisible(ready);
};

test(
  "a client's rate card gives way to a matter's own rates and codes",
  { tag: CORE_WORKFLOW.ratesAndCodes },
  async ({ page, request }) => {
    await setUpBilling(request);
    const client = await createBilledClient(request);
    const matter = await apiPut<{ id: string }>(request, "/workspaces", {
      name: `arbitration-${randomUUID().slice(0, 8)}`,
      clientId: client.id,
    });
    const today = Temporal.Now.plainDateISO(BILLING_TIME_ZONE).toString();
    /** An hour worked today, and the rate the organization gave it. */
    const logHour = async (narrative: string, activityCode: string | null) => {
      const { id } = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
        request,
        `/time-entries/${matter.id}`,
        {
          dateWorked: today,
          timezoneId: BILLING_TIME_ZONE,
          durationMinutes: 60,
          narrative,
          activityCode,
        },
      );
      const read = async () =>
        await apiGet<TimeEntry>(request, `/time-entries/${matter.id}/${id}`);
      return { entry: await read(), read };
    };

    await page.goto("/settings/organization/billing", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: /^Team billing codes/u })
      .click(ready);
    await createCode(
      page.getByRole("dialog", { name: "Team billing codes" }),
      TEAM_CODE,
    );

    // The card is saved through the real endpoint; only its first reply is
    // dropped.
    const sentKeys: (string | undefined)[] = [];
    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === "/v1/rate-cards",
      async (route) => {
        if (route.request().method() !== "PUT") {
          await route.fallback();
          return;
        }
        sentKeys.push(route.request().headers()["idempotency-key"]);
        if (sentKeys.length > 1) {
          await route.fallback();
          return;
        }
        const committed = await route.fetch(ready);
        expect(committed.ok()).toBe(true);
        await route.abort("connectionreset");
        replyLost = true;
      },
    );
    await page.goto(`/contacts/${client.id}`, { waitUntil: "commit" });
    // The sidebar may list a matter with actions of its own.
    await page
      .getByRole("main")
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Rate card", exact: true })
      .click(ready);
    const cards = page.getByRole("dialog", { name: "Rate cards", exact: true });
    await press(cards, "Create rate card");
    const cardName = cards.getByRole("textbox", { name: "Name", exact: true });
    await cardName.fill(CLIENT_CARD);
    await cards
      .getByRole("textbox", { name: "Currency", exact: true })
      .fill(BILLING_CURRENCY);
    await press(cards, "Save");
    await expect.poll(() => replyLost, ready).toBe(true);
    await expect(
      page.getByRole("heading", { name: /^Network error\./u }),
      "the person hears that the reply is missing",
    ).toBeVisible(ready);
    await expect(cardName).toHaveValue(CLIENT_CARD);
    await press(cards, "Save");
    await expect(cardName).toHaveCount(0, ready);
    expect(sentKeys).toHaveLength(2);
    expect(sentKeys.at(0)).toBeTruthy();
    expect(sentKeys.at(1)).toBe(sentKeys.at(0));
    const clientCards = await apiGet<RateCards>(
      request,
      `/rate-cards?scope=client&clientId=${client.id}`,
    );
    expect(
      clientCards.items.map(({ name, isDefault }) => ({ name, isDefault })),
      "the repeated rate card is stored once",
    ).toEqual([{ name: CLIENT_CARD, isDefault: true }]);

    const openTable = async (list: Locator, name: string) => {
      await list
        .getByRole("button", { name: new RegExp(`^${name}`, "u") })
        .click(ready);
      return page.getByRole("dialog", { name, exact: true });
    };
    const addRate = async (table: Locator, amount: string, code?: string) => {
      await press(table, "Add rate");
      const rate = table.getByRole("textbox", { name: "Hourly rate (CZK)" });
      await rate.fill(amount);
      // A day long before the hours, whatever day the test ends on.
      const pickStart = table.getByRole("button", { name: /^Effective from/u });
      await pickStart.click(ready);
      const calendar = page.getByRole("dialog", { name: "Date picker" });
      await calendar
        .getByRole("button", { name: "Previous month", exact: true })
        .click(ready);
      const day = calendar.locator('[data-date$="-15"]');
      await day.click(ready);
      await expect(calendar).toBeHidden(ready);
      await expect(
        table.getByRole("textbox", { name: "Effective from" }),
      ).toBeFocused();
      await pickStart.click(ready);
      await expect(day).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");
      await expect(calendar).toBeHidden(ready);
      if (code !== undefined) {
        await table
          .getByRole("combobox", { name: "Activity code" })
          .click(ready);
        await page
          .getByRole("option", { name: new RegExp(`^${code}: `, "u") })
          .click(ready);
      }
      await press(table, "Save");
      await expect(rate).toHaveCount(0, ready);
    };
    await addRate(await openTable(cards, CLIENT_CARD), "3,000.00");
    const early = await logHour("Read the arbitration clause", null);
    expect(early.entry).toMatchObject({
      rateAtEntry: CLIENT_RATE,
      currency: BILLING_CURRENCY,
    });

    const openTimesheet = async (action: string) => {
      await page.goto(`/workspaces/${matter.id}/timesheets`, {
        waitUntil: "commit",
      });
      await matterActions(page).click(ready);
      await page
        .getByRole("menuitem", { name: action, exact: true })
        .click(ready);
    };
    await openTimesheet("Manage codes");
    const codes = page.getByRole("dialog", {
      name: "Manage codes",
      exact: true,
    });
    await createCode(codes, MATTER_CODE);
    // The team's code is offered in the matter, which cannot delete it.
    await expect(codes.getByText(TEAM_CODE.label, { exact: true })).toBeVisible(
      ready,
    );
    await expect(
      codes.getByRole("button", { name: "Delete code", exact: true }),
    ).toHaveCount(1);
    const { items: offered } = await apiGet<Codes>(
      request,
      `/billing-codes/${matter.id}?type=activity`,
    );
    expect(offered.map(({ code, scope }) => ({ code, scope }))).toEqual([
      { code: TEAM_CODE.code, scope: "organization" },
      { code: MATTER_CODE.code, scope: "matter" },
    ]);

    await openTimesheet("Rates");
    const tables = page.getByRole("dialog", {
      name: "Rate tables",
      exact: true,
    });
    await expect(
      tables.getByText(
        `This matter has no rate table of its own. Its time is priced from the client's rate card (${CLIENT_CARD}).`,
        { exact: true },
      ),
    ).toBeVisible(ready);
    const cap = tables.getByRole("textbox", { name: "Amount cap" });
    await press(tables, "Billing arrangement");
    await tables
      .getByRole("textbox", { name: "Currency", exact: true })
      .fill(BILLING_CURRENCY);
    await cap.fill("20,000.00");
    await tables
      .getByRole("textbox", { name: "Alert threshold (%)" })
      .fill("75");
    await press(tables, "Save");
    const arrangement = async () =>
      (await apiGet<Arrangement>(request, `/rates/${matter.id}/arrangement`))
        .arrangement;
    const agreed = {
      mode: "hourly",
      currency: BILLING_CURRENCY,
      capAmount: CAP,
      alertThresholdBps: 7500,
    };
    await expect.poll(arrangement, ready).toMatchObject(agreed);
    await press(tables, "Billing arrangement");
    await expect(cap).toBeHidden(ready);

    await press(tables, "Create rate table");
    const tableName = tables.getByRole("textbox", {
      name: "Name",
      exact: true,
    });
    await tableName.fill(MATTER_TABLE);
    await tables
      .getByRole("textbox", { name: "Currency", exact: true })
      .fill(BILLING_CURRENCY);
    await press(tables, "Save");
    await expect(tableName).toHaveCount(0, ready);
    const table = await openTable(tables, MATTER_TABLE);
    await addRate(table, "4,000.00");
    await addRate(table, "5,000.00", MATTER_CODE.code);
    await expect(table.getByText(/4,000\.00\/hr/u)).toBeVisible(ready);
    await expect(table.getByText(/5,000\.00\/hr/u)).toBeVisible(ready);

    const plain = await logHour("Drafted the statement of claim", null);
    expect(
      plain.entry.rateAtEntry,
      "the matter's own table prices its time",
    ).toBe(MATTER_RATE);
    const negotiation = await logHour(
      "Negotiated the timetable",
      MATTER_CODE.code,
    );
    expect(negotiation.entry).toMatchObject({
      activityCode: MATTER_CODE.code,
      rateAtEntry: NEGOTIATION_RATE,
    });

    // The innermost element that holds the special rate and its button.
    await press(
      table
        .locator("div")
        .filter({ hasText: MATTER_CODE.label })
        .filter({
          has: page.getByRole("button", { name: "Delete rate", exact: true }),
        })
        .last(),
      "Delete rate",
    );
    await press(page.getByRole("alertdialog"), "Delete rate");
    await expect(table.getByText(/5,000\.00\/hr/u)).toHaveCount(0, ready);
    await expect(table.getByText(/4,000\.00\/hr/u)).toBeVisible();

    await openTimesheet("Rates");
    await press(tables, "Billing arrangement");
    await expectAmount(cap, CAP, ready);
    await expect(
      (await openTable(tables, MATTER_TABLE)).getByText(/\/hr$/u),
    ).toHaveText(/4,000\.00\/hr$/u, ready);
    expect(await arrangement()).toMatchObject(agreed);
    const late = await logHour("Closed the timetable", MATTER_CODE.code);
    expect(late.entry.rateAtEntry).toBe(MATTER_RATE);
    // Rates changed later leave recorded time as it was.
    for (const { entry, read } of [early, plain, negotiation]) {
      expect(await read()).toEqual(entry);
    }
  },
);
