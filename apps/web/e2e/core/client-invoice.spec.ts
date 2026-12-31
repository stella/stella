import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  pressNext,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;
type Invoices = ApiOk<"v1/invoices/:workspaceId", "get">;
type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;

const LEASE_WORK = "Negotiated the lease of the warehouse";
const PERMIT_WORK = "Prepared the building permit file";
const LATER_WORK = "Collected the neighbours' statements";
// 1.5 and 1 hours at 3,600.00, with 21 % VAT, in minor units.
const LEASE_SHARE = 653_400;
const PERMIT_SHARE = 435_600;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test(
  "one invoice bills a client for two matters once, although the first reply is lost",
  { tag: CORE_WORKFLOW.clientInvoice },
  async ({ page, request }) => {
    await setUpBilling(request);
    await createSeller(request);
    const client = await createBilledClient(request);
    const lease = await createBilledMatter(request, {
      label: "warehouse-lease",
      clientId: client.id,
    });
    const permit = await createBilledMatter(request, {
      label: "building-permit",
      clientId: client.id,
    });
    const leaseTime = await createApprovedTime(request, lease.id, {
      narrative: LEASE_WORK,
      durationMinutes: 90,
    });
    const permitTime = await createApprovedTime(request, permit.id, {
      narrative: PERMIT_WORK,
      durationMinutes: 60,
    });
    const laterTime = await createApprovedTime(request, permit.id, {
      narrative: LATER_WORK,
      durationMinutes: 30,
    });
    const invoicesOf = async (matterId: string) =>
      (await apiGet<Invoices>(request, `/invoices/${matterId}`)).items;
    const statusOf = async (matterId: string, entryId: string) =>
      (await apiGet<TimeEntry>(request, `/time-entries/${matterId}/${entryId}`))
        .status;

    // The invoice is saved through the real endpoint; only its first reply is
    // dropped.
    const sentKeys: (string | undefined)[] = [];
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === `/v1/client-invoices/${client.id}`,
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
    await page
      .getByRole("button", { name: "Bill client", exact: true })
      .click(ready);
    const composer = page.getByRole("dialog", { name: "Bill client" });
    for (const matter of [lease, permit]) {
      await expect(
        composer.getByRole("heading", { name: matter.name, exact: true }),
      ).toBeVisible(ready);
    }
    const later = composer.getByRole("row").filter({ hasText: LATER_WORK });
    const include = later.getByRole("checkbox", {
      name: "Include on this invoice",
    });
    await expect(include).toBeChecked(ready);
    await include.click(ready);
    await expect(include).not.toBeChecked(ready);
    for (const subtotal of [
      /^Matter total incl\. VAT: \D*6,534\.00\D* · 60% of invoice$/u,
      /^Matter total incl\. VAT: \D*4,356\.00\D* · 40% of invoice$/u,
    ]) {
      await expect(composer.getByText(subtotal)).toBeVisible(ready);
    }
    await composer
      .getByRole("button", { name: "Continue to details" })
      .click(ready);
    await pressNext(
      composer.getByRole("button", { name: "Continue to issue" }),
      ready,
    );
    await expect(
      composer.getByRole("heading", { name: /^\D*10,890\.00\D*$/u }),
    ).toBeVisible(ready);
    await expect(
      composer.getByText(/^Excl\. VAT \D*9,000\.00\D* · VAT \D*1,890\.00\D*$/u),
    ).toBeVisible(ready);

    const issue = composer.getByRole("button", {
      name: "Issue invoice",
      exact: true,
    });
    await pressNext(issue, ready);
    await expect.poll(() => replyLost, ready).toBe(true);
    await expect(
      page.getByText(/^Network error\./u),
      "the person hears that the reply is missing",
    ).toBeVisible(ready);
    await pressNext(issue, ready);
    await expect.poll(() => sentKeys.length, ready).toBe(2);
    expect(sentKeys.at(0)).toBeTruthy();
    expect(
      sentKeys.at(1),
      "the repeated invoice is sent as the same request",
    ).toBe(sentKeys.at(0));
    await expect(
      composer.getByRole("heading", { name: /^Invoice \d{4}-0001 issued$/u }),
    ).toBeVisible(ready);

    // Both matters hold the same single invoice, each with its own share.
    const [leaseInvoices, permitInvoices] = await Promise.all([
      invoicesOf(lease.id),
      invoicesOf(permit.id),
    ]);
    expect(leaseInvoices).toHaveLength(1);
    expect(permitInvoices).toHaveLength(1);
    const { id, invoiceDate } =
      leaseInvoices.at(0) ?? panic("The invoice was not saved");
    const number = `${invoiceDate.slice(0, 4)}-0001`;
    const shared = {
      id,
      invoiceNumber: number,
      status: "finalized",
      currency: BILLING_CURRENCY,
      totalAmount: LEASE_SHARE + PERMIT_SHARE,
    };
    expect(leaseInvoices.at(0)).toMatchObject({
      ...shared,
      matterShare: LEASE_SHARE,
    });
    expect(permitInvoices.at(0)).toMatchObject({
      ...shared,
      matterShare: PERMIT_SHARE,
    });
    const readFrom = async (matterId: string) =>
      await apiGet<Invoice>(request, `/invoices/${matterId}/${id}`);
    const issued = await readFrom(lease.id);
    // 2.5 hours at 3,600.00, and 21 % VAT on them.
    expect(issued).toMatchObject({
      buyerName: client.displayName,
      currency: BILLING_CURRENCY,
      netAmount: 900_000,
      vatAmount: 189_000,
    });
    expect(
      issued.lines.map(({ description }) => description).toSorted(),
    ).toEqual([LEASE_WORK, PERMIT_WORK].toSorted());
    expect(await statusOf(lease.id, leaseTime.id)).toBe("billed");
    expect(await statusOf(permit.id, permitTime.id)).toBe("billed");
    // Work left out stays ready for the next invoice.
    expect(await statusOf(permit.id, laterTime.id)).toBe("approved");

    await composer
      .getByRole("link", { name: "Open invoice", exact: true })
      .click(ready);
    await page.waitForURL(`**/invoices/${id}`, ready);
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByRole("heading", { name: number, exact: true }),
    ).toBeVisible(ready);
    await expect(page.getByText("10,890.00").first()).toBeVisible(ready);
    await page.goto(`/workspaces/${permit.id}/invoices`, {
      waitUntil: "commit",
    });
    await expect(
      page.getByRole("row").filter({ hasText: number }),
    ).toContainText("4,356.00", ready);
    expect(await readFrom(lease.id)).toEqual(issued);
    expect(await readFrom(permit.id)).toMatchObject({
      status: "finalized",
      invoiceNumber: number,
      totalAmount: LEASE_SHARE + PERMIT_SHARE,
    });
  },
);
