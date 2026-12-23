import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { user as authUser } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createInvoice from "@/api/handlers/invoices/create";
import getInvoice from "@/api/handlers/invoices/get";
import createLine from "@/api/handlers/invoices/lines/create";
import voidPayment from "@/api/handlers/invoices/payments/void";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  removeIssuingSeller,
  seedIssuingSeller,
} from "@/api/tests/helpers/issuing-seller";
import { afterReading } from "@/api/tests/helpers/read-invoice-transition";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test seeds invoices and runs several handler transactions against Postgres
setDefaultTimeout(120_000);
let testDb: TestDatabase;
let ids: TestIds;
let sellerId: SafeId<"sellerProfile">;
const seededIds: SafeId<"invoice">[] = [];
const VOIDED_AT = new Date("2026-10-21T10:00:00Z");

/** The database guard's text, whether or not the driver wraps the error. */
const guardMessageOf = (error: unknown): string =>
  error instanceof Error
    ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`
    : String(error);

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
  sellerId = await seedIssuingSeller(testDb, ids.orgA);
});

afterAll(async () => {
  if (seededIds.length > 0) {
    // One statement, as the review reset does: an issued invoice's deductions
    // leave only with their invoices, and an advance only with the
    // deductions that name it. Lines and payments cascade.
    const seeded = sql.join(
      seededIds.map((id) => sql`${id}`),
      sql`, `,
    );
    await testDb.execute(
      sql`WITH removed AS (DELETE FROM ${invoiceAdvanceDeductions} WHERE ${invoiceAdvanceDeductions.invoiceId} IN (${seeded}) RETURNING 1) DELETE FROM ${invoices} WHERE ${invoices.id} IN (${seeded})`,
    );
  }
  await removeIssuingSeller(testDb, sellerId);
  await releaseRlsFixture();
});

const ROUTES = new Map<unknown, ApiRoutePath>([
  [createInvoice.handler, "/v1/invoices/:workspaceId"],
  [getInvoice.handler, "/v1/invoices/:workspaceId/:invoiceId"],
  [createLine.handler, "/v1/invoices/:workspaceId/:invoiceId/lines"],
  [
    transitionInvoice.handler,
    "/v1/invoices/:workspaceId/:invoiceId/transition",
  ],
  [updateInvoice.handler, "/v1/invoices/:workspaceId/:invoiceId"],
  [
    voidPayment.handler,
    "/v1/invoices/:workspaceId/:invoiceId/payments/:paymentId/void",
  ],
]);

const contextFor = <TContext extends SafeHandlerLogContext>(
  handler: (context: TContext) => unknown,
  options: { body: unknown; params: Record<string, unknown> },
): TContext => {
  const recordAuditEvent = async () => {};
  return asTestRaw<TContext>({
    getActiveWorkspaceIds: async () => [ids.wsA1],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
    getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
    body: options.body,
    query: {},
    params: options.params,
    createAuditRecorder: () => recordAuditEvent,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    recordAuditEvent,
    request: new Request(`https://example.test/workspaces/${ids.wsA1}`),
    route:
      ROUTES.get(handler) ?? panic("Test context received an unknown handler"),
    safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    workspaceId: ids.wsA1,
  });
};

/** An issued advance of 1 210 USD (1 000 net at 21 %) with `paid` received. */
const seedPaidAdvance = async (paid: number) => {
  const id = createSafeId<"invoice">();
  seededIds.push(id);
  const workspace = await testDb.query.workspaces.findFirst({
    where: { id: { eq: ids.wsA1 } },
    columns: { clientId: true },
  });
  await testDb.insert(invoices).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    clientId: workspace?.clientId ?? null,
    documentType: "advance",
    invoiceNumber: `ZF-${id.slice(-12)}`,
    invoiceDate: "2026-10-01",
    currency: "USD",
    status: INVOICE_STATUS.FINALIZED,
    finalizedAt: new Date("2026-10-01T09:00:00Z"),
    sellerProfileId: sellerId,
    netAmount: cents(1000),
    vatAmount: cents(210),
    totalAmount: cents(1210),
  });
  await testDb.insert(invoiceLines).values({
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceId: id,
    position: 1,
    description: "Advance for the share purchase review",
    quantity: "1",
    unitPrice: cents(1000),
    vatRateBps: 2100,
    vatTreatment: "domestic_vat",
    netAmount: cents(1000),
    vatAmount: cents(210),
    grossAmount: cents(1210),
    source: "manual",
  });
  if (paid > 0) {
    await testDb.insert(invoicePayments).values({
      organizationId: ids.orgA,
      invoiceId: id,
      amount: cents(paid),
      paidOn: "2026-10-02",
      method: "bank_transfer",
      origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
      recordedBy: ids.userA1,
    });
  }
  return id;
};

const createdId = (result: unknown) => {
  if (
    typeof result !== "object" ||
    result === null ||
    !("id" in result) ||
    typeof result.id !== "string"
  ) {
    return panic(`Expected a created invoice, got ${JSON.stringify(result)}`);
  }
  const id = asTestRaw<SafeId<"invoice">>(result.id);
  seededIds.push(id);
  return id;
};

/** A draft final invoice with one 2 000 USD net line at 21 %. */
const createFinalDraft = async () => {
  const invoiceId = createdId(
    await createInvoice.handler(
      contextFor(createInvoice.handler, {
        params: { workspaceId: ids.wsA1 },
        body: {
          invoiceDate: "2026-10-20",
          currency: "USD",
          sellerProfileId: sellerId,
          timeEntryIds: [],
        },
      }),
    ),
  );
  await createLine.handler(
    contextFor(createLine.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: {
        source: {
          type: "manual",
          description: "Share purchase review",
          quantity: "1",
          unitPriceMinor: 2000,
        },
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
      },
    }),
  );
  return invoiceId;
};

const deduct = async (
  invoiceId: SafeId<"invoice">,
  advanceDeductions: { advanceInvoiceId: SafeId<"invoice">; amount: number }[],
) =>
  await updateInvoice.handler(
    contextFor(updateInvoice.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: { advanceDeductions },
    }),
  );

const read = async (invoiceId: SafeId<"invoice">) =>
  await getInvoice.handler(
    contextFor(getInvoice.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: {},
    }),
  );

const transition = async (
  invoiceId: SafeId<"invoice">,
  action: "finalize" | "void",
) =>
  await transitionInvoice.handler(
    await afterReading(
      contextFor(transitionInvoice.handler, {
        params: { workspaceId: ids.wsA1, invoiceId },
        body: { action },
      }),
    ),
  );

describe("advance deductions", () => {
  test("a final invoice deducts a paid advance per VAT rate and asks for the rest", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    const offered = await read(invoiceId);
    expect(offered).toMatchObject({
      deductibleAdvances: {
        type: "complete",
        rows: expect.arrayContaining([
          expect.objectContaining({ id: advanceId, deductibleAmount: 1210 }),
        ]),
      },
    });
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]),
    ).toEqual({ id: invoiceId });
    expect(await read(invoiceId)).toMatchObject({
      totalAmount: 1210,
      advanceDeductions: [{ advanceInvoiceId: advanceId, amount: 1210 }],
      totals: {
        netAmountMinor: 1000,
        vatAmountMinor: 210,
        grossAmountMinor: 1210,
        vatBreakdown: [
          {
            vatRateBps: 2100,
            vatTreatment: "domestic_vat",
            netAmountMinor: 1000,
            vatAmountMinor: 210,
          },
        ],
      },
    });
    expect(await read(advanceId)).toMatchObject({
      deductedBy: { type: "complete", rows: [{ invoiceId, amount: 1210 }] },
    });
  });

  test("a deduction above what the advance has paid is refused, also by the database", async () => {
    const advanceId = await seedPaidAdvance(605);
    const invoiceId = await createFinalDraft();
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 606 }]),
    ).toMatchObject({
      code: 409,
      response: { code: "advance_deduction_refused" },
    });
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 605 }]),
    ).toEqual({ id: invoiceId });
    // The guard holds for a writer that skips the application checks.
    const second = await createFinalDraft();
    const bypass = async () =>
      await testDb.insert(invoiceAdvanceDeductions).values({
        organizationId: ids.orgA,
        invoiceId: second,
        advanceInvoiceId: advanceId,
        advanceNumber:
          (
            await testDb.query.invoices.findFirst({
              where: { id: { eq: advanceId } },
              columns: { invoiceNumber: true },
            })
          )?.invoiceNumber ?? panic("Seeded advance has no number"),
        advanceIssueDate: "2026-10-01",
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
        netAmount: cents(1),
        vatAmount: cents(0),
        grossAmount: cents(1),
      });
    expect(guardMessageOf(await rejectionOf(bypass()))).toContain(
      "Deductions of an advance cannot exceed its payments",
    );
  });

  test("a live deduction pins the advance; voiding the final invoice frees it", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]),
    ).toEqual({ id: invoiceId });
    expect(await transition(advanceId, "void")).toMatchObject({
      code: 409,
      response: { code: "advance_deducted" },
    });
    const voidPaymentDirectly = async () =>
      await testDb
        .update(invoicePayments)
        .set({ voidedAt: VOIDED_AT, voidedBy: ids.userA1 })
        .where(eq(invoicePayments.invoiceId, advanceId));
    expect(guardMessageOf(await rejectionOf(voidPaymentDirectly()))).toContain(
      "Deductions of an advance cannot exceed its payments",
    );
    // A second invoice cannot take what the first already deducts.
    const second = await createFinalDraft();
    expect(
      await deduct(second, [{ advanceInvoiceId: advanceId, amount: 1 }]),
    ).toMatchObject({ code: 409 });

    // A manual number issues the draft without a default number series.
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { invoiceNumber: `F-${invoiceId.slice(-12)}` },
        }),
      ),
    ).toEqual({ id: invoiceId });
    expect(await transition(invoiceId, "finalize")).toMatchObject({
      id: invoiceId,
    });
    expect(await transition(invoiceId, "void")).toMatchObject({
      id: invoiceId,
    });
    expect(
      await deduct(second, [{ advanceInvoiceId: advanceId, amount: 1210 }]),
    ).toEqual({ id: second });
  });

  test("a deducted draft keeps its document type until the deductions are removed", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1000 }]);
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { documentType: "advance" },
        }),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "advance_deduction_refused" },
    });
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { documentType: "advance", advanceDeductions: [] },
        }),
      ),
    ).toEqual({ id: invoiceId });
  });

  test("voiding the payment a deduction depends on is refused before the write", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]);
    const [payment] = await testDb
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, advanceId));
    if (payment === undefined) {
      panic("The seeded advance has a payment");
    }
    expect(
      await voidPayment.handler(
        contextFor(voidPayment.handler, {
          params: {
            workspaceId: ids.wsA1,
            invoiceId: advanceId,
            paymentId: payment.id,
          },
          body: {},
        }),
      ),
    ).toMatchObject({ code: 409, response: { code: "advance_deducted" } });
    const [after] = await testDb
      .select({ voidedAt: invoicePayments.voidedAt })
      .from(invoicePayments)
      .where(eq(invoicePayments.id, payment.id));
    expect(after?.voidedAt).toBeNull();
  });

  test("a payment a deduction depends on cannot move to another invoice or be deleted", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const otherAdvanceId = await seedPaidAdvance(0);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]);
    const move = async () =>
      await testDb
        .update(invoicePayments)
        .set({ invoiceId: otherAdvanceId })
        .where(eq(invoicePayments.invoiceId, advanceId));
    expect(guardMessageOf(await rejectionOf(move()))).toContain(
      "Deductions of an advance cannot exceed its payments",
    );
    const remove = async () =>
      await testDb
        .delete(invoicePayments)
        .where(eq(invoicePayments.invoiceId, advanceId));
    expect(guardMessageOf(await rejectionOf(remove()))).toContain(
      "Deductions of an advance cannot exceed its payments",
    );
  });

  test("an issued invoice keeps its deductions", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1000 }]);
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { invoiceNumber: `F-${invoiceId.slice(-12)}` },
        }),
      ),
    ).toEqual({ id: invoiceId });
    expect(await transition(invoiceId, "finalize")).toMatchObject({
      id: invoiceId,
    });
    const remove = async () =>
      await testDb
        .delete(invoiceAdvanceDeductions)
        .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId));
    expect(guardMessageOf(await rejectionOf(remove()))).toContain(
      "The deductions of an issued invoice cannot be removed",
    );
    expect(
      await testDb.$count(
        invoiceAdvanceDeductions,
        eq(invoiceAdvanceDeductions.invoiceId, invoiceId),
      ),
    ).toBeGreaterThan(0);
  });
});
