import { panic } from "better-result";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost } from "../helpers/api";
import {
  createApprovedTime,
  createBilledClient,
  createBilledMatter,
  createSeller,
  createSentInvoice,
  expectAmount,
  HOURLY_RATE,
  setUpBilling,
} from "../helpers/billing";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

type Invoice = ApiOk<"v1/invoices/:workspaceId/:invoiceId", "get">;

const NARRATIVE = "Represented the client at the hearing";
// In minor units, with 21 % VAT: 1.5 hours at 3,600.00 as first invoiced, and
// at the 3,000.00 the correction puts right.
const NET = 540_000;
const VAT = 113_400;
const TOTAL = 653_400;
const CORRECTED_RATE = 300_000;
const CORRECTED_NET = 450_000;
const CORRECTED_VAT = 94_500;
const CORRECTED_TOTAL = 544_500;

/** What an issued invoice states, whatever is recorded about it later. */
const statedOn = (invoice: Invoice) => ({
  number: invoice.invoiceNumber,
  invoiceDate: invoice.invoiceDate,
  dueDate: invoice.dueDate,
  taxableSupplyDate: invoice.taxableSupplyDate,
  buyerName: invoice.buyerName,
  currency: invoice.currency,
  net: invoice.netAmount,
  vat: invoice.vatAmount,
  total: invoice.totalAmount,
  // A credit note, a draft included, adds its link to the line it names and
  // uses up the net left to credit there. Neither changes what the line states.
  lines: invoice.lines.map(
    ({
      creditedById: _creditedById,
      unreservedLineNet: _unreservedLineNet,
      ...line
    }) => line,
  ),
  timeEntries: invoice.timeEntries,
  finalizedAt: invoice.finalizedAt,
  sentAt: invoice.sentAt,
});

const pricedLines = ({ lines }: Invoice) =>
  lines.map(({ description, quantity, unitPrice, vatRateBps }) => ({
    description,
    quantity: Number(quantity),
    unitPrice,
    vatRateBps,
  }));

test(
  "a sent invoice is corrected by a credit note and a new invoice, and its time is billed once",
  { tag: CORE_WORKFLOW.invoiceCorrection },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    await setUpBilling(request);
    await apiPost(request, "/number-series", {
      documentType: "credit_note",
      name: "Credit notes",
      pattern: "D{YYYY}-{SEQ}",
      padding: 4,
    });
    await createSeller(request);
    const client = await createBilledClient(request);
    const matter = await createBilledMatter(request, {
      label: "court-hearing",
      clientId: client.id,
    });
    const entry = await createApprovedTime(request, matter.id, {
      narrative: NARRATIVE,
      durationMinutes: 90,
    });
    const { id: originalId, invoiceDate } = await createSentInvoice(
      request,
      matter.id,
      [entry.id],
    );
    const year = invoiceDate.slice(0, 4);
    const originalNumber = `${year}-0001`;
    const read = async (invoiceId: string) =>
      await apiGet<Invoice>(request, `/invoices/${matter.id}/${invoiceId}`);
    const original = await read(originalId);
    expect(original).toMatchObject({
      status: "sent",
      invoiceNumber: originalNumber,
      netAmount: NET,
      vatAmount: VAT,
      totalAmount: TOTAL,
    });
    expect(pricedLines(original)).toEqual([
      {
        description: NARRATIVE,
        quantity: 1.5,
        unitPrice: HOURLY_RATE,
        vatRateBps: 2100,
      },
    ]);
    expect(original).toMatchObject({
      creditNotes: { type: "complete", rows: [] },
      lines: [{ creditedById: null, unreservedLineNet: null }],
    });

    const invoicePath = (invoiceId: string) =>
      `/workspaces/${matter.id}/invoices/${invoiceId}`;
    const numberHeading = (name: string) =>
      page.getByRole("heading", { name, exact: true });
    const finalize = page.getByRole("button", {
      name: "Finalize",
      exact: true,
    });

    await page.goto(invoicePath(originalId), { waitUntil: "commit" });
    // The sidebar lists the matter with actions of its own.
    const actions = page
      .getByRole("main")
      .getByRole("button", { name: "Actions", exact: true });
    const correct = page.getByRole("menuitem", {
      name: "Correct invoice",
      exact: true,
    });
    await actions.click(ready);
    await correct.click(ready);
    await page
      .getByRole("dialog", { name: `Correct invoice ${originalNumber}?` })
      .getByRole("button", { name: "Create credit note and new draft" })
      .click(ready);
    const correctsOriginal = page.getByRole("link", {
      name: `Corrects invoice ${originalNumber}`,
    });
    await expect(correctsOriginal).toBeVisible(ready);
    const replacementId =
      new URL(page.url()).pathname.split("/").at(-1) ??
      panic("The replacement's address names no invoice");
    expect(replacementId).not.toBe(originalId);

    const rate = page.getByRole("textbox", { name: "Rate", exact: true });
    const saveLine = page.getByRole("button", { name: "Save", exact: true });
    await rate.fill("3,000.00", ready);
    await saveLine.click(ready);
    await expect(saveLine).toHaveCount(0, ready);

    // Left half-way: both drafts and the corrected rate are still there.
    await page.reload({ waitUntil: "commit" });
    await expectAmount(rate, CORRECTED_RATE, ready);
    await expect(page.getByText("5,445.00").first()).toBeVisible(ready);
    const draft = await read(replacementId);
    expect(draft).toMatchObject({
      status: "draft",
      invoiceNumber: null,
      netAmount: CORRECTED_NET,
      vatAmount: CORRECTED_VAT,
      totalAmount: CORRECTED_TOTAL,
    });
    // Nothing is taken off the original while its credit note is a draft.
    const uncredited = await read(originalId);
    expect(statedOn(uncredited)).toEqual(statedOn(original));
    expect(uncredited).toMatchObject({
      status: "sent",
      outstandingAmount: TOTAL,
    });
    // The draft holds the line's whole net, so no other credit note can take
    // any. It credits an amount, and only a full credit is named on the line.
    expect(uncredited).toMatchObject({
      lines: [{ creditedById: null, unreservedLineNet: 0 }],
    });

    // The corrected draft cannot be issued yet: where the button would be, the
    // page says what comes first and leads there.
    const creditNoteFirst = page.getByRole("link", {
      name: "Issue the credit note for the original invoice first.",
      exact: true,
    });
    await expect(creditNoteFirst).toBeVisible(ready);
    await expect(finalize).toHaveCount(0);
    await creditNoteFirst.click(ready);
    const backToOriginal = page.getByRole("link", {
      name: `Credit note for ${originalNumber}`,
      exact: true,
    });
    await expect(backToOriginal).toBeVisible(ready);
    const creditNoteId =
      new URL(page.url()).pathname.split("/").at(-1) ??
      panic("The credit note's address names no invoice");
    expect(uncredited).toMatchObject({
      creditNotes: {
        type: "complete",
        rows: [{ id: creditNoteId, status: "draft" }],
      },
    });
    expect(await read(creditNoteId)).toMatchObject({
      status: "draft",
      documentType: "credit_note",
      originalInvoiceId: originalId,
      lines: [{ netAmount: -NET }],
    });

    // The original is corrected once, and the draft leaves no net for another
    // credit note: with nothing to offer, the menu is gone.
    await backToOriginal.click(ready);
    await expect(numberHeading(originalNumber)).toBeVisible(ready);
    const draftNote = page.getByRole("link", { name: "Draft", exact: true });
    await expect(draftNote).toBeVisible(ready);
    await expect(
      page.getByRole("button", { name: "Record payment", exact: true }),
    ).toBeVisible(ready);
    await expect(actions).toHaveCount(0);
    await draftNote.click(ready);
    await expect(backToOriginal).toBeVisible(ready);
    await finalize.click(ready);
    await expect(
      page.getByRole("heading", { name: /^D\d{4}-0001$/u }),
    ).toBeVisible(ready);

    await page
      .getByRole("link", { name: "Now issue the corrected invoice" })
      .click(ready);
    await expect(correctsOriginal).toBeVisible(ready);
    await finalize.click(ready);
    await expect(numberHeading(`${year}-0002`)).toBeVisible(ready);
    await correctsOriginal.click(ready);
    await expect(numberHeading(originalNumber)).toBeVisible(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(page.getByText("Credited", { exact: true })).toBeVisible(
      ready,
    );
    await expect(
      page.getByRole("heading", { name: /^CZK\s6,534\.00$/u }),
      "nothing is left to pay, so the total leads",
    ).toBeVisible(ready);

    const credited = await read(originalId);
    expect(
      statedOn(credited),
      "the credited original keeps its lines and time",
    ).toEqual(statedOn(original));
    expect(credited).toMatchObject({ status: "sent", outstandingAmount: 0 });
    expect(await read(creditNoteId)).toMatchObject({
      status: "finalized",
      documentType: "credit_note",
      originalInvoiceId: originalId,
      netAmount: -NET,
      vatAmount: -VAT,
      totalAmount: -TOTAL,
    });
    const replacement = await read(replacementId);
    expect(replacement).toMatchObject({
      status: "finalized",
      invoiceNumber: `${year}-0002`,
      correctsInvoiceId: originalId,
      buyerName: client.displayName,
      netAmount: CORRECTED_NET,
      vatAmount: CORRECTED_VAT,
      totalAmount: CORRECTED_TOTAL,
      outstandingAmount: CORRECTED_TOTAL,
    });
    expect(pricedLines(replacement)).toEqual([
      {
        description: NARRATIVE,
        quantity: 1.5,
        unitPrice: CORRECTED_RATE,
        vatRateBps: 2100,
      },
    ]);
    const { items } = await apiGet<ApiOk<"v1/invoices/:workspaceId", "get">>(
      request,
      `/invoices/${matter.id}`,
    );
    expect(items.map((invoice) => invoice.id).toSorted()).toEqual(
      [originalId, creditNoteId, replacementId].toSorted(),
    );

    // The time stays billed on the original, so no new invoice offers it.
    const billed = await apiGet<
      ApiOk<"v1/time-entries/:workspaceId/:id", "get">
    >(request, `/time-entries/${matter.id}/${entry.id}`);
    expect(billed).toMatchObject({ status: "billed" });
    await page.goto(invoicePath("new"), { waitUntil: "commit" });
    await expect(
      page.getByText(
        "Nothing to invoice yet. Approve time entries or expenses on this matter to bill them.",
      ),
    ).toBeVisible(ready);
    await expect(page.getByText(NARRATIVE)).toHaveCount(0);
  },
);
