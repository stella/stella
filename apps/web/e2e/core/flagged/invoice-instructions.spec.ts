import { panic } from "better-result";

import { apiGet } from "../../helpers/api";
import {
  BILLING_CURRENCY,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  pressNext,
  setUpBilling,
} from "../../helpers/billing";
import { test } from "../../helpers/own-organization-test";
import type { ApiOk } from "../../helpers/route-mock";
import { expect } from "../../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../../helpers/wait-budgets";
import { CORE_WORKFLOW } from "../workflows";

test(
  "a request for cash survives reopening the draft without recording a payment",
  { tag: CORE_WORKFLOW.invoiceInstructions },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "advice",
      clientId: client.id,
    });
    const narrative = "Reviewed the lease";
    await createApprovedTime(request, matter.id, {
      narrative,
      durationMinutes: 60,
    });
    await page.goto(`/workspaces/${matter.id}/invoices/new`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(narrative)).toBeVisible(ready);
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await button("Continue to details").click(ready);
    await pressNext(button("Continue to issue"), ready);
    const method = page.getByRole("combobox", { name: "Payment method" });
    await expect(method).toHaveAccessibleDescription(
      "Invoices requesting cash or card cannot be exported as e-invoice or accounting XML. PDF and spreadsheet exports remain available.",
      ready,
    );
    await method.click(ready);
    await page.getByRole("option", { name: "Cash", exact: true }).click(ready);
    await expect(button("Issue invoice")).toHaveCount(0);
    await pressNext(button("Save as draft"), ready);
    await expect(
      page.getByRole("heading", { name: "Draft invoice saved" }),
    ).toBeVisible(ready);

    const list = await apiGet<ApiOk<"v1/invoices/:workspaceId", "get">>(
      request,
      `/invoices/${matter.id}`,
    );
    expect(list.items).toHaveLength(1);
    const { id } = list.items.at(0) ?? panic("The draft was not saved");
    await page
      .getByRole("link", { name: "Open invoice", exact: true })
      .click(ready);
    await page.waitForURL(`**/invoices/${id}`, ready);
    await page.reload({ waitUntil: "commit" });
    await button("Finalize").click(ready);
    const review = page.getByRole("alertdialog", { name: "Cash" });
    await expect(review).toBeVisible(ready);
    await expect(review).toContainText(
      "Confirm the payment method saved on this draft.",
    );
    await expect(review).toContainText("XML export is unavailable.");
    await expect(review).toContainText("No payment is recorded.");
    const saved = await apiGet<
      ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">
    >(request, `/invoices/${matter.id}/${id}`);
    expect(saved).toMatchObject({
      status: "draft",
      currency: BILLING_CURRENCY,
      paymentInstruction: "cash",
      totalAmount: 435_600,
      paidAt: null,
      paidAmount: 0,
      payments: [],
    });
  },
);
