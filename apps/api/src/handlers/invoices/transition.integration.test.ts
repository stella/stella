import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { user as authUser } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  expenses,
  featureEnrolments,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  numberSeries,
  sellerProfiles,
  timeEntries,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { AuditEvent } from "@/api/lib/audit-log";
import { VatRateUnavailableError } from "@/api/lib/billing/vat-exchange-rates";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
  removeIssuingSeller,
  seedIssuingSeller,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";
import { afterReading } from "@/api/tests/helpers/read-invoice-transition";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import deleteInvoice from "./delete";
import transitionInvoice, { createTransitionInvoice } from "./transition";
import updateInvoice from "./update";

setDefaultTimeout(120_000);

type TransitionCtx = Parameters<typeof transitionInvoice.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;

const seededInvoiceIds: SafeId<"invoice">[] = [];
const seededTimeEntryIds: SafeId<"timeEntry">[] = [];
const seededSeriesIds: SafeId<"numberSeries">[] = [];
const seededExpenseIds: SafeId<"expense">[] = [];
const seededSellerIds: SafeId<"sellerProfile">[] = [];
/** The seller every seeded invoice is issued by unless a test says otherwise. */
let issuingSellerId: SafeId<"sellerProfile">;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;

  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1]));
  await testDb
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
  issuingSellerId = await seedIssuingSeller(testDb, ids.orgA);
});

afterAll(async () => {
  try {
    if (seededSeriesIds.length > 0) {
      await testDb
        .delete(numberSeries)
        .where(inArray(numberSeries.id, seededSeriesIds));
    }
    if (seededTimeEntryIds.length > 0) {
      await testDb
        .delete(timeEntries)
        .where(inArray(timeEntries.id, seededTimeEntryIds));
    }
    if (seededExpenseIds.length > 0) {
      await testDb
        .delete(expenses)
        .where(inArray(expenses.id, seededExpenseIds));
    }
    if (seededInvoiceIds.length > 0) {
      await testDb
        .delete(invoices)
        .where(inArray(invoices.id, seededInvoiceIds));
    }
    if (seededSellerIds.length > 0) {
      await testDb
        .delete(sellerProfiles)
        .where(inArray(sellerProfiles.id, seededSellerIds));
    }
    await removeIssuingSeller(testDb, issuingSellerId);
  } finally {
    await releaseRlsFixture();
  }
});

describe("invoice transition integration", () => {
  test("finalizes a draft invoice and rejects a repeated finalize", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });

    const firstResult = await runTransition(invoiceId, "finalize");
    const secondResult = await runTransition(invoiceId, "finalize");

    expect(firstResult).toEqual({ id: invoiceId });
    expect(secondResult).toEqual({
      code: 409,
      response: {
        code: "invoice_transition_unavailable",
        message: "Cannot finalize invoice from its current status",
      },
    });
    expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
  });

  test("finalizes a reverse charge only with the buyer's VAT ID", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb.insert(invoiceLines).values({
      id: createSafeId<"invoiceLine">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceId,
      position: 0,
      description: "Legal advice",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(10_000),
      vatRateBps: 0,
      vatTreatment: "reverse_charge",
      netAmount: cents(10_000),
      vatAmount: cents(0),
      grossAmount: cents(10_000),
      source: "manual",
    });

    expect(await runTransition(invoiceId, "finalize")).toMatchObject({
      code: 409,
      response: {
        code: "invoice_buyer_vat_id_missing",
        issues: [
          expect.objectContaining({
            path: "buyer.vatId",
            code: "invoice_buyer_vat_id_missing",
          }),
        ],
      },
    });
    await testDb
      .update(invoices)
      .set({ buyerVatId: "DE123456789" })
      .where(eq(invoices.id, invoiceId));
    expect(await runTransition(invoiceId, "finalize")).toEqual({
      id: invoiceId,
    });
    expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.FINALIZED);
  });

  test("keeps a foreign-currency Slovak invoice in draft when the official rate is unavailable", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "Kancelária Dunaj",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "SK1234567890",
      vatPayer: true,
      country: "SK",
      defaultCurrency: "USD",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({ sellerProfileId })
      .where(eq(invoices.id, invoiceId));
    await testDb.insert(invoiceLines).values({
      id: createSafeId<"invoiceLine">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceId,
      position: 0,
      description: "Právna konzultácia",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(10_000),
      vatRateBps: 2300,
      vatTreatment: "domestic_vat",
      netAmount: cents(10_000),
      vatAmount: cents(2300),
      grossAmount: cents(12_300),
      source: "manual",
    });
    await testDb
      .update(invoices)
      .set({ vatAmount: cents(2300) })
      .where(eq(invoices.id, invoiceId));

    const failingHandler = createTransitionInvoice({
      rateSource: async () =>
        Result.err(
          new VatRateUnavailableError({ message: "sensitive upstream detail" }),
        ),
    });
    expect(
      await failingHandler.handler(
        asTestRaw<Parameters<typeof failingHandler.handler>[0]>(
          await afterReading(
            createContext({ invoiceId, action: "finalize", auditEvents: [] }),
          ),
        ),
      ),
    ).toEqual({
      code: 503,
      response: {
        code: "upstream_unavailable",
        message: "The official VAT exchange-rate service is unavailable",
        hint: "Retry finalizing later; no changes were made to the invoice.",
      },
    });
    expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.DRAFT);
    await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test("refinalizing legacy totals reads VAT and records the seller's VAT status without rewriting the issued content", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "Legacy invoice seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "SK1234567890",
      vatPayer: true,
      country: "SK",
      defaultCurrency: "USD",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    try {
      await testDb
        .update(invoices)
        .set({
          sellerProfileId,
          finalizedAt: new Date("2025-01-02T00:00:00Z"),
          taxableSupplyDate: "2026-06-23",
          netAmount: null,
          vatAmount: null,
          totalAmount: cents(12_300),
        })
        .where(eq(invoices.id, invoiceId));
      await testDb.insert(invoiceLines).values({
        id: createSafeId<"invoiceLine">(),
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        invoiceId,
        position: 0,
        description: "Issued legal services",
        quantity: "1.0000",
        unit: "h",
        unitPrice: cents(10_000),
        vatRateBps: 2300,
        vatTreatment: "domestic_vat",
        netAmount: cents(10_000),
        vatAmount: cents(2300),
        grossAmount: cents(12_300),
        source: "manual",
      });
      const readDocument = async () =>
        await testDb.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          with: { lines: true },
        });
      const beforeRefusal = await readDocument();
      const auditEvents: AuditEvent[] = [];
      expect(await runTransition(invoiceId, "finalize", auditEvents)).toEqual({
        code: 409,
        response: {
          message:
            "This issued invoice states VAT in USD without the official exchange rate to EUR",
          hint: "Its issued content cannot change: issue a credit note for it and a corrected invoice.",
        },
      });
      expect(await readDocument()).toEqual(beforeRefusal);
      expect(auditEvents).toEqual([]);

      await testDb
        .update(invoices)
        .set({ currency: "EUR" })
        .where(eq(invoices.id, invoiceId));
      const beforeFinalize = await readDocument();
      if (beforeFinalize === undefined) {
        panic("The issued invoice must exist before re-finalizing");
      }
      expect(beforeFinalize).toMatchObject({
        netAmount: null,
        vatAmount: null,
        totalAmount: cents(12_300),
      });
      expect(beforeFinalize.lines).toHaveLength(1);
      expect(beforeFinalize.lines.at(0)?.vatAmount).toBe(cents(2300));
      expect(await runTransition(invoiceId, "finalize")).toEqual({
        id: invoiceId,
      });
      // The issue records its seller's VAT status: a VAT payer now, and none
      // recorded by the legacy issue, so the invoice counts as a VAT payer's.
      expect(beforeFinalize.issuedSellerVatPayer).toBeNull();
      expect(await readDocument()).toEqual({
        ...beforeFinalize,
        status: INVOICE_STATUS.FINALIZED,
        issuedSellerVatPayer: true,
        updatedAt: expect.any(Date),
      });
    } finally {
      await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
      await testDb
        .delete(sellerProfiles)
        .where(eq(sellerProfiles.id, sellerProfileId));
    }
  });

  test("keys a Polish rate to the issue date of an invoice issued before the supply (art. 31a ust. 2)", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "PL seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "PL3607739190",
      vatPayer: true,
      country: "PL",
      defaultCurrency: "EUR",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({
        sellerProfileId,
        currency: "EUR",
        invoiceDate: "2026-06-10",
        taxableSupplyDate: "2026-06-22",
      })
      .where(eq(invoices.id, invoiceId));
    await seedVatLine(invoiceId, 10_000);
    const requested: string[] = [];
    const handler = createTransitionInvoice({
      rateSource: async ({ referenceDate }) => {
        requested.push(referenceDate);
        return Result.ok({
          rate: "4.250000000000",
          source: "NBP",
          effectiveDate: "2026-06-09",
          sourceReference: "110/A/NBP/2026",
        });
      },
    });
    const context = asTestRaw<Parameters<typeof handler.handler>[0]>(
      await afterReading(
        createContext({ invoiceId, action: "finalize", auditEvents: [] }),
      ),
    );
    expect(await handler.handler(context)).toEqual({ id: invoiceId });
    expect(requested).toEqual(["2026-06-10"]);
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { vatExchangeRateTaxPoint: true },
      }),
    ).toEqual({ vatExchangeRateTaxPoint: "2026-06-22" });
    await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test("lines whose VAT offsets to a zero total still resolve and store the rate", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "CZ seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "CZ12345678",
      vatPayer: true,
      country: "CZ",
      defaultCurrency: "EUR",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({
        sellerProfileId,
        currency: "EUR",
        vatAmount: cents(0),
        taxableSupplyDate: "2026-06-23",
      })
      .where(eq(invoices.id, invoiceId));
    await seedVatLine(invoiceId, 10_000);
    await seedVatLine(invoiceId, -10_000);
    let calls = 0;
    const handler = createTransitionInvoice({
      rateSource: async () => {
        calls += 1;
        return Result.ok({
          rate: "24.330000000000",
          source: "CNB",
          effectiveDate: "2026-06-22",
          sourceReference: null,
        });
      },
    });
    const context = asTestRaw<Parameters<typeof handler.handler>[0]>(
      await afterReading(
        createContext({ invoiceId, action: "finalize", auditEvents: [] }),
      ),
    );
    expect(await handler.handler(context)).toEqual({ id: invoiceId });
    expect(calls).toBe(1);
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { vatExchangeRate: true },
      }),
    ).toEqual({ vatExchangeRate: "24.330000000000" });
    await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test("finalizes a zero-VAT foreign-currency invoice without requesting a rate", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "Reverse charge seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "CZ12345678",
      vatPayer: true,
      country: "CZ",
      defaultCurrency: "EUR",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({
        sellerProfileId,
        currency: "EUR",
        vatAmount: cents(0),
        taxableSupplyDate: "2026-06-23",
      })
      .where(eq(invoices.id, invoiceId));
    let calls = 0;
    const handler = createTransitionInvoice({
      rateSource: async () => {
        calls += 1;
        throw new Error("rate source must not be called");
      },
    });
    expect(
      await handler.handler(
        asTestRaw<Parameters<typeof handler.handler>[0]>(
          await afterReading(
            createContext({ invoiceId, action: "finalize", auditEvents: [] }),
          ),
        ),
      ),
    ).toEqual({ id: invoiceId });
    expect(calls).toBe(0);
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { vatExchangeRate: true },
      }),
    ).toEqual({ vatExchangeRate: null });
    await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test.each([
    { country: "CZ", currency: "EUR", source: "CNB", reference: null },
    { country: "SK", currency: "USD", source: "ECB", reference: null },
    {
      country: "PL",
      currency: "EUR",
      source: "NBP",
      reference: "001/A/NBP/2026",
    },
  ] as const)(
    "stores the official $source rate for a $country VAT invoice",
    async (sample) => {
      const sellerProfileId = createSafeId<"sellerProfile">();
      await testDb.insert(sellerProfiles).values({
        id: sellerProfileId,
        organizationId: ids.orgA,
        legalName: `${sample.country} seller`,
        ...ISSUABLE_SELLER_PARTICULARS,
        // A Polish seller is identified by a valid NIP.
        vatId:
          sample.country === "PL"
            ? "PL3607739190"
            : `${sample.country}12345678`,
        vatPayer: true,
        country: sample.country,
        defaultCurrency: sample.currency,
      });
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
      await testDb
        .update(invoices)
        .set({
          sellerProfileId,
          currency: sample.currency,
          // A stale stored total: the rate decision must read the lines.
          vatAmount: cents(0),
          taxableSupplyDate: "2026-06-22",
        })
        .where(eq(invoices.id, invoiceId));
      await seedVatLine(invoiceId, 10_000);
      const handler = createTransitionInvoice({
        rateSource: async () =>
          Result.ok({
            rate: "24.750000000000",
            source: sample.source,
            effectiveDate: "2026-06-19",
            sourceReference: sample.reference,
          }),
      });
      const context = asTestRaw<Parameters<typeof handler.handler>[0]>(
        await afterReading(
          createContext({ invoiceId, action: "finalize", auditEvents: [] }),
        ),
      );
      expect(await handler.handler(context)).toEqual({ id: invoiceId });
      expect(
        await testDb.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: {
            vatExchangeRate: true,
            vatExchangeRateSource: true,
            vatExchangeRateDate: true,
            vatExchangeRateReference: true,
            vatExchangeRateTaxPoint: true,
          },
        }),
      ).toEqual({
        vatExchangeRate: "24.750000000000",
        vatExchangeRateSource: sample.source,
        vatExchangeRateDate: "2026-06-19",
        vatExchangeRateReference: sample.reference,
        vatExchangeRateTaxPoint: "2026-06-22",
      });
      if (sample.country === "CZ") {
        expect(await runTransition(invoiceId, "revert_to_draft")).toEqual({
          id: invoiceId,
        });
        // An issued invoice keeps its content: reverting keeps the rate, and
        // finalizing again restores the same document without a new rate.
        const readRate = async () =>
          await testDb.query.invoices.findFirst({
            where: { id: { eq: invoiceId } },
            columns: { vatExchangeRate: true, vatExchangeRateSource: true },
          });
        expect(await readRate()).toEqual({
          vatExchangeRate: "24.750000000000",
          vatExchangeRateSource: sample.source,
        });
        // The first issue stored the rate, so the draft is read again.
        expect(await handler.handler(await afterReading(context))).toEqual({
          id: invoiceId,
        });
        expect(await readRate()).toEqual({
          vatExchangeRate: "24.750000000000",
          vatExchangeRateSource: sample.source,
        });
      }
      await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
      await testDb
        .delete(sellerProfiles)
        .where(eq(sellerProfiles.id, sellerProfileId));
    },
  );

  test("refuses finalization when a rate input changes during resolution", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "Concurrent seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "CZ12345678",
      vatPayer: true,
      country: "CZ",
      defaultCurrency: "EUR",
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({ sellerProfileId, currency: "EUR", vatAmount: cents(2100) })
      .where(eq(invoices.id, invoiceId));
    await seedVatLine(invoiceId, 10_000);
    const handler = createTransitionInvoice({
      rateSource: async () => {
        await testDb
          .update(invoices)
          .set({ invoiceDate: "2026-06-24" })
          .where(eq(invoices.id, invoiceId));
        return Result.ok({
          rate: "24.75",
          source: "CNB",
          effectiveDate: "2026-06-23",
          sourceReference: null,
        });
      },
    });
    expect(
      await handler.handler(
        asTestRaw<Parameters<typeof handler.handler>[0]>(
          await afterReading(
            createContext({ invoiceId, action: "finalize", auditEvents: [] }),
          ),
        ),
      ),
    ).toMatchObject({ code: 409 });
    expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.DRAFT);
    await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test("refuses a foreign-currency credit note before requesting a rate", async () => {
    const sellerProfileId = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: sellerProfileId,
      organizationId: ids.orgA,
      legalName: "Credit seller",
      ...ISSUABLE_SELLER_PARTICULARS,
      vatId: "CZ12345678",
      vatPayer: true,
      country: "CZ",
      defaultCurrency: "EUR",
    });
    const originalInvoiceId = await seedInvoice({
      status: INVOICE_STATUS.FINALIZED,
    });
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
    await testDb
      .update(invoices)
      .set({
        documentType: "credit_note",
        originalInvoiceId,
        sellerProfileId,
        currency: "EUR",
        vatAmount: cents(2100),
      })
      .where(eq(invoices.id, invoiceId));
    await seedVatLine(invoiceId, -10_000);
    let calls = 0;
    const handler = createTransitionInvoice({
      rateSource: async () => {
        calls += 1;
        return Result.ok({
          rate: "24.75",
          source: "CNB",
          effectiveDate: "2026-06-23",
          sourceReference: null,
        });
      },
    });
    expect(
      await handler.handler(
        asTestRaw<Parameters<typeof handler.handler>[0]>(
          await afterReading(
            createContext({ invoiceId, action: "finalize", auditEvents: [] }),
          ),
        ),
      ),
    ).toMatchObject({ code: 409 });
    expect(calls).toBe(0);
    await testDb
      .delete(invoices)
      .where(inArray(invoices.id, [invoiceId, originalInvoiceId]));
    await testDb
      .delete(sellerProfiles)
      .where(eq(sellerProfiles.id, sellerProfileId));
  });

  test.each(["exempt", "not_vat_payer"] as const)(
    "refuses a Polish %s line without its exemption basis",
    async (vatTreatment) => {
      const sellerProfileId = createSafeId<"sellerProfile">();
      await testDb.insert(sellerProfiles).values({
        id: sellerProfileId,
        organizationId: ids.orgA,
        legalName: "Kancelaria Wisła",
        ...ISSUABLE_SELLER_PARTICULARS,
        vatId: "PL3607739190",
        vatPayer: vatTreatment !== "not_vat_payer",
        country: "PL",
        defaultCurrency: "PLN",
      });
      const invoiceId = await seedInvoice({ status: INVOICE_STATUS.DRAFT });
      await testDb
        .update(invoices)
        .set({
          sellerProfileId,
          currency: "PLN",
          taxableSupplyDate: "2026-06-23",
        })
        .where(eq(invoices.id, invoiceId));
      await testDb.insert(invoiceLines).values({
        id: createSafeId<"invoiceLine">(),
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        invoiceId,
        position: 0,
        description: "Porada prawna",
        quantity: "1.0000",
        unit: "h",
        unitPrice: cents(10_000),
        vatRateBps: 0,
        vatTreatment,
        netAmount: cents(10_000),
        vatAmount: cents(0),
        grossAmount: cents(10_000),
        source: "manual",
      });

      expect(await runTransition(invoiceId, "finalize")).toMatchObject({
        code: 409,
        response: {
          code: "invoice_exemption_reason_missing",
          hint: expect.stringContaining("invoices.lines.update"),
        },
      });
      await testDb.delete(invoices).where(eq(invoices.id, invoiceId));
      await testDb
        .delete(sellerProfiles)
        .where(eq(sellerProfiles.id, sellerProfileId));
    },
  );

  test("allocates consecutive default-series numbers and keeps the first through revert and refinalize", async () => {
    const seriesId = createSafeId<"numberSeries">();
    seededSeriesIds.push(seriesId);
    await testDb.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Default invoices",
      pattern: "AUTO-{YYYY}-{SEQ}",
      padding: 3,
      isDefault: true,
    });
    const first = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: null,
    });
    const second = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: null,
    });
    expect(await runTransition(first, "finalize")).toEqual({ id: first });
    expect(await runTransition(second, "finalize")).toEqual({ id: second });
    const readNumber = async (invoiceId: SafeId<"invoice">) =>
      (
        await testDb.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { invoiceNumber: true },
        })
      )?.invoiceNumber;
    expect(await readNumber(first)).toBe("AUTO-2026-001");
    expect(await readNumber(second)).toBe("AUTO-2026-002");
    expect(await runTransition(first, "revert_to_draft")).toEqual({
      id: first,
    });
    expect(await readNumber(first)).toBe("AUTO-2026-001");
    await assertAssignedNumber(first, "AUTO-2026-001");
    expect(await runTransition(first, "finalize")).toEqual({ id: first });
    expect(await readNumber(first)).toBe("AUTO-2026-001");
    expect(await runTransition(second, "void")).toEqual({ id: second });
    expect(await readNumber(second)).toBe("AUTO-2026-002");
    const third = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: null,
    });
    expect(await runTransition(third, "finalize")).toEqual({ id: third });
    expect(await readNumber(third)).toBe("AUTO-2026-003");
    await testDb.delete(numberSeries).where(eq(numberSeries.id, seriesId));
  });

  test("preserves a manual number through edits after reverting to draft", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: "REVERTED-001",
    });
    expect(await runTransition(invoiceId, "finalize")).toEqual({
      id: invoiceId,
    });
    expect(await runTransition(invoiceId, "revert_to_draft")).toEqual({
      id: invoiceId,
    });
    await assertAssignedNumber(invoiceId, "REVERTED-001");
    expect(await runTransition(invoiceId, "finalize")).toEqual({
      id: invoiceId,
    });
    const invoice = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(invoice?.invoiceNumber).toBe("REVERTED-001");
  });

  test("a draft that was never finalized can still change, clear and lose its number", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: "DRAFT-001",
    });
    const context = createContext({
      invoiceId,
      action: "finalize",
      auditEvents: [],
    });
    for (const invoiceNumber of ["DRAFT-002", null, "DRAFT-003"]) {
      expect(
        await updateInvoice.handler({ ...context, body: { invoiceNumber } }),
      ).toEqual({ id: invoiceId });
      const row = await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { invoiceNumber: true },
      });
      expect(row?.invoiceNumber).toBe(invoiceNumber);
    }
    expect(
      await deleteInvoice.handler(
        asTestRaw<Parameters<typeof deleteInvoice.handler>[0]>(context),
      ),
    ).toEqual({
      deleted: true,
      removal: "deletable-draft",
      numberRelease: null,
    });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
      }),
    ).toBeUndefined();
  });

  test("requires a default series for an unnumbered invoice but preserves a manual number", async () => {
    const unnumbered = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: null,
    });
    expect(await runTransition(unnumbered, "finalize")).toMatchObject({
      code: 409,
      response: {
        code: "invoice_number_series_missing",
        hint: expect.stringContaining("number-series.create"),
      },
    });
    expect(await readInvoiceStatus(unnumbered)).toBe(INVOICE_STATUS.DRAFT);
    const manual = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: "MANUAL-001",
    });
    expect(await runTransition(manual, "finalize")).toEqual({ id: manual });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: manual } },
        columns: { invoiceNumber: true },
      }),
    ).toEqual({ invoiceNumber: "MANUAL-001" });
  });

  test("refuses to issue an invoice without a seller profile, before any number is allocated", async () => {
    const seriesId = createSafeId<"numberSeries">();
    seededSeriesIds.push(seriesId);
    // A series for all sellers would number it: only the seller is missing.
    await testDb.insert(numberSeries).values({
      id: seriesId,
      organizationId: ids.orgA,
      documentType: "invoice",
      name: "Sellerless invoices",
      pattern: "NOSELLER-{SEQ}",
      padding: 3,
      isDefault: true,
    });
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      invoiceNumber: null,
      sellerProfileId: null,
    });

    expect(await runTransition(invoiceId, "finalize")).toMatchObject({
      code: 409,
      response: {
        code: "invoice_seller_profile_missing",
        hint: expect.stringContaining("seller-profiles.create"),
      },
    });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { status: true, invoiceNumber: true },
      }),
    ).toEqual({ status: INVOICE_STATUS.DRAFT, invoiceNumber: null });

    await testDb
      .update(invoices)
      .set({ sellerProfileId: issuingSellerId })
      .where(eq(invoices.id, invoiceId));
    expect(await runTransition(invoiceId, "finalize")).toEqual({
      id: invoiceId,
    });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { invoiceNumber: true },
      }),
    ).toEqual({ invoiceNumber: "NOSELLER-001" });
    await testDb.delete(numberSeries).where(eq(numberSeries.id, seriesId));
  });

  test("finalize is not accepted without the content the caller read", () => {
    expect(v.is(transitionInvoice.config.body, { action: "finalize" })).toBe(
      false,
    );
    expect(v.is(transitionInvoice.config.body, { action: "send" })).toBe(true);
  });

  test.each([
    {
      change: "its due date",
      make: async (invoiceId: SafeId<"invoice">) => {
        await testDb
          .update(invoices)
          .set({ dueDate: "2027-01-31" })
          .where(eq(invoices.id, invoiceId));
      },
    },
    {
      change: "its buyer",
      make: async (invoiceId: SafeId<"invoice">) => {
        await testDb
          .update(invoices)
          .set({ buyerName: "Modrá louka a.s." })
          .where(eq(invoices.id, invoiceId));
      },
    },
    {
      change: "a line's VAT",
      make: async (invoiceId: SafeId<"invoice">) => {
        await testDb
          .update(invoiceLines)
          .set({
            vatRateBps: 1200,
            vatAmount: cents(1200),
            grossAmount: cents(11_200),
          })
          .where(eq(invoiceLines.invoiceId, invoiceId));
      },
    },
    {
      change: "its seller's address",
      make: async (_invoiceId: SafeId<"invoice">, seller) => {
        await testDb
          .update(sellerProfiles)
          .set({ addressLine1: "Národní 9" })
          .where(eq(sellerProfiles.id, seller));
      },
    },
  ] satisfies {
    change: string;
    make: (
      invoiceId: SafeId<"invoice">,
      seller: SafeId<"sellerProfile">,
    ) => Promise<void>;
  }[])(
    "an invoice whose content changed after the read ($change) is not issued",
    async ({ make }) => {
      const seller = await seedSellerProfile(testDb, ids.orgA, {
        legalName: "Kanzlei Rhein",
        ...ISSUABLE_SELLER_PARTICULARS,
        country: "DE",
        defaultCurrency: "USD",
      });
      seededSellerIds.push(seller);
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.DRAFT,
        sellerProfileId: seller,
      });
      await seedVatLine(invoiceId, 10_000);
      const read = await afterReading(
        createContext({ invoiceId, action: "finalize", auditEvents: [] }),
      );
      await make(invoiceId, seller);
      const refused = await transitionInvoice.handler(read);
      expect(refused).toMatchObject({
        code: 409,
        response: { code: "invoice_changed" },
      });
      expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.DRAFT);
      const current = await afterReading(read);
      expect(current.body).not.toEqual(read.body);
      // The refusal sends the caller back to the invoice, not to a new value.
      const { expectedContentRevision } = v.parse(
        v.object({ expectedContentRevision: v.string() }),
        current.body,
      );
      expect(JSON.stringify(refused)).not.toContain(expectedContentRevision);
    },
  );

  test("paid is not a transition, and voiding clears the paid timestamp", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.PAID });
    await testDb
      .update(invoices)
      .set({ paidAt: new Date("2026-06-30T10:00:00Z") })
      .where(eq(invoices.id, invoiceId));
    expect(v.is(transitionInvoice.config.body, { action: "mark_paid" })).toBe(
      false,
    );
    expect(await runTransition(invoiceId, "void")).toEqual({ id: invoiceId });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { paidAt: true },
      }),
    ).toEqual({ paidAt: null });
  });

  test("voiding a paid invoice detaches billed entries and expenses", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.PAID });
    const timeEntryId = createSafeId<"timeEntry">();
    const expenseId = createSafeId<"expense">();
    seededTimeEntryIds.push(timeEntryId);
    seededExpenseIds.push(expenseId);

    await testDb.insert(timeEntries).values({
      id: timeEntryId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      workItemId: ids.entityA1,
      dateWorked: "2026-06-23",
      timezoneId: "UTC",
      durationMinutes: 30,
      billedMinutes: 30,
      rateAtEntry: cents(200),
      currency: "USD",
      narrative: "Transition integration time entry",
      status: BILLING_STATUS.BILLED,
      invoiceId,
    });
    await testDb.insert(expenses).values({
      id: expenseId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      matterId: ids.entityA1,
      dateIncurred: "2026-06-23",
      amount: cents(100),
      currency: "USD",
      category: "filing_fee",
      description: "Transition integration expense",
      status: BILLING_STATUS.BILLED,
      invoiceId,
    });

    const auditEvents: AuditEvent[] = [];
    const result = await runTransition(invoiceId, "void", auditEvents);

    expect(result).toEqual({ id: invoiceId });
    expect(await readInvoiceStatus(invoiceId)).toBe(INVOICE_STATUS.VOID);
    expect(
      await testDb.query.timeEntries.findFirst({
        where: { id: { eq: timeEntryId } },
        columns: { invoiceId: true, status: true },
      }),
    ).toEqual({ invoiceId: null, status: BILLING_STATUS.APPROVED });
    expect(
      await testDb.query.expenses.findFirst({
        where: { id: { eq: expenseId } },
        columns: { invoiceId: true, status: true },
      }),
    ).toEqual({ invoiceId: null, status: BILLING_STATUS.APPROVED });
    expect(auditEvents.map((event) => event.resourceId).toSorted()).toEqual(
      [invoiceId, timeEntryId, expenseId].toSorted(),
    );
  });
});

const seedInvoice = async ({
  status,
  invoiceNumber,
  sellerProfileId = issuingSellerId,
}: {
  status: (typeof INVOICE_STATUS)[keyof typeof INVOICE_STATUS];
  invoiceNumber?: string | null;
  sellerProfileId?: SafeId<"sellerProfile"> | null;
}) => {
  const invoiceId = createSafeId<"invoice">();
  seededInvoiceIds.push(invoiceId);
  await testDb.insert(invoices).values({
    id: invoiceId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceNumber:
      invoiceNumber === undefined ? `INV-TEST-${invoiceId}` : invoiceNumber,
    invoiceDate: "2026-06-23",
    currency: "USD",
    sellerProfileId,
    status,
    ...ISSUABLE_BUYER_PARTICULARS,
  });
  return invoiceId;
};

/** One standard-rate line whose VAT the finalize recomputes from. */
const seedVatLine = async (
  invoiceId: SafeId<"invoice">,
  netAmountMinor: number,
) => {
  const vatAmountMinor = netAmountMinor * 0.21;
  await testDb.insert(invoiceLines).values({
    id: createSafeId<"invoiceLine">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceId,
    position: 0,
    description: "Legal advice",
    quantity: "1.0000",
    unit: "h",
    unitPrice: cents(Math.abs(netAmountMinor)),
    vatRateBps: 2100,
    vatTreatment: "domestic_vat",
    netAmount: cents(netAmountMinor),
    vatAmount: cents(vatAmountMinor),
    grossAmount: cents(netAmountMinor + vatAmountMinor),
    source: "manual",
  });
};

const runTransition = async (
  invoiceId: SafeId<"invoice">,
  action: TransitionCtx["body"]["action"],
  auditEvents: AuditEvent[] = [],
) =>
  await transitionInvoice.handler(
    await afterReading(
      createContext({
        action,
        auditEvents,
        invoiceId,
      }),
    ),
  );

const createContext = ({
  action,
  auditEvents,
  invoiceId,
}: {
  action: TransitionCtx["body"]["action"];
  auditEvents: AuditEvent[];
  invoiceId: SafeId<"invoice">;
}): TransitionCtx => {
  const scopedDb = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const safeDb = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const recordAuditEvent: TransitionCtx["recordAuditEvent"] = async (
    _tx,
    events,
  ) => {
    if (Array.isArray(events)) {
      auditEvents.push(...events);
      return;
    }
    auditEvents.push(events);
  };

  return asTestRaw<TransitionCtx>({
    getActiveWorkspaceIds: async () => [ids.wsA1],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
    getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
    body: { action },
    createAuditRecorder: () => recordAuditEvent,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    params: { workspaceId: ids.wsA1, invoiceId },
    recordAuditEvent,
    request: new Request(`https://example.test/workspaces/${ids.wsA1}`),
    route:
      "/v1/invoices/:workspaceId/:invoiceId/transition" satisfies ApiRoutePath,
    safeDb,
    scopedDb,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    workspaceId: ids.wsA1,
  });
};

const readInvoiceStatus = async (invoiceId: SafeId<"invoice">) => {
  const row = await testDb.query.invoices.findFirst({
    where: { id: { eq: invoiceId } },
    columns: { status: true },
  });
  return row?.status ?? null;
};

const assertAssignedNumber = async (
  invoiceId: SafeId<"invoice">,
  assignedNumber: string,
) => {
  const context = createContext({
    invoiceId,
    action: "finalize",
    auditEvents: [],
  });
  for (const invoiceNumber of [null, `${assignedNumber}-CHANGED`]) {
    const result = await updateInvoice.handler({
      ...context,
      body: { invoiceNumber },
    });
    expect(result).toMatchObject({ code: 409 });
    const invoice = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
    });
    expect(invoice?.invoiceNumber).toBe(assignedNumber);
  }
  expect(
    await updateInvoice.handler({
      ...context,
      body: { invoiceNumber: assignedNumber },
    }),
  ).toEqual({ id: invoiceId });
  expect(
    await updateInvoice.handler({
      ...context,
      body: { notes: "Updated notes" },
    }),
  ).toEqual({ id: invoiceId });
};
