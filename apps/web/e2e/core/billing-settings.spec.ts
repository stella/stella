import type { Page } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createBilledClient,
  createBilledMatter,
  createSeller,
  pressNext,
} from "../helpers/billing";
import { printedText, withoutSpaces } from "../helpers/invoice-files";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;
type Settings = ApiOk<"v1/organization-settings", "get">;
type VatRates = ApiOk<"v1/vat-rates", "get">;
type NumberSeries = ApiOk<"v1/number-series", "get">;
type SellerProfiles = ApiOk<"v1/seller-profiles", "get">;

const BRANCH = "Lipka a Vrána, advokátní kancelář, s.r.o.";
const SERIES = "Litigation invoices";
const NARRATIVE = "Answered the statement of defence";
// Half an hour at 3,600.00, 21 % VAT on it, and both together, as a Czech
// seller's invoice writes them.
const WRITTEN_AMOUNTS = ["1 800,00 Kč", "378,00 Kč", "2 178,00 Kč"];
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80"><rect width="240" height="80" fill="#1d4ed8"/><circle cx="40" cy="40" r="24" fill="#ffffff"/></svg>`;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/**
 * Stores the first create sent to `path` and drops its reply. Every create's
 * request key is collected, so a repeated save can be told from a new one.
 */
const loseFirstReply = async (page: Page, path: string) => {
  const keys: (string | undefined)[] = [];
  await page.route(
    ({ pathname }) => pathname.replace(/\/$/u, "") === path,
    async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length > 1) {
        await route.fallback();
        return;
      }
      const committed = await route.fetch(ready);
      expect(committed.ok()).toBe(true);
      await route.abort("connectionreset");
    },
  );
  return keys;
};

const expectOneKey = (keys: readonly (string | undefined)[]) => {
  expect(keys).toHaveLength(2);
  expect(keys.at(0), "a create carries its request key").toBeTruthy();
  expect(keys.at(1)).toBe(keys.at(0));
};

test(
  "a team's VAT rate, numbering, seller and time policy all show on its next invoice",
  { tag: CORE_WORKFLOW.billingSettings },
  async ({ page, request }) => {
    await apiPut(
      request,
      "/organization-settings/feature-enrolments/time-billing",
      {},
    );
    await apiPost(request, "/organization-settings", {
      timeZone: BILLING_TIME_ZONE,
    });
    const first = await createSeller(request);
    await apiPost(request, "/seller-profiles", {
      legalName: BRANCH,
      registerEntry: "C 418203 vedená u Krajského soudu v Brně",
      registrationId: "27184930",
      vatId: "CZ27184930",
      vatPayer: true,
      addressLine1: "Údolní 11",
      city: "Brno",
      postalCode: "602 00",
      country: "CZ",
      defaultCurrency: BILLING_CURRENCY,
    });
    await apiPost(request, "/number-series", {
      documentType: "invoice",
      name: "General invoices",
      pattern: "{YYYY}-{SEQ}",
      padding: 4,
    });
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "contract-dispute",
      clientId: client.id,
    });
    const today = Temporal.Now.plainDateISO(BILLING_TIME_ZONE);
    const item = (text: string) =>
      page.getByRole("listitem").filter({ hasText: text });

    await page.goto("/settings/organization/billing", { waitUntil: "commit" });
    await page.getByRole("combobox", { name: "Round time up to" }).click(ready);
    await page
      .getByRole("option", { name: "15 min", exact: true })
      .click(ready);
    await page
      .getByRole("button", { name: "Save changes", exact: true })
      .click(ready);
    await expect
      .poll(
        async () =>
          (await apiGet<Settings>(request, "/organization-settings"))
            .timeMinimumUnitMinutes,
        ready,
      )
      .toBe(15);

    // The rate is saved through the real endpoint; only its first reply is
    // dropped.
    const rateKeys = await loseFirstReply(page, "/v1/vat-rates");
    await page
      .getByRole("button", { name: "Add VAT rate", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Add VAT rate", exact: true })
      .click(ready);
    const rate = page.getByRole("dialog", { name: "Add VAT rate" });
    await rate.getByRole("textbox", { name: "Rate code" }).fill("standard");
    await rate
      .getByRole("textbox", { name: "Rate label" })
      .fill("Standard rate");
    await rate.getByRole("textbox", { name: "VAT percentage" }).fill("21");
    const saveRate = rate.getByRole("button", { name: "Save", exact: true });
    await saveRate.click(ready);
    await expect(
      rate.getByRole("alert").first(),
      "the person hears that the reply is missing",
    ).toBeVisible(ready);
    await saveRate.click(ready);
    await expect(rate).toBeHidden(ready);
    expectOneKey(rateKeys);
    await expect(item("Standard rate")).toContainText("21%", ready);
    expect(
      (await apiGet<VatRates>(request, "/vat-rates")).items.map(
        ({ code, rateBps }) => ({
          code,
          rateBps,
        }),
      ),
      "the repeated VAT rate is stored once",
    ).toEqual([{ code: "standard", rateBps: 2100 }]);

    const seriesKeys = await loseFirstReply(page, "/v1/number-series");
    // Both old addresses lead to the setting itself.
    for (const address of [
      "/admin/number-series",
      "/settings/organization/number-series",
    ]) {
      await page.goto(address, { waitUntil: "commit" });
      await page.waitForURL(/\/settings\/organization\/billing#/u, ready);
    }
    await page
      .getByRole("button", { name: "Add number series", exact: true })
      .click(ready);
    const series = page.getByRole("dialog", { name: "Add number series" });
    await series.getByRole("textbox", { name: "Series name" }).fill(SERIES);
    await series
      .getByRole("textbox", { name: "Number template" })
      .fill("{YYYY}-LIT-{SEQ}");
    const saveSeries = series.getByRole("button", {
      name: "Save",
      exact: true,
    });
    await saveSeries.click(ready);
    await expect(
      series.getByRole("alert").first(),
      "the person hears that the series' reply is missing",
    ).toBeVisible(ready);
    await saveSeries.click(ready);
    await expect(series).toBeHidden(ready);
    expectOneKey(seriesKeys);
    await expect(item(SERIES), "the series is listed once").toHaveCount(
      1,
      ready,
    );
    expect(
      (await apiGet<NumberSeries>(request, "/number-series")).items.filter(
        ({ name }) => name === SERIES,
      ),
      "the repeated number series is stored once",
    ).toHaveLength(1);
    await item(SERIES)
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Make default series", exact: true })
      .click(ready);
    await expect(
      item(SERIES).getByText("Default series", { exact: true }),
    ).toBeVisible(ready);
    await item(SERIES)
      .getByRole("button", { name: "Next number", exact: true })
      .click(ready);
    await expect(item(SERIES).getByText(/^\d{4}-LIT-0001$/u)).toBeVisible(
      ready,
    );

    await page.goto("/settings/organization/billing", { waitUntil: "commit" });
    await expect(item(first.legalName)).toContainText("Default seller", ready);
    await item(BRANCH)
      .getByRole("button", { name: "Actions", exact: true })
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Make default", exact: true })
      .click(ready);
    await expect(item(BRANCH)).toContainText("Default seller", ready);
    await item(BRANCH)
      .getByRole("button", { name: BRANCH, exact: true })
      .click(ready);
    const seller = page.getByRole("dialog", { name: "Edit seller profile" });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      seller
        .getByRole("button", { name: "Upload logo", exact: true })
        .click(ready),
    ]);
    await chooser.setFiles({
      name: "logo.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from(LOGO),
    });
    await expect(
      seller.getByText(
        /^Logo set\. It prints at the top of this profile's invoices\./u,
      ),
    ).toBeVisible(ready);

    // Everything chosen is still there on a fresh page and for the server.
    await page.reload({ waitUntil: "commit" });
    await expect(item(BRANCH)).toContainText("Default seller", ready);
    await expect(item(first.legalName)).not.toContainText("Default seller");
    const { items: sellers } = await apiGet<SellerProfiles>(
      request,
      "/seller-profiles",
    );
    const branch =
      sellers.find(({ legalName }) => legalName === BRANCH) ??
      panic("The seller profile is gone");
    expect(
      sellers.filter(({ isDefault }) => isDefault).map(({ id }) => id),
    ).toEqual([branch.id]);
    expect(branch.logoFormat).not.toBeNull();
    expect(
      (await apiGet<NumberSeries>(request, "/number-series")).items
        .filter(({ isDefault }) => isDefault)
        .map(({ name }) => name),
    ).toEqual([SERIES]);

    // Twenty minutes of work are billed as two units of fifteen.
    const entry = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
      request,
      `/time-entries/${matter.id}`,
      {
        dateWorked: today.toString(),
        timezoneId: BILLING_TIME_ZONE,
        durationMinutes: 20,
        narrative: NARRATIVE,
      },
    );
    await apiPost(request, "/time-entries/approve", { ids: [entry.id] });
    await page.goto(`/workspaces/${matter.id}/invoices/new`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(NARRATIVE)).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Continue to details" })
      .click(ready);
    await pressNext(
      page.getByRole("button", { name: "Continue to issue" }),
      ready,
    );
    await expect(
      page.getByRole("heading", { name: /^\D*2,178\.00\D*$/u }),
      "the policy's unit, the hourly rate and the VAT rate make the total",
    ).toBeVisible(ready);
    await expect(
      page.getByText(/^Excl\. VAT \D*1,800\.00\D* · VAT \D*378\.00\D*$/u),
    ).toBeVisible(ready);
    await pressNext(
      page.getByRole("button", { name: "Issue invoice", exact: true }),
      ready,
    );
    await expect(
      page.getByRole("heading", { name: /^Invoice \d{4}-LIT-0001 issued$/u }),
    ).toBeVisible(ready);
    await page
      .getByRole("link", { name: "Open invoice", exact: true })
      .click(ready);
    await page.waitForURL(/\/invoices\/[0-9a-f-]{36}$/u, ready);
    const id =
      new URL(page.url()).pathname.split("/").at(-1) ??
      panic("The invoice has no address");
    const readInvoice = async () =>
      await apiGet<Invoice>(request, `/invoices/${matter.id}/${id}`);
    const { invoiceDate } = await readInvoice();
    const number = `${invoiceDate.slice(0, 4)}-LIT-0001`;
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: number, exact: true }),
    ).toBeVisible(ready);
    const [download] = await Promise.all([
      page.waitForEvent("download", ready),
      page
        .getByRole("button", { name: "Download PDF", exact: true })
        .click(ready),
    ]);
    expect(await download.failure()).toBeNull();
    const pdf = await readFile(await download.path());
    const printed = printedText(pdf);
    for (const stated of [
      number,
      BRANCH,
      client.displayName,
      NARRATIVE,
      ...WRITTEN_AMOUNTS,
    ]) {
      expect(printed).toContain(withoutSpaces(stated));
    }
    expect(printed).not.toContain(withoutSpaces(first.legalName));
    expect(pdf.toString("latin1"), "the PDF carries the logo").toMatch(
      /\/Subtype\s*\/Image/u,
    );

    const issued = await readInvoice();
    expect(issued).toMatchObject({
      status: "finalized",
      invoiceNumber: number,
      sellerProfileId: branch.id,
      currency: BILLING_CURRENCY,
      netAmount: 180_000,
      vatAmount: 37_800,
      totalAmount: 217_800,
    });
    expect(
      issued.lines.map(({ quantity, vatRateBps }) => ({
        hours: Number(quantity),
        vatRateBps,
      })),
    ).toEqual([{ hours: 0.5, vatRateBps: 2100 }]);
  },
);
