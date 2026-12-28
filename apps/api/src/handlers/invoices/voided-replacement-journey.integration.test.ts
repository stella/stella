import { panic } from "better-result";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";

import { invoices } from "@/api/db/schema";
import createLine from "@/api/handlers/invoices/lines/create";
import recordPayment from "@/api/handlers/invoices/payments/create";
import updateInvoice from "@/api/handlers/invoices/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FREE,
  HOUR_GROSS,
  INVOICE_GROSS,
  on,
  openCorrectionJourneys,
  openInvoiceJourneys,
} from "@/api/tests/helpers/invoice-journeys";
import { ISSUABLE_BUYER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each journey runs about two dozen handler transactions
setDefaultTimeout(120_000);
let testDb: TestDatabase;
const journeys = openInvoiceJourneys();
const { contextFor, invoice, tryInvoice, issue, placeOf, seedWork } = journeys;

beforeAll(() => {
  ({ testDb } = journeys.fixture());
});

type InvoiceId = SafeId<"invoice">;

/**
 * Corrections stored before the credit note had to be issued first. Whatever
 * state they are in, the work can be billed again, and only once.
 */
describe("after the replacement of a corrected invoice was voided", () => {
  const {
    act,
    read,
    remove,
    tryCorrect,
    correct,
    issuedEarlier,
    voidedEarlier,
    sentInvoice,
    owed,
    vatSeller,
  } = openCorrectionJourneys(journeys);

  const expectDone = async (
    invoiceId: InvoiceId,
    action: Parameters<typeof act>[1],
  ) => {
    expect(await act(invoiceId, action)).toEqual({ id: invoiceId });
  };

  /** Credits every line in whole lines, as the refusal says to. */
  const creditWholeLines = async (
    original: InvoiceId,
    particulars: Record<string, unknown> = {},
  ) => {
    const lines = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { eq: original } },
      columns: { id: true },
    });
    return await invoice({
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
      invoiceNumber: undefined,
      invoiceDate: "2026-10-05",
      taxableSupplyDate: "2026-10-05",
      creditLines: lines.map(({ id }) => ({ type: "full", lineId: id })),
      ...particulars,
    });
  };

  const vatParticulars = () => ({
    currency: "EUR",
    invoiceNumber: undefined,
    sellerProfileId: vatSeller(),
    taxableSupplyDate: "2026-09-30",
  });

  /** Adds a line of 300.00 that bills no recorded work. */
  const writeByHand = async (invoiceId: InvoiceId) => {
    expect(
      await createLine.handler(
        contextFor(
          createLine.handler,
          {
            source: {
              type: "manual",
              description: "Translation",
              quantity: 1,
              unit: null,
              unitPriceMinor: 30_000,
            },
            vatRateBps: 1900,
            vatTreatment: "domestic_vat",
          },
          { invoiceId },
        ),
      ),
    ).not.toHaveProperty("code");
  };

  const sentHourAndHandLine = async () => {
    const hour = await seedWork(60, "Drafted the pledge agreement", "EUR");
    const original = await invoice({
      ...vatParticulars(),
      timeEntryIds: [hour],
    });
    await writeByHand(original);
    await testDb
      .update(invoices)
      .set(ISSUABLE_BUYER_PARTICULARS)
      .where(eq(invoices.id, original));
    await issue(original);
    await expectDone(original, "send");
    return { hour, original };
  };

  /** The freed work goes on one new invoice, and a second one is refused it. */
  const expectBilledOnceMore = async ({
    work,
    documents,
    gross,
    particulars = vatParticulars(),
  }: {
    work: readonly SafeId<"timeEntry">[];
    documents: readonly InvoiceId[];
    gross: number;
    particulars?: Record<string, unknown>;
  }) => {
    expect(await Promise.all(work.map(placeOf))).toEqual(work.map(() => FREE));
    expect(await owed(documents)).toBe(0);
    const next = await invoice({ ...particulars, timeEntryIds: work });
    await testDb
      .update(invoices)
      .set(ISSUABLE_BUYER_PARTICULARS)
      .where(eq(invoices.id, next));
    await issue(next);
    expect(
      await tryInvoice({ ...particulars, timeEntryIds: work }),
    ).not.toHaveProperty("id");
    expect(await Promise.all(work.map(placeOf))).toEqual(
      work.map(() => on(next)),
    );
    expect(await owed([...documents, next])).toBe(gross);
  };

  const voidReplacement = async (replacementInvoiceId: InvoiceId) => {
    await issuedEarlier(replacementInvoiceId);
    await expectDone(replacementInvoiceId, "void");
  };

  /** A correction both of whose documents were issued and voided. */
  const voidBoth = async (original: InvoiceId) => {
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
    await voidedEarlier(creditNoteId);
    await expectDone(replacementInvoiceId, "void");
    return replacementInvoiceId;
  };

  test("issuing the correction's draft credit note frees the work", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await voidReplacement(replacementInvoiceId);
    await issue(creditNoteId);
    await expectBilledOnceMore({
      work: [hour, other],
      documents: [original, creditNoteId, replacementInvoiceId],
      gross: INVOICE_GROSS,
    });
  });

  test.each(["voided", "deleted"] as const)(
    "beside a %s credit note the refusal names whole lines, and they free the work",
    async (state) => {
      const { hour, other, original } = await sentInvoice();
      let replacement: InvoiceId;
      if (state === "voided") {
        replacement = await voidBoth(original);
      } else {
        const made = await correct(original);
        expect(await remove(made.creditNoteId)).not.toHaveProperty("code");
        replacement = made.replacementInvoiceId;
        await voidReplacement(replacement);
      }
      expect((await read(original)).removal).toMatchObject({
        type: "blocked",
        reason: "voided_replacement",
      });
      expect(await tryCorrect(original)).toMatchObject({
        code: 409,
        response: { hint: expect.stringContaining("type full") },
      });
      const credit = await creditWholeLines(original);
      await issue(credit);
      await expectBilledOnceMore({
        work: [hour, other],
        documents: [original, credit, replacement],
        gross: INVOICE_GROSS,
      });
    },
  );

  test("its issued credit note has already freed the work", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    const finalSaid = async () => ({
      note: (await read(creditNoteId)).creditNoteFinal,
      listed: (await read(original)).creditNotes,
    });
    const listed = (final: boolean) => ({
      type: "complete",
      rows: [{ id: creditNoteId, final }],
    });
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
    expect(await finalSaid()).toMatchObject({
      note: false,
      listed: listed(false),
    });
    await expectDone(replacementInvoiceId, "void");
    expect(await finalSaid()).toMatchObject({
      note: true,
      listed: listed(true),
    });
    for (const action of ["void", "revert_to_draft"] as const) {
      expect(await act(creditNoteId, action)).toMatchObject({
        response: { code: "credit_note_released_work" },
      });
    }
    await expectBilledOnceMore({
      work: [hour, other],
      documents: [original, creditNoteId, replacementInvoiceId],
      gross: INVOICE_GROSS,
    });
  });

  test.each(["finalized", "sent"] as const)(
    "a %s credit note someone changed is voided and credited again in whole lines",
    async (delivery) => {
      const { hour, other, original } = await sentInvoice();
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      expect(
        await updateInvoice.handler(
          contextFor(
            updateInvoice.handler,
            { notes: "Agreed by phone" },
            { invoiceId: creditNoteId },
          ),
        ),
      ).not.toHaveProperty("code");
      await voidReplacement(replacementInvoiceId);
      await issue(creditNoteId);
      if (delivery === "sent") {
        await expectDone(creditNoteId, "send");
      }

      expect(await placeOf(hour)).toEqual(on(original));
      expect((await read(original)).removal).toMatchObject({
        type: "blocked",
        reason: "credit_note_keeps_work",
        nextStep: expect.stringContaining("must be told"),
      });
      await expectDone(creditNoteId, "void");
      expect((await read(original)).removal).toMatchObject({
        reason: "voided_replacement",
      });
      const credit = await creditWholeLines(original);
      await issue(credit);
      await expectBilledOnceMore({
        work: [hour, other],
        documents: [original, creditNoteId, credit, replacementInvoiceId],
        gross: INVOICE_GROSS,
      });
    },
  );

  test("a line written by hand is credited with the recorded work", async () => {
    const { hour, original } = await sentHourAndHandLine();
    const replacement = await voidBoth(original);
    const credit = await creditWholeLines(original);
    await issue(credit);
    // The line by hand is no recorded work, so only the hour is billed again.
    await expectBilledOnceMore({
      work: [hour],
      documents: [original, credit, replacement],
      gross: HOUR_GROSS,
    });
  });

  test.each([10_000, INVOICE_GROSS])(
    "%d the client paid on the original is owed back once it is credited",
    async (amount) => {
      const { hour, other, original } = await sentInvoice();
      expect(
        await recordPayment.handler(
          contextFor(
            recordPayment.handler,
            {
              amount,
              paidOn: "2026-10-06",
              method: "bank_transfer",
              reference: null,
              note: null,
            },
            { invoiceId: original },
          ),
        ),
      ).toHaveProperty("id");
      const replacement = await voidBoth(original);
      const credit = await creditWholeLines(original);
      await issue(credit);
      const { paidAmount, settlement } = await read(original);
      expect({ paidAmount, settlement }).toMatchObject({
        paidAmount: amount,
        settlement: { kind: "overpaid", refundAmount: amount },
      });
      await expectBilledOnceMore({
        work: [hour, other],
        documents: [original, credit, replacement],
        gross: INVOICE_GROSS,
      });
    },
  );

  test.each(["credited in whole lines", "deleted", "voided"] as const)(
    "the original of a seller without VAT is %s",
    async (way) => {
      const hour = await seedWork(60, "Drafted the pledge agreement");
      const original = await invoice({ timeEntryIds: [hour] });
      await issue(original);
      await expectDone(original, "send");
      const replacement = await invoice({
        timeEntryIds: [await seedWork(60, "Reviewed the security documents")],
      });
      await issue(replacement);
      // Such an invoice is deleted, never corrected, so the link is stored.
      await testDb
        .update(invoices)
        .set({ correctsInvoiceId: original })
        .where(eq(invoices.id, replacement));
      await expectDone(replacement, "void");

      const documents = [replacement];
      if (way === "deleted") {
        expect(await remove(original)).toMatchObject({ deleted: true });
      } else {
        const credit = await creditWholeLines(original, {
          currency: "USD",
          invoiceNumber: `CN-${original}`,
        });
        documents.push(original, credit);
        if (way === "voided") {
          // A voided credit note names the original, so it cannot be deleted.
          await voidedEarlier(credit);
          await expectDone(original, "void");
        } else {
          await issue(credit);
        }
      }
      await expectBilledOnceMore({
        work: [hour],
        documents,
        gross: 20_000,
        particulars: {},
      });
    },
  );

  describe("a credit note that freed the hour can no longer be voided", () => {
    /** The original's lines, credited whole or by their whole amount. */
    const creditsOf = async (
      original: InvoiceId,
      hour: SafeId<"timeEntry">,
    ) => {
      const lines = await testDb.query.invoiceLines.findMany({
        where: { invoiceId: { eq: original } },
        columns: { id: true, netAmount: true, timeEntryId: true },
      });
      const first = lines.find(({ timeEntryId }) => timeEntryId === hour);
      const rest = lines.find(({ timeEntryId }) => timeEntryId !== hour);
      if (first === undefined || rest === undefined) {
        return panic("The invoice bills two lines");
      }
      return {
        wholeHour: { type: "full", lineId: first.id },
        wholeRest: { type: "full", lineId: rest.id },
        amountOfRest: {
          type: "amount",
          lineId: rest.id,
          netAmountMinor: Number(rest.netAmount),
        },
      };
    };

    const expectFinal = async (creditNoteId: InvoiceId) => {
      expect(await act(creditNoteId, "void")).toMatchObject({
        response: { code: "credit_note_released_work" },
      });
    };

    test("work no credit note credits yet is freed by crediting it whole", async () => {
      const { hour, other, original } = await sentInvoice();
      const replacement = await voidBoth(original);
      const { wholeHour, wholeRest } = await creditsOf(original, hour);
      const first = await creditWholeLines(original, {
        creditLines: [wholeHour],
      });
      await issue(first);
      await expectFinal(first);
      expect((await read(original)).removal).toMatchObject({
        reason: "voided_replacement",
      });
      const rest = await creditWholeLines(original, {
        creditLines: [wholeRest],
      });
      await issue(rest);
      expect((await read(original)).removal).toMatchObject({
        reason: "issued_credit_note",
      });
      await expectBilledOnceMore({
        work: [hour, other],
        documents: [original, first, rest, replacement],
        gross: INVOICE_GROSS,
      });
    });

    test("work another credit note credits by its amount is freed by voiding that one", async () => {
      const { hour, other, original } = await sentInvoice();
      const replacement = await voidBoth(original);
      const { wholeHour, wholeRest, amountOfRest } = await creditsOf(
        original,
        hour,
      );
      const first = await creditWholeLines(original, {
        creditLines: [wholeHour],
      });
      await issue(first);
      const amount = await creditWholeLines(original, {
        creditLines: [amountOfRest],
      });
      await issue(amount);
      await expectFinal(first);
      expect((await read(original)).removal).toMatchObject({
        reason: "credit_note_keeps_work",
      });
      await expectDone(amount, "void");
      const rest = await creditWholeLines(original, {
        creditLines: [wholeRest],
      });
      await issue(rest);
      await expectBilledOnceMore({
        work: [hour, other],
        documents: [original, first, amount, rest, replacement],
        gross: INVOICE_GROSS,
      });
    });

    test("work it credits itself by its whole amount stays billed there and is written by hand", async () => {
      const { hour, other, original } = await sentInvoice();
      const replacement = await voidBoth(original);
      const { wholeHour, wholeRest, amountOfRest } = await creditsOf(
        original,
        hour,
      );
      const mixed = await creditWholeLines(original, {
        creditLines: [wholeHour, amountOfRest],
      });
      await issue(mixed);
      await expectFinal(mixed);
      expect(await placeOf(hour)).toEqual(FREE);
      expect(await placeOf(other)).toEqual(on(original));
      expect(
        await tryInvoice({
          documentType: "credit_note",
          originalInvoiceId: original,
          currency: "EUR",
          invoiceNumber: undefined,
          invoiceDate: "2026-10-05",
          taxableSupplyDate: "2026-10-05",
          creditLines: [wholeRest],
        }),
      ).not.toHaveProperty("id");
      expect((await read(original)).removal).toMatchObject({
        type: "blocked",
        reason: "credited_work_kept",
        nextStep: expect.stringContaining("by hand"),
      });

      const documents = [original, mixed, replacement];
      expect(await owed(documents)).toBe(0);
      const next = await invoice({ ...vatParticulars(), timeEntryIds: [hour] });
      await writeByHand(next);
      await testDb
        .update(invoices)
        .set(ISSUABLE_BUYER_PARTICULARS)
        .where(eq(invoices.id, next));
      await issue(next);
      expect(await owed([...documents, next])).toBe(INVOICE_GROSS);
      expect(await placeOf(other)).toEqual(on(original));
    });

    test("work it credits only in part is not called credited in full", async () => {
      const { hour, original } = await sentInvoice();
      await voidBoth(original);
      const { wholeHour, amountOfRest } = await creditsOf(original, hour);
      const mixed = await creditWholeLines(original, {
        creditLines: [
          wholeHour,
          { ...amountOfRest, netAmountMinor: amountOfRest.netAmountMinor - 1 },
        ],
      });
      await issue(mixed);
      expect((await read(original)).removal).toMatchObject({
        reason: "issued_credit_note",
      });
    });

    test("a line written by hand that it credits by its amount keeps no work", async () => {
      const { hour, original } = await sentHourAndHandLine();
      await voidBoth(original);
      const { wholeHour, amountOfRest } = await creditsOf(original, hour);
      const mixed = await creditWholeLines(original, {
        creditLines: [wholeHour, amountOfRest],
      });
      await issue(mixed);
      expect((await read(original)).removal).toMatchObject({
        reason: "issued_credit_note",
      });
    });
  });
});
