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
import { ISSUABLE_BUYER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each journey runs about a dozen handler transactions
setDefaultTimeout(120_000);
let testDb: TestDatabase;
const journeys = openInvoiceJourneys();
const { invoice, issue, placeOf, tryInvoice } = journeys;

beforeAll(() => {
  ({ testDb } = journeys.fixture());
});

describe("a corrected invoice is credited before its replacement is issued", () => {
  const {
    act,
    read,
    remove,
    tryCorrect,
    correct,
    issuedEarlier,
    sentInvoice,
    sentLines,
    writeLines,
    vatSeller,
    creditByHand,
    tryChangeLine,
    changeLine,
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

  const lineAt = (lines: Awaited<ReturnType<typeof linesOf>>, index: number) =>
    lines.at(index)?.id ?? panic("The document has fewer lines");

  type CreditAmount = {
    lineId: SafeId<"invoiceLine">;
    netAmountMinor: number;
  };
  const creditBody = (
    original: SafeId<"invoice">,
    creditLines: readonly CreditAmount[],
  ) => ({
    documentType: "credit_note",
    originalInvoiceId: original,
    currency: "EUR",
    invoiceNumber: undefined,
    invoiceDate: "2026-10-05",
    taxableSupplyDate: "2026-10-05",
    creditLines: creditLines.map((line) => ({ type: "amount", ...line })),
  });
  const creditNote = async (
    original: SafeId<"invoice">,
    creditLines: readonly CreditAmount[],
  ) => await invoice(creditBody(original, creditLines));

  /** Refused over the original's total, naming the net amount that fits. */
  const overTotal = (line: "changed" | "last", netAmountMinor: number) => ({
    code: 422,
    response: {
      code: "credit_note_exceeds_original",
      creditLimit: { line, netAmountMinor, currency: "EUR" },
    },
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

  test("an amount over the original's total names the one that fits, and with it the replacement is issued", async () => {
    // 500.00 with 19 % VAT; 300.00 and 50.50 credited leave 177.90.
    const original = await sentLines([
      { net: 30_000, vat: "standard" },
      { net: 20_000, vat: "standard" },
    ]);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    const lines = await linesOf(original);
    const [first, second] = [lineAt(lines, 0), lineAt(lines, 1)];
    await issue(
      await creditNote(original, [{ lineId: first, netAmountMinor: 30_000 }]),
    );
    await issue(
      await creditNote(original, [{ lineId: second, netAmountMinor: 5050 }]),
    );

    expect(
      await tryInvoice(
        creditBody(original, [{ lineId: second, netAmountMinor: 14_950 }]),
      ),
    ).toMatchObject(overTotal("last", 14_949));
    const rest = await creditNote(original, [
      { lineId: second, netAmountMinor: 14_949 },
    ]);
    expect(
      await tryChangeLine(rest, lineAt(await linesOf(rest), 0), {
        unitPriceMinor: 14_950,
      }),
    ).toMatchObject(overTotal("changed", 14_949));

    await issue(rest);
    await issue(replacementInvoiceId);
  });

  test("an amount is refused without another one once the original's total is used up", async () => {
    const original = await sentLines([{ net: 50_000, vat: "standard" }]);
    await issue(
      await creditByHand(original, [{ net: 50_000, vat: "standard" }]),
    );
    expect(
      await tryInvoice(
        creditBody(original, [
          { lineId: lineAt(await linesOf(original), 0), netAmountMinor: 1000 },
        ]),
      ),
    ).toMatchObject(overTotal("last", 0));
  });

  test("no amount is named when the other lines alone are too much", async () => {
    const original = await sentLines([
      { net: 5000, vat: "exempt" },
      { net: 5000, vat: "exempt" },
    ]);
    await issue(await creditByHand(original, [{ net: 6000, vat: "exempt" }]));
    const lines = await linesOf(original);
    const refused = await tryInvoice(
      creditBody(
        original,
        [0, 1].map((index) => ({
          lineId: lineAt(lines, index),
          netAmountMinor: 5000,
        })),
      ),
    );
    expect(refused).toMatchObject({
      code: 422,
      response: { code: "credit_note_exceeds_original" },
    });
    expect(refused).not.toHaveProperty("response.creditLimit");
  });

  test("a cent left on a line that charges no VAT is not rounding", async () => {
    const original = await sentLines([{ net: 10_000, vat: "outside_scope" }]);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    await issue(
      await creditByHand(original, [{ net: 9999, vat: "outside_scope" }]),
    );
    expect(await act(replacementInvoiceId, "finalize")).toMatchObject({
      code: 409,
      response: { code: "correction_credit_note_first" },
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

    // Back in draft it is neither changed nor deleted, only issued again.
    expect(await act(exempt, "revert_to_draft")).toEqual({ id: exempt });
    await expectCreditFirst(replacementInvoiceId, "finalize it again first");
    expect(await remove(exempt)).toHaveProperty("code");
    await issue(exempt);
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

  test("a credit note over the whole total without VAT is voided and issued again with it", async () => {
    // 100.00 and 19.00 VAT, credited as 119.00 without VAT.
    const original = await sentLines([{ net: 10_000, vat: "standard" }]);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    const exempt = await creditByHand(original, [
      { net: 11_900, vat: "exempt" },
    ]);
    await issue(exempt);
    await expectCreditFirst(replacementInvoiceId, "do not state its VAT");
    expect((await read(replacementInvoiceId)).replacementIssue).toEqual({
      type: "correct_the_vat",
      invoiceId: original,
    });

    expect(await act(exempt, "void")).toEqual({ id: exempt });
    const right = await creditByHand(original, [
      { net: 10_000, vat: "standard" },
    ]);
    await issue(right);
    await issue(replacementInvoiceId);
    expect(await owed([original, exempt, right, replacementInvoiceId])).toBe(
      11_900,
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

  /** A sent invoice whose correction is left with the replacement alone. */
  const waitingReplacement = async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    const lines = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { eq: original } },
      columns: { id: true, netAmount: true, timeEntryId: true },
    });
    const lineOf = (work: SafeId<"timeEntry">) =>
      lines.find(({ timeEntryId }) => timeEntryId === work) ??
      panic("The work is on no line");
    return {
      hour,
      other,
      original,
      replacementInvoiceId,
      hourLine: lineOf(hour),
      otherLine: lineOf(other),
    };
  };

  const expectLinesMixed = async (creditNoteId: SafeId<"invoice">) => {
    expect(await act(creditNoteId, "finalize")).toMatchObject({
      code: 409,
      response: {
        code: "credit_note_lines_mixed",
        hint: expect.stringContaining("credit note of their own"),
      },
    });
    expect(await stored(creditNoteId)).toEqual({
      status: "draft",
      invoiceNumber: null,
      finalizedAt: null,
    });
  };

  test("a credit note for a whole line takes no line written by hand while a replacement waits", async () => {
    const { original, replacementInvoiceId, hourLine, otherLine } =
      await waitingReplacement();
    const whole = [{ type: "full", lineId: otherLine.id }] as const;
    const mixed = await creditByHand(
      original,
      [{ net: hourLine.netAmount, vat: "exempt" }],
      whole,
    );
    await expectLinesMixed(mixed);
    expect(await remove(mixed)).not.toHaveProperty("code");

    // On a note of its own the wrong VAT can still be taken back, whichever
    // note comes first.
    const exempt = await creditByHand(original, [
      { net: hourLine.netAmount, vat: "exempt" },
    ]);
    await issue(exempt);
    const final = await creditByHand(original, [], whole);
    await issue(final);
    await expectCreditFirst(replacementInvoiceId, "void it with");
    expect((await read(replacementInvoiceId)).replacementIssue).toEqual({
      type: "correct_the_vat",
      invoiceId: original,
    });
    expect(await act(exempt, "void")).toEqual({ id: exempt });
    const right = await creditByHand(original, [
      { net: hourLine.netAmount, vat: "standard" },
    ]);
    await issue(right);
    await issue(replacementInvoiceId);
    expect(
      await owed([original, exempt, final, right, replacementInvoiceId]),
    ).toBe(INVOICE_GROSS);
  });

  test("an invoice with an issued credit note is not corrected, so no replacement waits for a mixed one", async () => {
    const { original } = await sentInvoice();
    const [first, second] = await linesOf(original);
    if (first === undefined || second === undefined) {
      panic("Expected two lines");
    }
    // Without a replacement the lines may stand together.
    const mixed = await creditByHand(
      original,
      [{ net: first.netAmount, vat: "standard" }],
      [{ type: "full", lineId: second.id }],
    );
    await issue(mixed);
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "issued_credit_note",
    });
    expect(await tryCorrect(original)).toMatchObject({
      code: 409,
      response: { code: "invoice_removal_blocked" },
    });
    expect((await read(mixed)).creditNoteReplacement).toBeNull();
  });

  // 200.00 and 300.00, the second credited whole.
  test.each([
    { net: 23_800, vat: "exempt", states: "exempt" },
    { net: 20_000, vat: "exempt", states: "exempt" },
    { net: 10_000, vat: "outside_scope", states: "outside_scope" },
  ] as const)(
    "$net $vat by hand beside a whole line is refused where the original states 19 %",
    async ({ net, vat, states }) => {
      const original = await sentLines([
        { net: 20_000, vat: "standard" },
        { net: 30_000, vat: "standard" },
      ]);
      const mixed = await creditByHand(
        original,
        [{ net, vat }],
        [{ type: "full", lineId: lineAt(await linesOf(original), 1) }],
      );
      expect(await act(mixed, "finalize")).toMatchObject({
        code: 409,
        response: {
          code: "credit_note_lines_mixed",
          hint: expect.stringContaining(
            `Line 2 states ${states}; the original's lines state domestic_vat at 19 %.`,
          ),
        },
      });
      expect(await stored(mixed)).toEqual({
        status: "draft",
        invoiceNumber: null,
        finalizedAt: null,
      });
    },
  );

  test("another rate by hand beside a whole line is refused until it is the original's", async () => {
    const original = await sentLines([
      { net: 20_000, vat: "standard" },
      { net: 30_000, vat: "standard" },
    ]);
    const note = await creditByHand(
      original,
      [{ net: 10_000, vat: "standard" }],
      [{ type: "full", lineId: lineAt(await linesOf(original), 1) }],
    );
    const byHand = lineAt(await linesOf(note), 1);
    await changeLine(note, byHand, { vatRateBps: 700 });
    expect(await act(note, "finalize")).toMatchObject({
      response: {
        code: "credit_note_lines_mixed",
        hint: expect.stringContaining("Line 2 states domestic_vat at 7 %"),
      },
    });
    await changeLine(note, byHand, { vatRateBps: 1900 });
    await issue(note);
  });

  test.each([
    { name: "all of the rest", vats: ["standard", "standard"], net: 20_000 },
    { name: "a part of the rest", vats: ["standard", "standard"], net: 10_000 },
    { name: "a cent less", vats: ["standard", "standard"], net: 19_999 },
    { name: "no VAT at all", vats: ["exempt", "exempt"], net: 20_000 },
    { name: "two kinds of VAT", vats: ["standard", "exempt"], net: 20_000 },
  ] as const)(
    "a whole line and an amount by hand with the original's VAT are issued: $name",
    async ({ vats: [first, second], net }) => {
      const original = await sentLines([
        { net: 20_000, vat: first },
        { net: 30_000, vat: second },
      ]);
      await issue(
        await creditByHand(
          original,
          [{ net, vat: first }],
          [{ type: "full", lineId: lineAt(await linesOf(original), 1) }],
        ),
      );
    },
  );

  test("a whole line is credited beside an earlier credit note with other VAT", async () => {
    const original = await sentLines([
      { net: 20_000, vat: "standard" },
      { net: 30_000, vat: "standard" },
    ]);
    const exempt = await creditByHand(original, [
      { net: 20_000, vat: "exempt" },
    ]);
    await issue(exempt);
    await issue(
      await creditByHand(
        original,
        [],
        [{ type: "full", lineId: lineAt(await linesOf(original), 1) }],
      ),
    );
    expect(await act(exempt, "void")).toEqual({ id: exempt });
  });

  test("a whole line beside an amount credits with the original's VAT, and not with another", async () => {
    const { original, replacementInvoiceId, hourLine, otherLine } =
      await waitingReplacement();
    const part = await creditByHand(
      original,
      [],
      [
        { type: "full", lineId: otherLine.id },
        { type: "amount", lineId: hourLine.id, netAmountMinor: 5000 },
      ],
    );
    const amountLine = await testDb.query.invoiceLines.findFirst({
      where: {
        invoiceId: { eq: part },
        amountCreditedLineId: { eq: hourLine.id },
      },
      columns: { id: true },
    });
    const lineId = amountLine?.id ?? panic("The amount is on no line");
    await changeLine(part, lineId, {
      vatRateBps: 0,
      vatTreatment: "exempt",
      exemptionReason: "§ 4 Nr. 11 UStG",
    });
    await expectLinesMixed(part);
    await changeLine(part, lineId, {
      vatRateBps: 700,
      vatTreatment: "domestic_vat",
    });
    await expectLinesMixed(part);
    await changeLine(part, lineId, { vatRateBps: 1900 });
    await issue(part);

    // The part is final, and the rest still completes it.
    await expectCreditFirst(replacementInvoiceId, original);
    const rest = await creditNote(original, [
      { lineId: hourLine.id, netAmountMinor: hourLine.netAmount - 5000 },
    ]);
    await issue(rest);
    await issue(replacementInvoiceId);
  });

  test("work credited a cent short of its net is freed by crediting its whole line", async () => {
    const { hour, original, replacementInvoiceId, hourLine, otherLine } =
      await waitingReplacement();
    await issue(
      await creditByHand(
        original,
        [],
        [{ type: "full", lineId: otherLine.id }],
      ),
    );
    const parts: SafeId<"invoice">[] = [];
    for (const netAmountMinor of [5008, 5008, 9983]) {
      const part = await creditNote(original, [
        { lineId: hourLine.id, netAmountMinor },
      ]);
      await issue(part);
      parts.push(part);
    }
    await issue(replacementInvoiceId);
    expect(await act(replacementInvoiceId, "void")).toEqual({
      id: replacementInvoiceId,
    });

    expect(await placeOf(hour)).toEqual(on(original));
    expect((await read(original)).removal).toMatchObject({
      reason: "credit_note_keeps_work",
      nextStep: expect.stringContaining("Void every credit note"),
    });
    for (const part of parts) {
      expect(await act(part, "void")).toEqual({ id: part });
    }
    await issue(
      await creditByHand(original, [], [{ type: "full", lineId: hourLine.id }]),
    );
    expect(await placeOf(hour)).toEqual(FREE);
  });

  test("work credited by hand on a credit note that stays is written by hand on a new invoice", async () => {
    const { hour, other, original, replacementInvoiceId, hourLine, otherLine } =
      await waitingReplacement();
    await issuedEarlier(replacementInvoiceId);
    expect(await act(replacementInvoiceId, "void")).toEqual({
      id: replacementInvoiceId,
    });
    // One line credited whole makes the note final, the hour by hand on it.
    const note = await creditByHand(
      original,
      [{ net: hourLine.netAmount, vat: "standard" }],
      [{ type: "full", lineId: otherLine.id }],
    );
    await issue(note);

    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      FREE,
    ]);
    expect(await act(note, "void")).toMatchObject({
      response: { code: "credit_note_released_work" },
    });
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "credited_work_kept",
      nextStep: expect.stringContaining("write it by hand"),
    });
    expect(await owed([original, note, replacementInvoiceId])).toBe(0);
  });

  test("work of a stored credit note with a whole line and an amount without VAT is billed on a new invoice", async () => {
    const { hour, other, original, replacementInvoiceId, hourLine, otherLine } =
      await waitingReplacement();
    // Such lines are no longer issued together. As an earlier version stored
    // them: no replacement waits, and the original seems to state their VAT.
    const replaces = async (correctsInvoiceId: SafeId<"invoice"> | null) =>
      await testDb
        .update(invoices)
        .set({ correctsInvoiceId })
        .where(eq(invoices.id, replacementInvoiceId));
    const originalStates = async (
      vat: Pick<
        typeof invoiceLines.$inferInsert,
        "vatRateBps" | "vatTreatment"
      >,
    ) =>
      await testDb
        .update(invoiceLines)
        .set(vat)
        .where(eq(invoiceLines.id, hourLine.id));
    await replaces(null);
    await originalStates({ vatRateBps: 0, vatTreatment: "exempt" });
    const note = await creditByHand(
      original,
      [{ net: hourLine.netAmount * 1.19, vat: "exempt" }],
      [{ type: "full", lineId: otherLine.id }],
    );
    await issue(note);
    await originalStates({ vatRateBps: 1900, vatTreatment: "domestic_vat" });
    await replaces(original);
    expect(await owed([original, note])).toBe(0);

    await expectCreditFirst(
      replacementInvoiceId,
      "that can no longer be voided state other VAT than it does. Delete this invoice",
    );
    expect((await read(replacementInvoiceId)).replacementIssue).toEqual({
      type: "vat_is_final",
      invoiceId: original,
    });
    expect((await read(note)).creditNoteReplacement).toMatchObject({
      type: "vat_is_final",
      invoiceId: replacementInvoiceId,
    });
    expect(await act(note, "void")).toMatchObject({
      code: 409,
      response: {
        code: "credit_note_released_work",
        hint: expect.stringContaining("on a new invoice"),
      },
    });

    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    // The whole line's work is billable again; the hour is written by hand.
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      FREE,
    ]);
    const next = await writeLines(
      await invoice({
        timeEntryIds: [other],
        currency: "EUR",
        invoiceNumber: undefined,
        sellerProfileId: vatSeller(),
        taxableSupplyDate: "2026-09-30",
      }),
      [{ net: hourLine.netAmount, vat: "standard" }],
    );
    await testDb
      .update(invoices)
      .set(ISSUABLE_BUYER_PARTICULARS)
      .where(eq(invoices.id, next));
    await issue(next);
    expect(await placeOf(other)).toEqual(on(next));
    expect(await owed([next])).toBe(INVOICE_GROSS);
    expect(await owed([original, note, next])).toBe(INVOICE_GROSS);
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
