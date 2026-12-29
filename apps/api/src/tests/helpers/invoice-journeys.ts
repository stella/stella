import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { user as authUser } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  featureEnrolments,
  invoiceLines,
  invoices,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  timeEntries,
  vatRates,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createCorrection from "@/api/handlers/invoices/corrections/create";
import createInvoice from "@/api/handlers/invoices/create";
import deleteInvoice from "@/api/handlers/invoices/delete";
import addEntries from "@/api/handlers/invoices/entries/add";
import removeEntries from "@/api/handlers/invoices/entries/remove";
import getInvoice from "@/api/handlers/invoices/get";
import createLine from "@/api/handlers/invoices/lines/create";
import updateLine from "@/api/handlers/invoices/lines/update";
import recordPayment from "@/api/handlers/invoices/payments/create";
import voidPaymentHandler from "@/api/handlers/invoices/payments/void";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import splitTimeEntry from "@/api/handlers/time-entries/split";
import updateTimeEntry from "@/api/handlers/time-entries/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  ISSUABLE_SELLER_PARTICULARS,
  removeIssuingSeller,
  seedIssuingSeller,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ROUTES = new Map<unknown, ApiRoutePath>([
  [createInvoice.handler, "/v1/invoices/:workspaceId"],
  [addEntries.handler, "/v1/invoices/:workspaceId/:invoiceId/entries"],
  [removeEntries.handler, "/v1/invoices/:workspaceId/:invoiceId/entries"],
  [createLine.handler, "/v1/invoices/:workspaceId/:invoiceId/lines"],
  [updateLine.handler, "/v1/invoices/:workspaceId/:invoiceId/lines/:lineId"],
  [
    transitionInvoice.handler,
    "/v1/invoices/:workspaceId/:invoiceId/transition",
  ],
  [
    createCorrection.handler,
    "/v1/invoices/:workspaceId/:invoiceId/corrections",
  ],
  [deleteInvoice.handler, "/v1/invoices/:workspaceId/:invoiceId"],
  [getInvoice.handler, "/v1/invoices/:workspaceId/:invoiceId"],
  [updateInvoice.handler, "/v1/invoices/:workspaceId/:invoiceId"],
  [recordPayment.handler, "/v1/invoices/:workspaceId/:invoiceId/payments"],
  [
    voidPaymentHandler.handler,
    "/v1/invoices/:workspaceId/:invoiceId/payments/:paymentId/void",
  ],
  [updateTimeEntry.handler, "/v1/time-entries/:workspaceId"],
  [splitTimeEntry.handler, "/v1/time-entries/:workspaceId/split"],
]);

export const on = (invoiceId: SafeId<"invoice">) => ({
  status: BILLING_STATUS.BILLED,
  invoiceId,
  chargedOn: [invoiceId],
});
/** Approved and on no invoice, so the next invoice can take it. */
export const FREE = {
  status: BILLING_STATUS.APPROVED,
  invoiceId: null,
  chargedOn: [],
};

/**
 * Steps of an invoice's life through its handlers, over one seeded matter.
 * Registers the setup and the clean-up of the test file that calls it.
 */
export const openInvoiceJourneys = () => {
  let testDb: TestDatabase;
  let ids: TestIds;
  let sellerId: SafeId<"sellerProfile">;
  const seededInvoices: SafeId<"invoice">[] = [];
  const seededEntries: SafeId<"timeEntry">[] = [];

  // Each journey starts without the documents and work of the one before.
  afterEach(async () => {
    const invoiceIds = seededInvoices.splice(0);
    if (invoiceIds.length > 0) {
      await testDb
        .delete(invoiceLines)
        .where(inArray(invoiceLines.invoiceId, invoiceIds));
      await testDb.delete(invoices).where(inArray(invoices.id, invoiceIds));
    }
    const entryIds = seededEntries.splice(0);
    if (entryIds.length > 0) {
      await testDb.delete(timeEntries).where(inArray(timeEntries.id, entryIds));
    }
  });

  beforeAll(async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
    await testDb
      .update(authUser)
      .set({ emailVerified: true })
      .where(eq(authUser.id, ids.userA1));
    await testDb
      .insert(featureEnrolments)
      .values({
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      })
      .onConflictDoNothing();
    sellerId = await seedIssuingSeller(testDb, ids.orgA);
  });

  afterAll(async () => {
    await removeIssuingSeller(testDb, sellerId);
    await releaseRlsFixture();
  });

  const contextFor = <TContext extends SafeHandlerLogContext>(
    handler: (context: TContext) => unknown,
    body: Record<string, unknown>,
    params: Record<string, unknown> = {},
  ): TContext => {
    const recordAuditEvent = auditRecorderDouble();
    return asTestRaw<TContext>({
      getActiveWorkspaceIds: async () => [ids.wsA1],
      getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
      getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
      body,
      query: {},
      params: { workspaceId: ids.wsA1, ...params },
      createAuditRecorder: () => recordAuditEvent,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      recordAuditEvent,
      request: new Request(`https://example.test/workspaces/${ids.wsA1}`),
      route:
        ROUTES.get(handler) ??
        panic("Test context received an unknown handler"),
      safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    });
  };

  /** Approved work at 200.00 an hour. */
  const seedWork = async (
    minutes: number,
    narrative: string,
    currency = "USD",
  ) => {
    const id = createSafeId<"timeEntry">();
    seededEntries.push(id);
    await testDb.insert(timeEntries).values({
      id,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      workItemId: ids.entityA1,
      dateWorked: "2026-09-29",
      timezoneId: "UTC",
      durationMinutes: minutes,
      billedMinutes: minutes,
      rateAtEntry: cents(20_000),
      currency,
      narrative,
      status: BILLING_STATUS.APPROVED,
    });
    return id;
  };

  const tryInvoice = async (body: Record<string, unknown>) => {
    const result = await createInvoice.handler(
      contextFor(createInvoice.handler, {
        invoiceDate: "2026-09-30",
        currency: "USD",
        invoiceNumber: `J-${createSafeId<"invoice">()}`,
        timeEntryIds: [],
        ...body,
      }),
    );
    if ("id" in result) {
      seededInvoices.push(result.id);
    }
    return result;
  };

  const invoice = async (body: Record<string, unknown>) => {
    const result = await tryInvoice(body);
    return "id" in result
      ? result.id
      : panic("Expected an invoice", { result: JSON.stringify(result) });
  };

  const issue = async (invoiceId: SafeId<"invoice">) => {
    expect(
      await transitionInvoice.handler(
        contextFor(
          transitionInvoice.handler,
          { action: "finalize" },
          { invoiceId },
        ),
      ),
    ).toEqual({ id: invoiceId });
  };

  /** What the client owes over all these documents, credit notes taken off. */
  const billedInTotal = async (invoiceIds: readonly SafeId<"invoice">[]) => {
    const rows = await testDb
      .select({ id: invoices.id, total: invoices.totalAmount })
      .from(invoices)
      .where(inArray(invoices.id, [...invoiceIds]));
    expect(rows).toHaveLength(invoiceIds.length);
    return rows.reduce((sum, row) => sum + Number(row.total), 0);
  };

  /** Where an entry is billed: its own record beside every line still charging it. */
  const placeOf = async (timeEntryId: SafeId<"timeEntry">) => {
    const entry = await testDb.query.timeEntries.findFirst({
      where: { id: { eq: timeEntryId } },
      columns: { status: true, invoiceId: true },
    });
    const lines = await testDb.query.invoiceLines.findMany({
      where: {
        timeEntryId: { eq: timeEntryId },
        releasedAt: { isNull: true },
      },
      columns: { invoiceId: true },
    });
    return { ...entry, chargedOn: lines.map((line) => line.invoiceId) };
  };

  return {
    /** The seeded matter; read it once the file's setup has run. */
    fixture: () => ({ testDb, ids }),
    seededInvoices,
    seededEntries,
    contextFor,
    seedWork,
    tryInvoice,
    invoice,
    issue,
    billedInTotal,
    placeOf,
  };
};

// The hour is 200.00 and 19 % VAT; the other work is 300.00 and 19 %.
export const HOUR_GROSS = 23_800;
export const INVOICE_GROSS = 59_500;

/**
 * Steps of a VAT payer's invoice that is corrected by a credit note and a
 * replacement. Registers its own seller for the `describe` that calls it.
 */
export const openCorrectionJourneys = ({
  fixture,
  seededInvoices,
  contextFor,
  seedWork,
  invoice,
  issue,
  billedInTotal,
}: ReturnType<typeof openInvoiceJourneys>) => {
  let testDb: TestDatabase;
  let ids: TestIds;
  let vatSellerId: SafeId<"sellerProfile">;
  const openScope = () =>
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  const vatRateId = createSafeId<"vatRate">();
  const seriesIds = [
    createSafeId<"numberSeries">(),
    createSafeId<"numberSeries">(),
  ] as const;

  beforeAll(async () => {
    ({ testDb, ids } = fixture());
    vatSellerId = await seedSellerProfile(testDb, ids.orgA, {
      legalName: "Kanzlei Elbe",
      ...ISSUABLE_SELLER_PARTICULARS,
      country: "DE",
      defaultCurrency: "EUR",
      vatPayer: true,
      vatId: "DE123456789",
    });
    await openScope()(async (tx) => {
      await tx.insert(vatRates).values({
        id: vatRateId,
        organizationId: ids.orgA,
        code: "standard",
        name: "Standard",
        rateBps: 1900,
        validFrom: "2020-01-01",
      });
      await tx.insert(numberSeries).values([
        {
          id: seriesIds[0],
          organizationId: ids.orgA,
          sellerProfileId: vatSellerId,
          documentType: "invoice",
          name: "Invoices",
          pattern: "JOURNEY-{SEQ}",
          padding: 3,
          isDefault: true,
        },
        {
          id: seriesIds[1],
          organizationId: ids.orgA,
          sellerProfileId: vatSellerId,
          documentType: "credit_note",
          name: "Credit notes",
          pattern: "JOURNEY-CN-{SEQ}",
          padding: 3,
          isDefault: true,
        },
      ]);
    });
  });

  afterAll(async () => {
    await openScope()(async (tx) => {
      await tx
        .delete(numberSeriesAllocations)
        .where(inArray(numberSeriesAllocations.seriesId, [...seriesIds]));
      await tx
        .delete(numberSeriesCounters)
        .where(inArray(numberSeriesCounters.seriesId, [...seriesIds]));
      await tx
        .delete(numberSeries)
        .where(inArray(numberSeries.id, [...seriesIds]));
      await tx.delete(vatRates).where(eq(vatRates.id, vatRateId));
    });
    await removeIssuingSeller(testDb, vatSellerId);
  });

  const act = async (
    invoiceId: SafeId<"invoice">,
    action: "finalize" | "send" | "void" | "revert_to_draft",
  ) =>
    await transitionInvoice.handler(
      contextFor(transitionInvoice.handler, { action }, { invoiceId }),
    );
  const read = async (invoiceId: SafeId<"invoice">) => {
    const detail = await getInvoice.handler(
      contextFor(getInvoice.handler, {}, { invoiceId }),
    );
    return "removal" in detail
      ? detail
      : panic("Expected an invoice", { result: JSON.stringify(detail) });
  };
  const remove = async (invoiceId: SafeId<"invoice">) => {
    const { removal } = await read(invoiceId);
    return await deleteInvoice.handler(
      contextFor(
        deleteInvoice.handler,
        removal.type === "deletable-draft"
          ? {}
          : { confirm: removal.type, reason: "Entered in error" },
        { invoiceId },
      ),
    );
  };
  const tryCorrect = async (invoiceId: SafeId<"invoice">) => {
    const corrected = await createCorrection.handler(
      contextFor(
        createCorrection.handler,
        { creditNoteDate: "2026-10-05" },
        { invoiceId },
      ),
    );
    if ("creditNoteId" in corrected) {
      seededInvoices.push(
        corrected.creditNoteId,
        corrected.replacementInvoiceId,
      );
    }
    return corrected;
  };
  const correct = async (invoiceId: SafeId<"invoice">) => {
    const corrected = await tryCorrect(invoiceId);
    return "creditNoteId" in corrected
      ? corrected
      : panic("Expected a correction", { result: JSON.stringify(corrected) });
  };

  /**
   * A replacement stored as an earlier version issued it: before its
   * original's credit note.
   */
  const issuedEarlier = async (replacementInvoiceId: SafeId<"invoice">) => {
    await testDb
      .update(invoices)
      .set({
        status: "finalized",
        invoiceNumber: `J-${replacementInvoiceId}`,
        finalizedAt: new Date("2026-10-06T08:00:00Z"),
      })
      .where(eq(invoices.id, replacementInvoiceId));
  };

  /**
   * A credit note stored as an earlier version voided it: beside the issued
   * replacement of its original.
   */
  const voidedEarlier = async (creditNoteId: SafeId<"invoice">) => {
    await testDb
      .update(invoices)
      .set({ status: "void" })
      .where(eq(invoices.id, creditNoteId));
  };

  /** Pays the invoice in full, and gives the step that voids the payment. */
  const pay = async (invoiceId: SafeId<"invoice">) => {
    const payment = await recordPayment.handler(
      contextFor(
        recordPayment.handler,
        {
          amount: INVOICE_GROSS,
          paidOn: "2026-10-06",
          method: "bank_transfer",
          reference: null,
          note: null,
        },
        { invoiceId },
      ),
    );
    if (!("id" in payment)) {
      return panic("Expected a payment", { result: JSON.stringify(payment) });
    }
    return async () => {
      expect(
        await voidPaymentHandler.handler(
          contextFor(
            voidPaymentHandler.handler,
            {},
            { invoiceId, paymentId: payment.id },
          ),
        ),
      ).toHaveProperty("id", payment.id);
    };
  };

  /** An invoice for the hour and other work, by default one the client has. */
  const sentInvoice = async (
    delivery: "marked sent" | "sent before" | "not recorded" = "marked sent",
    atNoCharge: readonly SafeId<"timeEntry">[] = [],
  ) => {
    const hour = await seedWork(60, "Drafted the pledge agreement", "EUR");
    const other = await seedWork(90, "Reviewed the security documents", "EUR");
    const original = await invoice({
      timeEntryIds: [hour, other, ...atNoCharge],
      currency: "EUR",
      invoiceNumber: undefined,
      sellerProfileId: vatSellerId,
      taxableSupplyDate: "2026-09-30",
    });
    await testDb
      .update(invoices)
      .set(ISSUABLE_BUYER_PARTICULARS)
      .where(eq(invoices.id, original));
    await issue(original);
    if (delivery === "marked sent") {
      expect(await act(original, "send")).toEqual({ id: original });
    } else if (delivery === "sent before") {
      // Delivered, yet in the status an invoice is reverted from.
      await testDb
        .update(invoices)
        .set({ sentAt: new Date("2026-10-01T08:00:00Z") })
        .where(eq(invoices.id, original));
    }
    expect(await billedInTotal([original])).toBe(INVOICE_GROSS);
    return { hour, other, original };
  };

  /** VAT of a handwritten line; `outside_scope` states a rate and charges none. */
  const HANDWRITTEN_VAT = {
    standard: { vatRateBps: 1900, vatTreatment: "domestic_vat" },
    outside_scope: {
      vatRateBps: 1900,
      vatTreatment: "outside_scope",
      exemptionReason: "§ 3a Abs. 2 UStG",
    },
    exempt: {
      vatRateBps: 0,
      vatTreatment: "exempt",
      exemptionReason: "§ 4 Nr. 11 UStG",
    },
  } as const;
  type HandwrittenLine = { net: number; vat: keyof typeof HANDWRITTEN_VAT };
  const writeLines = async (
    invoiceId: SafeId<"invoice">,
    lines: readonly HandwrittenLine[],
  ) => {
    for (const { net, vat } of lines) {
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
                unitPriceMinor: net,
              },
              ...HANDWRITTEN_VAT[vat],
            },
            { invoiceId },
          ),
        ),
      ).not.toHaveProperty("code");
    }
    return invoiceId;
  };

  /** An invoice of these lines that the client has. */
  const sentLines = async (lines: readonly HandwrittenLine[]) => {
    const original = await writeLines(
      await invoice({
        currency: "EUR",
        invoiceNumber: undefined,
        sellerProfileId: vatSellerId,
        taxableSupplyDate: "2026-09-30",
      }),
      lines,
    );
    await testDb
      .update(invoices)
      .set(ISSUABLE_BUYER_PARTICULARS)
      .where(eq(invoices.id, original));
    await issue(original);
    expect(await act(original, "send")).toEqual({ id: original });
    return original;
  };

  const tryChangeLine = async (
    invoiceId: SafeId<"invoice">,
    lineId: SafeId<"invoiceLine">,
    change: Record<string, unknown>,
  ) =>
    await updateLine.handler(
      contextFor(updateLine.handler, change, { invoiceId, lineId }),
    );
  const changeLine = async (...change: Parameters<typeof tryChangeLine>) => {
    expect(await tryChangeLine(...change)).not.toHaveProperty("code");
  };

  type CreditLine = { lineId: SafeId<"invoiceLine"> } & (
    { type: "full" } | { type: "amount"; netAmountMinor: number }
  );
  /**
   * A draft credit note with lines that name no line of the original, beside
   * any that credit one.
   */
  const creditByHand = async (
    original: SafeId<"invoice">,
    lines: readonly HandwrittenLine[],
    creditLines: readonly CreditLine[] = [],
  ) =>
    await writeLines(
      await invoice({
        documentType: "credit_note",
        originalInvoiceId: original,
        currency: "EUR",
        invoiceNumber: undefined,
        invoiceDate: "2026-10-05",
        taxableSupplyDate: "2026-10-05",
        ...(creditLines.length === 0 ? {} : { creditLines }),
      }),
      lines,
    );

  /** The issued documents that still stand: neither drafts nor voided. */
  const owed = async (documents: readonly SafeId<"invoice">[]) => {
    const rows = await testDb
      .select({ status: invoices.status, total: invoices.totalAmount })
      .from(invoices)
      .where(inArray(invoices.id, [...documents]));
    return rows
      .filter((row) => row.status !== "draft" && row.status !== "void")
      .reduce((sum, row) => sum + Number(row.total), 0);
  };

  return {
    vatSeller: () => vatSellerId,
    act,
    read,
    remove,
    tryCorrect,
    correct,
    issuedEarlier,
    voidedEarlier,
    pay,
    sentInvoice,
    sentLines,
    writeLines,
    creditByHand,
    tryChangeLine,
    changeLine,
    owed,
  };
};
