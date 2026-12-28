import { panic } from "better-result";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import { invoiceLines, invoices } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FREE,
  INVOICE_GROSS,
  on,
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
  const {
    act,
    read,
    remove,
    correct,
    issuedEarlier,
    sentInvoice,
    sentLines,
    creditByHand,
    owed,
  } = openCorrectionJourneys(journeys);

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
    await expectCreditFirst(replacementInvoiceId, creditNoteId);
    await testDb
      .update(invoices)
      .set({ netAmount: null })
      .where(eq(invoices.id, creditNoteId));
    await expectCreditFirst(replacementInvoiceId, creditNoteId);
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
  });

  test("an original without VAT is credited by a credit note without VAT", async () => {
    const original = await sentLines([{ net: 50_000, vat: "exempt" }]);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await expectCreditFirst(replacementInvoiceId, creditNoteId);
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
  });

  test("a credit note without the original's VAT is voided and issued again with it", async () => {
    const { original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    const exempt = await creditByHand(original, [
      { net: 50_000, vat: "exempt" },
    ]);
    // The draft is named before anyone issues it, and once it is issued.
    await expectCreditFirst(replacementInvoiceId, "do not state its VAT");
    await issue(exempt);
    await expectCreditFirst(replacementInvoiceId, "do not state its VAT");
    expect((await read(replacementInvoiceId)).replacementIssue).toEqual({
      type: "correct_the_vat",
      invoiceId: original,
    });
    expect((await read(exempt)).creditNoteReplacement).toMatchObject({
      type: "waiting_for_vat",
      invoiceId: replacementInvoiceId,
    });

    expect(await act(exempt, "void")).toEqual({ id: exempt });
    const right = await creditByHand(original, [
      { net: 50_000, vat: "standard" },
    ]);
    await expectCreditFirst(replacementInvoiceId, right);
    await issue(right);
    await issue(replacementInvoiceId);
    expect(await owed([original, exempt, right, replacementInvoiceId])).toBe(
      INVOICE_GROSS,
    );
  });

  test("a credit note written by hand over the whole amount is voided before whole lines are credited", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    const handwritten = await creditByHand(original, [
      { net: 50_000, vat: "standard" },
    ]);
    await issue(handwritten);
    await issue(replacementInvoiceId);
    expect(await act(replacementInvoiceId, "void")).toEqual({
      id: replacementInvoiceId,
    });

    const work = async () => [await placeOf(hour), await placeOf(other)];
    expect(await work()).toEqual([on(original), on(original)]);
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "credit_note_keeps_work",
      nextStep: expect.stringContaining("written by hand"),
    });
    expect(await act(handwritten, "void")).toEqual({ id: handwritten });
    expect((await read(original)).removal).toMatchObject({
      reason: "voided_replacement",
    });
    const wholeLines = await invoice({
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
      invoiceNumber: undefined,
      invoiceDate: "2026-10-05",
      taxableSupplyDate: "2026-10-05",
      creditLines: (await linesOf(original)).map(({ id }) => ({
        type: "full",
        lineId: id,
      })),
    });
    await issue(wholeLines);
    expect(await work()).toEqual([FREE, FREE]);
    expect(
      await owed([original, handwritten, wholeLines, replacementInvoiceId]),
    ).toBe(0);
    const next = await invoice({
      timeEntryIds: [hour, other],
      currency: "EUR",
      invoiceNumber: undefined,
    });
    expect(await work()).toEqual([on(next), on(next)]);
  });

  // 19 % of 200.00 is exact. Rounded on each part it comes to a cent less for
  // every line, or to a cent more, which leaves no room for the last cent.
  test.each([
    { rounded: "down", lineCount: 1, parts: [5007, 5007, 9986], left: 1 },
    { rounded: "down", lineCount: 4, parts: [5007, 5007, 9986], left: 4 },
    { rounded: "up", lineCount: 1, parts: [5008, 5008, 9983], left: 0 },
  ])(
    "VAT rounded $rounded on three credit notes of $lineCount lines does not hold the replacement",
    async ({ lineCount, parts, left }) => {
      const original = await sentLines(
        Array.from({ length: lineCount }, () => ({
          net: 20_000,
          vat: "standard" as const,
        })),
      );
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      expect(await remove(creditNoteId)).not.toHaveProperty("code");
      const lines = await linesOf(original);
      const notes: SafeId<"invoice">[] = [];
      for (const part of parts) {
        await expectCreditFirst(replacementInvoiceId, original);
        const note = await creditNote(
          original,
          lines.map(({ id }) => ({ lineId: id, netAmountMinor: part })),
        );
        await issue(note);
        notes.push(note);
      }
      expect(await owed([original, ...notes])).toBe(left);
      await issue(replacementInvoiceId);
    },
  );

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
        response: {
          code: "credit_note_replacement_reopened",
          hint: expect.stringContaining("again and void it"),
        },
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
