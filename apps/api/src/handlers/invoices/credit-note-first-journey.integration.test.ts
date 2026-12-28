import { panic } from "better-result";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import { invoiceLines, invoices } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FREE,
  INVOICE_GROSS,
  openCorrectionJourneys,
  openInvoiceJourneys,
} from "@/api/tests/helpers/invoice-journeys";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each journey runs about a dozen handler transactions
setDefaultTimeout(120_000);
let testDb: TestDatabase;
const journeys = openInvoiceJourneys();
const { invoice, issue, placeOf } = journeys;

beforeAll(() => {
  ({ testDb } = journeys.fixture());
});

describe("a corrected invoice is credited before its replacement is issued", () => {
  const { act, read, remove, correct, issuedEarlier, sentInvoice, owed } =
    openCorrectionJourneys(journeys);

  const stored = async (invoiceId: SafeId<"invoice">) =>
    (await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
      columns: { status: true, invoiceNumber: true, finalizedAt: true },
    })) ?? panic("The invoice is gone");

  /** Refused, and the replacement is still the draft it was. */
  const expectCreditFirst = async (
    replacementInvoiceId: SafeId<"invoice">,
    hint: string,
  ) => {
    expect(await act(replacementInvoiceId, "finalize")).toMatchObject({
      code: 409,
      response: {
        code: "correction_credit_note_first",
        hint: expect.stringContaining(hint),
      },
    });
    expect(await stored(replacementInvoiceId)).toEqual({
      status: "draft",
      invoiceNumber: null,
      finalizedAt: null,
    });
  };

  const linesOf = async (invoiceId: SafeId<"invoice">) =>
    await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { eq: invoiceId } },
      columns: { id: true, netAmount: true },
      orderBy: { position: "asc", id: "asc" },
    });

  const creditNote = async (
    original: SafeId<"invoice">,
    creditLines: readonly {
      lineId: SafeId<"invoiceLine">;
      netAmountMinor: number;
    }[],
  ) =>
    await invoice({
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
      invoiceNumber: undefined,
      invoiceDate: "2026-10-05",
      taxableSupplyDate: "2026-10-05",
      creditLines: creditLines.map((line) => ({ type: "amount", ...line })),
    });

  test("the replacement waits for the correction's credit note", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    const documents = [original, creditNoteId, replacementInvoiceId];

    await expectCreditFirst(replacementInvoiceId, creditNoteId);
    expect(await owed(documents)).toBe(INVOICE_GROSS);

    await issue(creditNoteId);
    expect(await owed(documents)).toBe(0);
    await issue(replacementInvoiceId);
    expect(await owed(documents)).toBe(INVOICE_GROSS);
  });

  test("a replacement waits until several credit notes credit the whole invoice", async () => {
    const { original } = await sentInvoice();
    const correction = await correct(original);
    const { replacementInvoiceId } = correction;
    expect(await remove(correction.creditNoteId)).not.toHaveProperty("code");
    await expectCreditFirst(replacementInvoiceId, original);

    const lines = await linesOf(original);
    const part = await creditNote(
      original,
      lines.map(({ id }) => ({ lineId: id, netAmountMinor: 5000 })),
    );
    await issue(part);
    await expectCreditFirst(replacementInvoiceId, original);
    expect((await read(part)).creditNoteReplacement).toMatchObject({
      type: "waiting",
      invoiceId: replacementInvoiceId,
    });

    // Two drafts credit the rest together, so neither is enough alone.
    const second = await creditNote(
      original,
      lines.map(({ id }) => ({ lineId: id, netAmountMinor: 5000 })),
    );
    const rest = await creditNote(
      original,
      lines.map(({ id, netAmount }) => ({
        lineId: id,
        netAmountMinor: Number(netAmount) - 10_000,
      })),
    );
    await expectCreditFirst(replacementInvoiceId, second);
    await issue(second);
    await expectCreditFirst(replacementInvoiceId, rest);
    await issue(rest);
    expect((await read(part)).creditNoteReplacement).toMatchObject({
      type: "ready",
    });
    await issue(replacementInvoiceId);
    expect((await read(part)).creditNoteReplacement).toMatchObject({
      type: "issued",
    });
  });

  test("an original without a stored net amount is credited by its total", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    // Stored before invoices had lines: the total alone, without VAT.
    await testDb
      .update(invoices)
      .set({ netAmount: null })
      .where(eq(invoices.id, original));
    await expectCreditFirst(replacementInvoiceId, original);
    await testDb
      .update(invoices)
      .set({ netAmount: null })
      .where(eq(invoices.id, creditNoteId));
    await expectCreditFirst(replacementInvoiceId, creditNoteId);
  });

  test("a credit note with lines written by hand counts by its amount", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await testDb
      .update(invoiceLines)
      .set({ amountCreditedLineId: null })
      .where(eq(invoiceLines.invoiceId, creditNoteId));
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
  });

  test("the replacement of a voided invoice needs no credit note", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    // Stored by an earlier version: voiding did not look for a replacement.
    await testDb
      .update(invoices)
      .set({ status: "void" })
      .where(eq(invoices.id, original));
    await issue(replacementInvoiceId);
  });

  test("a replacement issued before its credit note is issued again after a return to draft", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await issuedEarlier(replacementInvoiceId);
    expect(await act(replacementInvoiceId, "revert_to_draft")).toEqual({
      id: replacementInvoiceId,
    });
    await issue(replacementInvoiceId);
    await issue(creditNoteId);
  });

  test.each(["void", "revert_to_draft"] as const)(
    "beside an issued replacement the credit note refuses %s",
    async (action) => {
      const { hour, other, original } = await sentInvoice();
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      await issue(creditNoteId);
      await issue(replacementInvoiceId);
      expect(await act(creditNoteId, action)).toMatchObject({
        code: 409,
        response: {
          code: "credit_note_replacement_issued",
          hint: expect.stringContaining(replacementInvoiceId),
        },
      });
      expect(await stored(creditNoteId)).toMatchObject({ status: "finalized" });

      // Back in draft, the replacement can be issued again as it was.
      expect(await act(replacementInvoiceId, "revert_to_draft")).toEqual({
        id: replacementInvoiceId,
      });
      expect(await act(creditNoteId, action)).toMatchObject({
        response: { code: "credit_note_replacement_issued" },
      });
      await issue(replacementInvoiceId);

      expect(await act(replacementInvoiceId, "void")).toEqual({
        id: replacementInvoiceId,
      });
      // The original stays credited, and its work goes on a new invoice.
      expect([await placeOf(hour), await placeOf(other)]).toEqual([FREE, FREE]);
      expect(await owed([original, creditNoteId, replacementInvoiceId])).toBe(
        0,
      );
      expect(await act(creditNoteId, action)).toMatchObject({
        response: { code: "credit_note_released_work" },
      });
    },
  );
});
