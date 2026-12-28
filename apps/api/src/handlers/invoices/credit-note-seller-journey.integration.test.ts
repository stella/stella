import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { invoices, sellerProfiles } from "@/api/db/schema";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import type { SafeId } from "@/api/lib/branded-types";
import {
  openCorrectionJourneys,
  openInvoiceJourneys,
} from "@/api/tests/helpers/invoice-journeys";
import {
  ISSUABLE_SELLER_PARTICULARS,
  removeIssuingSeller,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each journey runs about a dozen handler transactions
setDefaultTimeout(120_000);
let testDb: TestDatabase;
let otherSellerId: SafeId<"sellerProfile">;
/** Its VAT currency is not the invoices' euro. */
let czechSellerId: SafeId<"sellerProfile">;
const journeys = openInvoiceJourneys();
const { contextFor, invoice, issue, tryInvoice } = journeys;

describe("a credit note has the seller of its original", () => {
  const { act, correct, sentInvoice } = openCorrectionJourneys(journeys);

  beforeAll(async () => {
    const fixture = journeys.fixture();
    ({ testDb } = fixture);
    otherSellerId = await seedSellerProfile(testDb, fixture.ids.orgA, {
      legalName: "Kanzlei Spree",
      ...ISSUABLE_SELLER_PARTICULARS,
      country: "DE",
      defaultCurrency: "EUR",
      vatPayer: true,
      vatId: "DE987654321",
    });
    czechSellerId = await seedSellerProfile(testDb, fixture.ids.orgA, {
      legalName: "Kancelář Vltava",
      ...ISSUABLE_SELLER_PARTICULARS,
      country: "CZ",
      defaultCurrency: "CZK",
      vatPayer: true,
      vatId: "CZ12345678",
    });
  });
  afterAll(async () => {
    await removeIssuingSeller(testDb, otherSellerId);
    await removeIssuingSeller(testDb, czechSellerId);
  });

  const sellerOf = async (invoiceId: SafeId<"invoice">) =>
    (
      (await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { sellerProfileId: true },
      })) ?? panic("The invoice is gone")
    ).sellerProfileId;

  const sellerFor = async (invoiceId: SafeId<"invoice">) =>
    (await sellerOf(invoiceId)) ?? panic("The invoice names no seller");

  const update = async (
    invoiceId: SafeId<"invoice">,
    body: Record<string, unknown>,
  ) =>
    await updateInvoice.handler(
      contextFor(updateInvoice.handler, body, { invoiceId }),
    );

  /** Stored as an earlier version let it be. */
  const storeSeller = async (
    invoiceId: SafeId<"invoice">,
    sellerProfileId: SafeId<"sellerProfile"> | null,
  ) => {
    await testDb
      .update(invoices)
      .set({ sellerProfileId })
      .where(eq(invoices.id, invoiceId));
  };

  const draftCreditNote = async () => {
    const { original } = await sentInvoice();
    const { creditNoteId } = await correct(original);
    return { original, creditNoteId, sellerId: await sellerFor(original) };
  };

  /** Refused, naming the seller to set. */
  const refusedFor = (sellerId: SafeId<"sellerProfile">) => ({
    code: 409,
    response: {
      code: "credit_note_seller_differs",
      hint: expect.stringContaining(sellerId),
    },
  });

  test("a new credit note takes its original's seller, and another one is refused", async () => {
    const { original } = await sentInvoice();
    const sellerId = await sellerFor(original);
    const credit = {
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
    };
    expect(
      await tryInvoice({ ...credit, sellerProfileId: otherSellerId }),
    ).toMatchObject(refusedFor(sellerId));
    expect(await sellerOf(await invoice(credit))).toBe(sellerId);
    expect(
      await sellerOf(await invoice({ ...credit, sellerProfileId: sellerId })),
    ).toBe(sellerId);

    await storeSeller(original, null);
    expect(
      await sellerOf(
        await invoice({ ...credit, sellerProfileId: otherSellerId }),
      ),
    ).toBeNull();
  });

  test("another seller, or none, is refused and the draft keeps its own", async () => {
    const { creditNoteId, sellerId } = await draftCreditNote();
    expect(await sellerOf(creditNoteId)).toBe(sellerId);
    for (const sellerProfileId of [otherSellerId, null]) {
      expect(await update(creditNoteId, { sellerProfileId })).toMatchObject(
        refusedFor(sellerId),
      );
    }
    expect(await sellerOf(creditNoteId)).toBe(sellerId);
  });

  test("a draft with another seller is not issued, stays editable and is issued once set back", async () => {
    const { creditNoteId, sellerId } = await draftCreditNote();
    await storeSeller(creditNoteId, otherSellerId);

    expect(await act(creditNoteId, "finalize")).toMatchObject(
      refusedFor(sellerId),
    );
    expect(await update(creditNoteId, { notes: "Checked" })).toEqual({
      id: creditNoteId,
    });
    expect(await update(creditNoteId, { sellerProfileId: sellerId })).toEqual({
      id: creditNoteId,
    });
    await issue(creditNoteId);
  });

  test("the way back stays open when the original's seller is archived", async () => {
    const { creditNoteId, sellerId } = await draftCreditNote();
    await storeSeller(creditNoteId, otherSellerId);
    const archive = async (archivedAt: Date | null) => {
      await testDb
        .update(sellerProfiles)
        .set({ archivedAt })
        .where(eq(sellerProfiles.id, sellerId));
    };
    await archive(new Date("2026-10-07T08:00:00Z"));
    try {
      const plain = await invoice({ currency: "EUR" });
      expect(await update(plain, { sellerProfileId: sellerId })).toMatchObject({
        code: 400,
        response: { code: "seller_profile_not_found" },
      });
      expect(await update(creditNoteId, { sellerProfileId: sellerId })).toEqual(
        { id: creditNoteId },
      );
      await issue(creditNoteId);
    } finally {
      await archive(null);
    }
  });

  test("a draft becomes a credit note only with the original's seller", async () => {
    const { original } = await sentInvoice();
    const sellerId = await sellerFor(original);
    const draft = await invoice({
      currency: "EUR",
      sellerProfileId: otherSellerId,
    });
    const credit = {
      documentType: "credit_note",
      originalInvoiceId: original,
    };
    expect(await update(draft, credit)).toMatchObject(refusedFor(sellerId));
    expect(
      await update(draft, { ...credit, sellerProfileId: sellerId }),
    ).toEqual({ id: draft });
  });

  test("a credit note moves to another seller's invoice only with that seller", async () => {
    const first = await sentInvoice();
    const second = await sentInvoice();
    const firstSellerId = await sellerFor(first.original);
    await storeSeller(second.original, otherSellerId);
    const creditNoteId = await invoice({
      documentType: "credit_note",
      originalInvoiceId: first.original,
      currency: "EUR",
    });
    const identity = async () =>
      await testDb.query.invoices.findFirst({
        where: { id: { eq: creditNoteId } },
        columns: { originalInvoiceId: true, sellerProfileId: true },
      });
    const move = { originalInvoiceId: second.original };

    expect(await update(creditNoteId, move)).toMatchObject(
      refusedFor(otherSellerId),
    );
    expect(await identity()).toEqual({
      originalInvoiceId: first.original,
      sellerProfileId: firstSellerId,
    });
    const together = { ...move, sellerProfileId: otherSellerId };
    expect(await update(creditNoteId, together)).toEqual({ id: creditNoteId });
    expect(await identity()).toEqual(together);
  });

  test("a wrong seller is named before the exchange rate of its country", async () => {
    const { creditNoteId, sellerId } = await draftCreditNote();
    await storeSeller(creditNoteId, czechSellerId);
    expect(await act(creditNoteId, "finalize")).toMatchObject(
      refusedFor(sellerId),
    );
  });

  test("a changed or no longer issuable draft is refused for that, not for its seller", async () => {
    const { creditNoteId } = await draftCreditNote();
    await storeSeller(creditNoteId, czechSellerId);
    expect(
      await transitionInvoice.handler(
        contextFor(
          transitionInvoice.handler,
          { action: "finalize", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" },
          { invoiceId: creditNoteId },
        ),
      ),
    ).toMatchObject({ code: 409, response: { code: "version_conflict" } });
    await testDb
      .update(invoices)
      .set({ status: "void" })
      .where(eq(invoices.id, creditNoteId));
    expect(await act(creditNoteId, "finalize")).toMatchObject({
      response: { code: "invoice_transition_unavailable" },
    });
  });

  test("an original without a seller binds no credit note", async () => {
    const { original, creditNoteId } = await draftCreditNote();
    await storeSeller(original, null);
    expect(
      await update(creditNoteId, { sellerProfileId: otherSellerId }),
    ).toEqual({ id: creditNoteId });
  });

  test("a credit note issued with another seller is issued again as it was", async () => {
    const { original } = await sentInvoice();
    const creditNoteId = await invoice({
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
      invoiceNumber: undefined,
      invoiceDate: "2026-10-05",
      taxableSupplyDate: "2026-10-05",
    });
    await issue(creditNoteId);
    await storeSeller(creditNoteId, otherSellerId);
    expect(await act(creditNoteId, "revert_to_draft")).toEqual({
      id: creditNoteId,
    });
    await issue(creditNoteId);
    expect(await sellerOf(creditNoteId)).toBe(otherSellerId);
  });
});
