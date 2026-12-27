import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { asc, eq, or, sql } from "drizzle-orm";

import { invoiceLines, invoices } from "@/api/db/schema";
import updateInvoice from "@/api/handlers/invoices/update";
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
const { contextFor, issue, placeOf } = journeys;

beforeAll(() => {
  ({ testDb } = journeys.fixture());
});

describe("an invoice corrected again after its replacement was voided", () => {
  const { act, read, remove, tryCorrect, correct, pay, sentInvoice, owed } =
    openCorrectionJourneys(journeys);

  /** Corrects the invoice, then voids both documents of the correction. */
  const correctAndVoid = async (original: SafeId<"invoice">) => {
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    await issue(creditNoteId);
    await issue(replacementInvoiceId);
    for (const id of [creditNoteId, replacementInvoiceId]) {
      // db-await-in-loop: voiding locks the same original each time.
      expect(await act(id, "void")).toEqual({ id });
    }
    return replacementInvoiceId;
  };

  /** Every document of the original's corrections, oldest first. */
  const correctionsOf = async (original: SafeId<"invoice">) =>
    await testDb
      .select({
        id: invoices.id,
        status: invoices.status,
        corrects: invoices.correctsInvoiceId,
      })
      .from(invoices)
      .where(
        or(
          eq(invoices.correctsInvoiceId, original),
          eq(invoices.originalInvoiceId, original),
        ),
      )
      .orderBy(asc(invoices.createdAt), asc(invoices.id));

  const replacementsOf = async (original: SafeId<"invoice">) =>
    (await correctionsOf(original)).filter((row) => row.corrects === original);

  test("an invoice is corrected again each time its replacement was voided", async () => {
    const { hour, original } = await sentInvoice();
    const first = await correctAndVoid(original);
    expect((await read(original)).removal).toEqual({ type: "correct-only" });
    const second = await correctAndVoid(original);
    const third = await correct(original);

    expect(new Set([first, second, third.replacementInvoiceId]).size).toBe(3);
    expect(await replacementsOf(original)).toEqual([
      { id: first, status: "void", corrects: original },
      { id: second, status: "void", corrects: original },
      { id: third.replacementInvoiceId, status: "draft", corrects: original },
    ]);
    expect((await read(first)).correctedInvoice?.id).toBe(original);
    expect(await placeOf(hour)).toEqual(on(original));

    // A retry that lost only its credit note keeps the live replacement.
    expect(await remove(third.creditNoteId)).not.toHaveProperty("code");
    expect(await act(original, "void")).toMatchObject({
      code: 409,
      response: {
        code: "invoice_replacement_live",
        message: expect.stringContaining(third.replacementInvoiceId),
      },
    });
    const retried = await correct(original);
    expect(retried.replacementInvoiceId).toBe(third.replacementInvoiceId);
    expect(retried.creditNoteId).not.toBe(third.creditNoteId);

    await issue(retried.creditNoteId);
    expect(await placeOf(hour)).toEqual(on(original));
    expect(await remove(retried.replacementInvoiceId)).not.toHaveProperty(
      "code",
    );
    expect(await placeOf(hour)).toEqual(FREE);
  });

  test("an invoice with a live replacement beside a voided one is not deleted", async () => {
    const { hour, original } = await sentInvoice("not recorded");
    const voidPayment = await pay(original);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    await issue(replacementInvoiceId);
    expect(await act(replacementInvoiceId, "void")).toEqual({
      id: replacementInvoiceId,
    });
    const again = await correct(original);
    expect(await remove(again.creditNoteId)).not.toHaveProperty("code");
    await voidPayment();
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "live_replacement",
      nextStep: expect.stringContaining(again.replacementInvoiceId),
    });
    expect(await placeOf(hour)).toEqual(on(original));
  });

  test.each(["issued", "draft"] as const)(
    "deleting a voided replacement leaves the work to the live one, with its credit note %s",
    async (creditNote) => {
      const { hour, other, original } = await sentInvoice();
      const voided = await correctAndVoid(original);
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      if (creditNote === "issued") {
        await issue(creditNoteId);
      }
      await issue(replacementInvoiceId);
      const creditLinks = async () =>
        await testDb.query.invoiceLines.findMany({
          where: { invoiceId: { eq: creditNoteId } },
          columns: {
            id: true,
            creditedLineId: true,
            amountCreditedLineId: true,
          },
          orderBy: { position: "asc", id: "asc" },
        });
      const linksBefore = await creditLinks();
      const announced = (await read(voided)).workOnRemoval;
      expect(await remove(voided)).toMatchObject({ deleted: true });
      expect(await creditLinks()).toEqual(linksBefore);
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        on(original),
        on(original),
      ]);
      expect(announced).toMatchObject({
        type: "stays_billed",
        invoiceId: original,
      });

      // The live one alone decides: once it goes, the credited work is free.
      expect((await read(replacementInvoiceId)).workOnRemoval.type).toBe(
        creditNote === "issued" ? "freed" : "freed_when_credited",
      );
      expect(await act(replacementInvoiceId, "void")).toEqual({
        id: replacementInvoiceId,
      });
      if (creditNote === "draft") {
        await issue(creditNoteId);
      }
      expect([await placeOf(hour), await placeOf(other)]).toEqual([FREE, FREE]);
    },
  );

  test("a draft credit note left by a voided replacement is deleted before correcting again", async () => {
    const { hour, other, original } = await sentInvoice();
    const first = await correct(original);
    await issue(first.replacementInvoiceId);
    expect(await act(first.replacementInvoiceId, "void")).toEqual({
      id: first.replacementInvoiceId,
    });
    const before = await correctionsOf(original);
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "draft_credit_note",
    });
    expect(await tryCorrect(original)).toMatchObject({
      code: 409,
      response: { code: "invoice_removal_blocked" },
    });
    expect(await correctionsOf(original)).toEqual(before);

    expect(await remove(first.creditNoteId)).toMatchObject({ deleted: true });
    expect((await read(original)).removal).toEqual({ type: "correct-only" });
    const second = await correct(original);
    await issue(second.creditNoteId);
    await issue(second.replacementInvoiceId);
    expect(
      await owed([
        original,
        first.replacementInvoiceId,
        second.creditNoteId,
        second.replacementInvoiceId,
      ]),
    ).toBe(INVOICE_GROSS);
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      on(original),
    ]);
  });

  test("a correction left with only its credit note is completed by a replacement", async () => {
    const { hour, original } = await sentInvoice();
    const voided = await correctAndVoid(original);
    const half = await correct(original);
    // Stored by an earlier version: it answered with the voided replacement
    // and wrote only the credit note.
    await testDb
      .delete(invoiceLines)
      .where(eq(invoiceLines.invoiceId, half.replacementInvoiceId));
    await testDb
      .delete(invoices)
      .where(eq(invoices.id, half.replacementInvoiceId));

    expect((await read(original)).removal).toEqual({ type: "correct-only" });
    const before = await correctionsOf(original);
    const completed = await correct(original);
    expect(completed.creditNoteId).toBe(half.creditNoteId);
    expect(completed.replacementInvoiceId).not.toBe(voided);
    expect(await correctionsOf(original)).toEqual([
      ...before,
      {
        id: completed.replacementInvoiceId,
        status: "draft",
        corrects: original,
      },
    ]);
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "draft_credit_note",
    });
    expect(await placeOf(hour)).toEqual(on(original));
  });

  test("a draft credit note the person changed is not taken for half a correction", async () => {
    const { original } = await sentInvoice();
    await correctAndVoid(original);
    const half = await correct(original);
    await testDb
      .delete(invoiceLines)
      .where(eq(invoiceLines.invoiceId, half.replacementInvoiceId));
    await testDb
      .delete(invoices)
      .where(eq(invoices.id, half.replacementInvoiceId));
    await testDb
      .update(invoices)
      .set({ notes: "Agreed by phone" })
      .where(eq(invoices.id, half.creditNoteId));
    const before = await correctionsOf(original);
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "draft_credit_note",
    });
    expect(await tryCorrect(original)).toMatchObject({
      code: 409,
      response: { code: "invoice_removal_blocked" },
    });
    expect(await correctionsOf(original)).toEqual(before);
  });

  test("while the index that counts voided replacements stands, correcting again is refused and writes nothing", async () => {
    const { hour, original } = await sentInvoice();
    await correctAndVoid(original);
    const before = await correctionsOf(original);
    // The replaced index under its own name, over this original only: other
    // journeys here already hold what it refuses.
    await testDb.execute(
      sql`CREATE UNIQUE INDEX "invoices_corrects_invoice_idx" ON "invoices" ("corrects_invoice_id") WHERE "corrects_invoice_id" = ${sql.raw(`'${original}'`)}`,
    );
    try {
      expect(await tryCorrect(original)).toMatchObject({
        code: 503,
        response: {
          code: "service_unavailable",
          message: expect.stringContaining("cannot be corrected again yet"),
          hint: expect.stringContaining("Try again later"),
        },
      });
      expect(await correctionsOf(original)).toEqual(before);
      expect(await placeOf(hour)).toEqual(on(original));
    } finally {
      await testDb.execute(sql`DROP INDEX "invoices_corrects_invoice_idx"`);
    }
    expect(await tryCorrect(original)).toHaveProperty("creditNoteId");
  });

  test("no step brings a voided replacement back", async () => {
    const { original } = await sentInvoice();
    const voided = await correctAndVoid(original);
    for (const action of [
      "finalize",
      "send",
      "revert_to_draft",
      "void",
    ] as const) {
      // db-await-in-loop: each step must find the invoice as the last left it.
      expect(await act(voided, action)).toHaveProperty("code");
    }
    expect(
      await updateInvoice.handler(
        contextFor(
          updateInvoice.handler,
          { notes: "Agreed by phone" },
          { invoiceId: voided },
        ),
      ),
    ).toHaveProperty("code");
    expect(await replacementsOf(original)).toEqual([
      { id: voided, status: "void", corrects: original },
    ]);
  });
});
