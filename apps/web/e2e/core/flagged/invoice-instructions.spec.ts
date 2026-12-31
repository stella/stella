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
    const method = page.getByRole("group", { name: "Payment method" });
    await expect(method).toHaveAccessibleDescription(
      "The invoice uses the seller’s saved payment details. You can’t change the method after saving. Cash and card in XML",
      ready,
    );
    await expect(button("Not specified")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const viewport = page.viewportSize() ?? panic("Missing invoice viewport");
    await page.setViewportSize({ width: 320, height: 640 });
    await method.scrollIntoViewIfNeeded();
    await expect
      .poll(
        async () =>
          await method.evaluate(
            (group) =>
              [...group.querySelectorAll("button")].filter((item) => {
                const box = item.getBoundingClientRect();
                const target = document.elementFromPoint(
                  box.left + box.width / 2,
                  box.top + box.height / 2,
                );
                return item.contains(target);
              }).length,
          ),
      )
      .toBe(3);
    await page.setViewportSize(viewport);
    const formats = button("Cash and card in XML");
    await formats.press("Enter", ready);
    const formatList = page.getByRole("dialog", {
      name: "Cash and card in XML",
    });
    await expect(formatList).toContainText(
      "invoice number and any separate reference",
      ready,
    );
    await expect(formatList).toContainText("These exports are unavailable.");
    await expect(formatList).toContainText("ABRA Flexi needs a matching entry");
    await expect(formatList).toContainText("Slovak Peppol");
    await expect(formatList).toContainText("PDFs and spreadsheets");
    await page.keyboard.press("Escape");
    await expect(formats).toBeFocused();
    await button("Cash").click(ready);
    await expect(button("Cash")).toHaveAttribute("aria-pressed", "true");
    await expect(method).toHaveAccessibleDescription(
      /bank details.*QR code.*Cash and card in XML/u,
    );
    await expect(button("Issue invoice")).toHaveCount(0);
    await pressNext(button("Save as draft"), ready);
    await expect(
      page.getByRole("heading", { name: "Draft invoice saved" }),
    ).toBeVisible(ready);

    await expect(page.getByText("Cash", { exact: true })).toBeVisible();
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
    await expect(page.getByText("Cash", { exact: true })).toBeVisible(ready);
    await button("Issue invoice").click(ready);
    const review = page.getByRole("alertdialog", { name: "Cash" });
    await expect(review).toBeVisible(ready);
    await expect(review).toContainText("no bank details or payment QR code");
    await expect(review).toContainText("Issuing it won’t record a payment.");
    const limits = review.getByRole("button", {
      name: "Unavailable XML formats",
    });
    await limits.press("Enter", ready);
    await expect(formatList).toContainText("ABRA Flexi", ready);
    await expect(formatList).toContainText("Slovak Peppol");
    await page.keyboard.press("Escape");
    await expect(formatList).toBeHidden();
    await expect(limits).toBeFocused();
    await expect(review).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(review).toBeHidden();
    await expect(button("Issue invoice")).toBeFocused();
    await button("Issue invoice").press("Enter", ready);
    await expect(review).toBeVisible(ready);
    await expect(review.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(review).toBeHidden();
    await expect(button("Issue invoice")).toBeFocused();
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
