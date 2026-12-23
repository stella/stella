import { panic } from "better-result";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiWrite } from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createBilledClient,
  createBilledMatter,
  createIncompleteSeller,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const NARRATIVE = "Negotiated the supply agreement";
const PAYMENT_TERM_DAYS = 14;
// 1.5 hours at 3,600.00, and 21 % VAT on it, in minor units.
const NET = 540_000;
const VAT = 113_400;
const TOTAL = 653_400;

test(
  "approved time becomes one issued invoice after a refusal and a lost reply",
  { tag: CORE_WORKFLOW.invoiceIssue },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    const seller = await createIncompleteSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "supply-agreement",
      clientId: client.id,
    });
    // Before the 15th of last month, which the invoice is dated below.
    const dateWorked = Temporal.Now.plainDateISO(BILLING_TIME_ZONE)
      .subtract({ months: 1 })
      .with({ day: 10 })
      .toString();
    const entry = await apiWrite(request, {
      method: "put",
      path: "v1/time-entries/:workspaceId",
      params: { workspaceId: matter.id },
      body: {
        dateWorked,
        timezoneId: BILLING_TIME_ZONE,
        durationMinutes: 90,
        narrative: NARRATIVE,
      },
    });
    await apiWrite(request, {
      method: "post",
      path: "v1/time-entries/approve",
      body: { ids: [entry.id] },
    });

    const compose = async () => {
      await page.goto(`/workspaces/${matter.id}/invoices/new`, {
        waitUntil: "commit",
      });
      await expect(page.getByText(NARRATIVE)).toBeVisible(ready);
      await page
        .getByRole("button", { name: "Continue to details" })
        .click(ready);
      // The only button named after a date opens the invoice date's calendar.
      await page
        .getByRole("button", { name: /^\D*\d{1,2}\D+\d{4}$/u })
        .click(ready);
      const calendar = page.getByRole("dialog", { name: "Date picker" });
      await calendar
        .getByRole("button", { name: "Previous month", exact: true })
        .click(ready);
      // The six weeks shown never hold a second 15th.
      const day = calendar.locator('[data-date$="-15"]');
      await day.click(ready);
      await expect(day).toHaveAttribute("aria-selected", "true");
      const invoiceDate =
        (await day.getAttribute("data-date")) ??
        panic("The calendar's day has no date");
      await page.keyboard.press("Escape");
      await expect(calendar).toBeHidden(ready);
      await page
        .getByRole("button", { name: "Continue to issue" })
        .click(ready);
      return invoiceDate;
    };
    const issue = page.getByRole("button", {
      name: "Issue invoice",
      exact: true,
    });
    const invoices = async () =>
      await apiGet<ApiOk<"v1/invoices/:workspaceId", "get">>(
        request,
        `/invoices/${matter.id}`,
      );

    // Issuing is refused with the reason and the way to its cure.
    await compose();
    const reason = page.getByRole("listitem").filter({
      hasText: "The seller profile has no register entry or bar registration.",
    });
    await expect(reason).toBeVisible(ready);
    await expect(issue).toBeDisabled();
    expect((await invoices()).items).toEqual([]);
    await reason
      .getByRole("link", { name: "Edit seller profile", exact: true })
      .click(ready);
    await page
      .getByRole("row")
      .filter({ hasText: seller.legalName })
      .getByRole("button", { name: "Edit", exact: true })
      .click(ready);
    const profile = page.getByRole("dialog", { name: "Edit seller profile" });
    await profile
      .getByRole("textbox", { name: "Register entry", exact: true })
      .fill("C 371204 vedená u Městského soudu v Praze");
    await profile
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(profile).toBeHidden(ready);

    const invoiceDate = await compose();
    const dueDate = Temporal.PlainDate.from(invoiceDate)
      .add({ days: PAYMENT_TERM_DAYS })
      .toString();
    // The first number of the organization's only series, in the invoice's year.
    const number = `${invoiceDate.slice(0, 4)}-0001`;
    await expect(
      page.getByText(
        /^Excl\. VAT \D*5,400\.00\D* · VAT \D*1,134\.00\D* · Total \D*6,534\.00/u,
      ),
    ).toBeVisible(ready);

    // Issue through the real endpoint, then drop only its reply. The page
    // must find the issued invoice itself, never issue it again.
    const transition = new RegExp(
      `/v1/invoices/${matter.id}/[^/]+/transition/?$`,
      "u",
    );
    const sent: string[] = [];
    page.on("request", (outgoing) => {
      if (transition.test(new URL(outgoing.url()).pathname)) {
        sent.push(outgoing.method());
      }
    });
    await page.route(
      (url) => transition.test(url.pathname),
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        const committed = await route.fetch(ready);
        expect(committed.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await expect(reason).toHaveCount(0);
    await issue.click(ready);
    await expect(
      page.getByRole("heading", { name: /^Invoice \S+ issued$/u }),
    ).toBeVisible(ready);
    // Nobody is told that an issued invoice could not be issued.
    await expect(
      page.getByText("The draft was saved but could not be issued."),
    ).toHaveCount(0);
    expect(sent.filter((method) => method === "POST")).toHaveLength(1);

    const { items } = await invoices();
    expect(items).toHaveLength(1);
    const { id } = items.at(0) ?? panic("The invoice was not saved");
    const read = async () =>
      await apiGet<Invoice>(request, `/invoices/${matter.id}/${id}`);
    const issued = await read();
    expect(issued).toMatchObject({
      status: "finalized",
      currency: BILLING_CURRENCY,
      buyerName: client.displayName,
      netAmount: NET,
      vatAmount: VAT,
      totalAmount: TOTAL,
      invoiceNumber: number,
      invoiceDate,
      dueDate,
    });
    await expect(
      page.getByRole("heading", {
        name: `Invoice ${number} issued`,
        exact: true,
      }),
    ).toBeVisible(ready);
    expect(
      issued.lines.map(({ description, quantity, unitPrice, vatRateBps }) => ({
        description,
        hours: Number(quantity),
        unitPrice,
        vatRateBps,
      })),
    ).toEqual([
      {
        description: NARRATIVE,
        hours: 1.5,
        unitPrice: HOURLY_RATE,
        vatRateBps: 2100,
      },
    ]);

    await page
      .getByRole("link", { name: "Open invoice", exact: true })
      .click(ready);
    await page.waitForURL(`**/invoices/${id}`, ready);
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("heading", {
        name: number,
        exact: true,
      }),
    ).toBeVisible(ready);
    await expect(page.getByText("6,534.00").first()).toBeVisible(ready);
    expect(await read()).toEqual(issued);
    const billed = await apiGet<
      ApiOk<"v1/time-entries/:workspaceId/:id", "get">
    >(request, `/time-entries/${matter.id}/${entry.id}`);
    expect(billed.status).toBe("billed");
  },
);
