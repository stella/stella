import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import {
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  createSentInvoice,
  expectAmount,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

// 1.5 hours at 3,600.00 and 21 % VAT on it, in minor units.
const TOTAL = 653_400;
const PART = 200_000;
const REFERENCE = "Bank statement 11/204";

test(
  "a part payment is recorded once after a lost reply, voided and replaced by the full amount",
  { tag: CORE_WORKFLOW.invoicePayment },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "licence-agreement",
      clientId: client.id,
    });
    const issueFor = async (narrative: string) => {
      const entry = await createApprovedTime(request, matter.id, {
        narrative,
        durationMinutes: 90,
      });
      return await createSentInvoice(request, matter.id, [entry.id]);
    };
    const { id } = await issueFor("Drafted the licence agreement");
    // The same client owes the same amount on a second invoice.
    const neighbour = await issueFor("Reviewed the escrow annex");
    const read = async (invoiceId = id) =>
      await apiGet<Invoice>(request, `/invoices/${matter.id}/${invoiceId}`);
    const neighbourBefore = await read(neighbour.id);
    expect(await read()).toMatchObject({
      status: "sent",
      totalAmount: TOTAL,
      paidAmount: 0,
      outstandingAmount: TOTAL,
      payments: [],
    });

    // Record through the real endpoint, then drop only the first reply.
    const payments = `/v1/invoices/${matter.id}/${id}/payments`;
    const sentKeys: (string | undefined)[] = [];
    await page.route(
      (url) => url.pathname.replace(/\/$/u, "") === payments,
      async (route) => {
        if (route.request().method() !== "POST") {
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
      },
    );

    await page.goto(`/workspaces/${matter.id}/invoices/${id}`, {
      waitUntil: "commit",
    });
    // The heading states what is owed, and of how much once part is paid. It
    // is also read behind the open form, which hides the page from a reader.
    const lead = (stated: string) =>
      page.getByRole("heading", {
        name: new RegExp(`^${stated.replaceAll("CZK ", "CZK\\s")}$`, "u"),
        includeHidden: true,
      });
    const paidSoFar = page.getByText(/^Paid CZK\s[\d,.]+$/u);
    const expectUnpaid = async () => {
      await expect(lead("Outstanding CZK 6,534.00")).toBeVisible(ready);
      await expect(paidSoFar).toHaveCount(0);
    };
    const expectPartlyPaid = async () => {
      await expect(
        lead("Outstanding CZK 4,534.00 of CZK 6,534.00"),
      ).toBeVisible(ready);
      await expect(paidSoFar).toHaveText(/2,000\.00$/u);
    };
    const expectPaid = async () => {
      // Nothing is owed any more, so the total leads.
      await expect(lead("CZK 6,534.00")).toBeVisible(ready);
      await expect(paidSoFar).toHaveText(/6,534\.00$/u);
    };
    await expectUnpaid();
    const record = page.getByRole("button", {
      name: "Record payment",
      exact: true,
    });
    const form = page.getByRole("dialog", { name: "Record payment" });
    const amount = form.getByRole("textbox", { name: "Amount (CZK)" });
    const save = form.getByRole("button", {
      name: "Record payment",
      exact: true,
    });

    await record.click(ready);
    await amount.fill("2,000.00");
    await form.getByRole("textbox", { name: "Reference" }).fill(REFERENCE);
    await save.click(ready);
    await expect(
      page
        .locator('[data-slot="toast-title"]')
        .filter({ hasText: "This payment may already be recorded." }),
    ).toBeVisible(ready);
    // The payment is on the page behind the form, which keeps what was typed.
    await expectPartlyPaid();
    await expectAmount(amount, PART);
    await save.click(ready);
    await expect(form).toBeHidden(ready);
    expect(sentKeys).toHaveLength(2);
    expect(sentKeys.at(0)).toBeTruthy();
    expect(sentKeys.at(1)).toBe(sentKeys.at(0));

    const partlyPaid = await read();
    expect(
      partlyPaid.payments,
      "the repeated payment is stored once",
    ).toHaveLength(1);
    expect(partlyPaid).toMatchObject({
      status: "sent",
      paidAmount: PART,
      outstandingAmount: TOTAL - PART,
    });
    expect(partlyPaid.payments.at(0)).toMatchObject({
      amount: PART,
      method: "bank_transfer",
      reference: REFERENCE,
      voidedAt: null,
    });
    // The invoice's term has passed, which is said before that part is paid.
    await expect(
      page.getByText("Payment overdue", { exact: true }),
    ).toBeVisible(ready);

    await page
      .getByRole("button", { name: "Void payment", exact: true })
      .click(ready);
    await page
      .getByRole("alertdialog", {
        name: /^Void the payment of \D*2,000\.00\D*\?$/u,
      })
      .getByRole("button", { name: "Void payment", exact: true })
      .click(ready);
    await expectUnpaid();
    const reopened = await read();
    expect(reopened).toMatchObject({
      status: "sent",
      paidAmount: 0,
      outstandingAmount: TOTAL,
    });
    expect(reopened.payments).toHaveLength(1);
    expect(reopened.payments.at(0)?.voidedAt).not.toBeNull();

    await record.click(ready);
    await amount.fill("6,534.00");
    await save.click(ready);
    await expect(form).toBeHidden(ready);
    await expectPaid();
    // A new payment, not a replay of the voided one.
    expect(sentKeys).toHaveLength(3);
    expect(sentKeys.at(2)).toBeTruthy();
    expect(sentKeys.at(2)).not.toBe(sentKeys.at(0));

    await page.reload({ waitUntil: "commit" });
    await expectPaid();
    await expect(
      page.getByRole("listitem").filter({ hasText: / · Voided/u }),
    ).toHaveText(/2,000\.00$/u);
    await expect(record).toHaveCount(0);
    const paid = await read();
    expect(paid).toMatchObject({
      status: "paid",
      totalAmount: TOTAL,
      paidAmount: TOTAL,
      outstandingAmount: 0,
    });
    // The voided payment stays on record beside the one that settled it.
    expect(
      paid.payments
        .map((payment) => ({
          amount: payment.amount,
          voided: payment.voidedAt !== null,
        }))
        .toSorted((left, right) => left.amount - right.amount),
    ).toEqual([
      { amount: PART, voided: true },
      { amount: TOTAL, voided: false },
    ]);
    expect(await read(neighbour.id)).toEqual(neighbourBefore);
  },
);
