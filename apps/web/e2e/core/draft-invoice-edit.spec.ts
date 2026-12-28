import { panic } from "better-result";
import { randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPut } from "../helpers/api";
import {
  BILLING_CURRENCY,
  BILLING_TIME_ZONE,
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  expectAmount,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import { expectUnknown } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;
type TimeEntry = ApiOk<"v1/time-entries/:workspaceId/:id", "get">;

const DRAFTING = "Drafted the supply agreement";
const AGREED_DRAFTING = "Drafted and agreed the supply agreement";
const REVIEW = "Reviewed the purchase orders";
/** 4,000.00 an hour, in minor units. */
const AGREED_RATE = 400_000;

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

test(
  "a draft invoice is corrected line by line and leaves the recorded time alone",
  { tag: CORE_WORKFLOW.draftInvoiceEdit },
  async ({ colleague, page, request }) => {
    await setUpBilling(request);
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "supply-agreement",
      clientId: client.id,
    });
    const drafting = await createApprovedTime(request, matter.id, {
      narrative: DRAFTING,
      durationMinutes: 90,
    });
    const review = await createApprovedTime(request, matter.id, {
      narrative: REVIEW,
      durationMinutes: 60,
    });
    const { id } = await apiPut<ApiOk<"v1/invoices/:workspaceId", "put">>(
      request,
      `/invoices/${matter.id}`,
      {
        invoiceDate: Temporal.Now.plainDateISO(BILLING_TIME_ZONE)
          .subtract({ months: 1 })
          .with({ day: 15 })
          .toString(),
        currency: BILLING_CURRENCY,
        timeEntryIds: [drafting.id, review.id],
      },
    );
    const invoicePath = `/invoices/${matter.id}/${id}`;
    const read = async () => await apiGet<Invoice>(request, invoicePath);
    const readTime = async (entryId: string) =>
      await apiGet<TimeEntry>(request, `/time-entries/${matter.id}/${entryId}`);
    const draft = await read();
    // 2.5 hours at 3,600.00, and 21 % VAT on them.
    expect(draft).toMatchObject({
      status: "draft",
      currency: BILLING_CURRENCY,
      totalAmount: 1_089_000,
    });
    const lineId = (description: string) =>
      draft.lines.find((line) => line.description === description)?.id ??
      panic("The draft misses a line");
    const draftingLine = lineId(DRAFTING);

    await page.goto(`/workspaces/${matter.id}/invoices`, {
      waitUntil: "commit",
    });
    const listed = page.getByRole("row").filter({ hasText: "10,890.00" });
    await listed.click(ready);
    await page.waitForURL(`**/invoices/${id}`, ready);

    // A line is named after the description it was saved with.
    const editor = (line: string) =>
      page.getByRole("form", { name: line, exact: true });
    const field = (line: string, name: string) =>
      editor(line).getByRole("textbox", { name, exact: true });
    const press = async (line: string, name: string) =>
      await editor(line)
        .getByRole("button", { name, exact: true })
        .click(ready);
    await expect(field(DRAFTING, "Description")).toHaveValue(DRAFTING, ready);
    await expect(field(REVIEW, "Description")).toHaveValue(REVIEW);

    // The correction is saved, and only its reply is lost.
    const isLine = (url: URL) =>
      url.pathname.replace(/\/$/u, "") ===
      `/v1${invoicePath}/lines/${draftingLine}`;
    await page.route(isLine, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.fallback();
        return;
      }
      const committed = await route.fetch(ready);
      expect(committed.ok()).toBe(true);
      await route.abort("connectionreset");
    });
    await field(DRAFTING, "Description").fill(AGREED_DRAFTING);
    await field(DRAFTING, "Rate").fill("4,000.00");
    await press(DRAFTING, "Save");
    await expect(
      page.getByText(
        /^Edited · recorded: Drafted the supply agreement, 1\.5 × \D*3,600\.00/u,
      ),
      "the saved line appears after the lost reply",
    ).toBeVisible(ready);
    await expect(field(AGREED_DRAFTING, "Description")).toHaveValue(
      AGREED_DRAFTING,
    );
    await page.unroute(isLine);
    const corrected = await read();
    expect(corrected.lines).toHaveLength(2);
    expect(
      corrected.lines.find((line) => line.id === draftingLine),
    ).toMatchObject({
      description: AGREED_DRAFTING,
      unitPrice: AGREED_RATE,
      netAmount: 600_000,
    });
    // 6,000.00 and 3,600.00 net, and 21 % VAT on them.
    expect(corrected.totalAmount).toBe(1_161_600);

    // The client keeps the usual rate, but two hours are billed.
    await press(AGREED_DRAFTING, "Reset to recorded");
    await expect(field(DRAFTING, "Description")).toHaveValue(DRAFTING, ready);
    await expect(page.getByText(/^Edited · recorded:/u)).toHaveCount(0);
    await field(DRAFTING, "Quantity").fill("2");
    await press(DRAFTING, "Save");
    await expect(page.getByText(/^Edited · recorded:/u)).toBeVisible(ready);

    await press(REVIEW, "Remove");
    const confirmation = page.getByRole("alertdialog", {
      name: `Remove "${REVIEW}" from the invoice?`,
    });
    await expect(
      confirmation.getByText(
        "The recorded time or expense stays and can be billed again. Changes made to this line are lost.",
      ),
    ).toBeVisible(ready);
    await confirmation
      .getByRole("button", { name: "Remove line", exact: true })
      .click(ready);
    await expect(confirmation).toBeHidden(ready);

    const expectFinalDraft = async () => {
      const final = await read();
      // Two hours at 3,600.00, and 21 % VAT on them.
      expect(final, "the draft bills only what was kept").toMatchObject({
        status: "draft",
        currency: BILLING_CURRENCY,
        netAmount: 720_000,
        vatAmount: 151_200,
        totalAmount: 871_200,
      });
      expect(final.lines).toHaveLength(1);
      expect(final.lines.at(0)).toMatchObject({
        id: draftingLine,
        description: DRAFTING,
        unitPrice: HOURLY_RATE,
      });
    };
    await expectFinalDraft();
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText("8,712.00").first()).toBeVisible(ready);
    await expect(field(DRAFTING, "Description")).toHaveValue(DRAFTING, ready);
    await expectAmount(field(DRAFTING, "Quantity"), 200, ready);
    await expect(
      page.getByRole("textbox", { name: "Quantity", exact: true }),
    ).toHaveCount(1);

    await page.goto(`/workspaces/${matter.id}/invoices`, {
      waitUntil: "commit",
    });
    await expect(
      page.getByRole("row").filter({ hasText: "CZK 8,712.00" }),
      "the list shows the corrected draft",
    ).toHaveCount(1, ready);
    await expect(listed).toHaveCount(0);

    // The hours a colleague recorded are not the invoice's to change.
    expect(await readTime(drafting.id)).toMatchObject({
      narrative: DRAFTING,
      durationMinutes: 90,
      status: "billed",
    });
    expect(
      await readTime(review.id),
      "the removed time can be billed again",
    ).toMatchObject({
      narrative: REVIEW,
      durationMinutes: 60,
      status: "approved",
    });
    await page.goto(`/workspaces/${matter.id}/invoices/new`, {
      waitUntil: "commit",
    });
    await expect(page.getByText(REVIEW)).toBeVisible(ready);
    await expect(page.getByText(DRAFTING)).toHaveCount(0);
    // A colleague outside the matter cannot issue its draft.
    await expectUnknown({
      api: colleague.api,
      hidden: { matter: matter.id, invoice: id },
      missing: { matter: randomUUID(), invoice: randomUUID() },
      status: 404,
      calls: ({ matter: matterId, invoice }) => [
        {
          method: "POST",
          path: `/invoices/${matterId}/${invoice}/transition`,
          data: { action: "finalize" },
        },
      ],
    });
    await expectFinalDraft();
  },
);
