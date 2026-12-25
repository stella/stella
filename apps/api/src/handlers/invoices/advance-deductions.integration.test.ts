import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { desc, eq, inArray, sql } from "drizzle-orm";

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

// timeout: each test seeds invoices and runs several handler transactions against Postgres
setDefaultTimeout(120_000);
let testDb: TestDatabase;
let ids: TestIds;
let sellerId: SafeId<"sellerProfile">;
let otherSellerId: SafeId<"sellerProfile">;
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
  otherSellerId = await seedSellerProfile(testDb, ids.orgA, {
    legalName: "Kanzlei Isar",
    ...ISSUABLE_SELLER_PARTICULARS,
    country: "DE",
    defaultCurrency: "USD",
    isDefault: false,
  });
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
  await removeIssuingSeller(testDb, otherSellerId);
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

const recordPayment = async (
  invoiceId: SafeId<"invoice">,
  amount: number,
  voided: { voidedAt: Date; voidedBy: SafeId<"user"> } | null = null,
) => {
  const id = createSafeId<"invoicePayment">();
  await testDb.insert(invoicePayments).values({
    id,
    organizationId: ids.orgA,
    invoiceId,
    amount: cents(amount),
    paidOn: "2026-10-02",
    method: "bank_transfer",
    origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
    recordedBy: ids.userA1,
    ...voided,
  });
  return id;
};

type VatLine = { vatRateBps: number; net: number; vat: number };
type AdvanceOverrides = Partial<
  Omit<typeof invoices.$inferInsert, "id" | "organizationId">
> & { lines?: readonly VatLine[] };

/** An issued advance, 12.10 USD (10.00 net at 21 %) by default, with `paid` received. */
const seedPaidAdvance = async (
  paid: number,
  {
    lines = [{ vatRateBps: 2100, net: 1000, vat: 210 }],
    ...overrides
  }: AdvanceOverrides = {},
) => {
  const id = createSafeId<"invoice">();
  seededIds.push(id);
  const workspace = await testDb.query.workspaces.findFirst({
    where: { id: { eq: ids.wsA1 } },
    columns: { clientId: true },
  });
  const net = lines.reduce((sum, line) => sum + line.net, 0);
  const vat = lines.reduce((sum, line) => sum + line.vat, 0);
  const workspaceId = overrides.workspaceId ?? ids.wsA1;
  await testDb.insert(invoices).values({
    id,
    organizationId: ids.orgA,
    clientId: workspace?.clientId ?? null,
    documentType: "advance",
    invoiceNumber: `ZF-${id.slice(-12)}`,
    invoiceDate: "2026-10-01",
    currency: "USD",
    status: INVOICE_STATUS.FINALIZED,
    finalizedAt: new Date("2026-10-01T09:00:00Z"),
    sellerProfileId: sellerId,
    netAmount: cents(net),
    vatAmount: cents(vat),
    totalAmount: cents(net + vat),
    ...overrides,
    workspaceId,
  });
  await testDb.insert(invoiceLines).values(
    lines.map((line, position) => ({
      organizationId: ids.orgA,
      workspaceId,
      invoiceId: id,
      position,
      description: "Advance for the share purchase review",
      quantity: "1",
      unitPrice: cents(line.net),
      vatRateBps: line.vatRateBps,
      vatTreatment: "domestic_vat" as const,
      netAmount: cents(line.net),
      vatAmount: cents(line.vat),
      grossAmount: cents(line.net + line.vat),
      source: "manual" as const,
    })),
  );
  if (paid > 0) {
    await recordPayment(id, paid);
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

/** A draft final invoice, with one 20.00 USD net line at 21 % by default. */
const createFinalDraft = async (
  lines: readonly Pick<VatLine, "vatRateBps" | "net">[] = [
    { vatRateBps: 2100, net: 2000 },
  ],
) => {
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
  for (const line of lines) {
    expect(
      await createLine.handler(
        contextFor(createLine.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: {
            source: {
              type: "manual",
              description: "Share purchase review",
              quantity: "1",
              unitPriceMinor: line.net,
            },
            vatRateBps: line.vatRateBps,
            vatTreatment: "domestic_vat",
          },
        }),
      ),
    ).toHaveProperty("id");
  }
  return invoiceId;
};

const change = async (
  invoiceId: SafeId<"invoice">,
  body: Record<string, unknown>,
) =>
  await updateInvoice.handler(
    contextFor(updateInvoice.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body,
    }),
  );

/** What an invoice deducts, one row per advance and VAT rate, highest rate first. */
const storedDeductions = async (invoiceId: SafeId<"invoice">) =>
  await testDb
    .select({
      advanceInvoiceId: invoiceAdvanceDeductions.advanceInvoiceId,
      vatRateBps: invoiceAdvanceDeductions.vatRateBps,
      net: invoiceAdvanceDeductions.netAmount,
      vat: invoiceAdvanceDeductions.vatAmount,
      gross: invoiceAdvanceDeductions.grossAmount,
    })
    .from(invoiceAdvanceDeductions)
    .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId))
    .orderBy(desc(invoiceAdvanceDeductions.vatRateBps));

const storedTotal = async (invoiceId: SafeId<"invoice">) =>
  (
    await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
      columns: { totalAmount: true },
    })
  )?.totalAmount;

const REFUSED = { response: { code: "advance_deduction_refused" } };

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
    contextFor(transitionInvoice.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: { action },
    }),
  );

/** The advances a draft is offered, with what is left of each. */
const offeredAdvances = async (invoiceId: SafeId<"invoice">) => {
  const detail = await read(invoiceId);
  if (
    !("deductibleAdvances" in detail) ||
    detail.deductibleAdvances.type !== "complete"
  ) {
    return panic("Expected every deductible advance", { detail });
  }
  return new Map(
    detail.deductibleAdvances.rows.map((row) => [
      row.id,
      {
        paid: Number(row.paidAmount),
        deducted: Number(row.deductedAmount),
        left: Number(row.deductibleAmount),
      },
    ]),
  );
};

const seedCreditNote = async (
  originalInvoiceId: SafeId<"invoice">,
  status: "draft" | "void",
) => {
  const id = createSafeId<"invoice">();
  seededIds.push(id);
  await testDb.insert(invoices).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    documentType: "credit_note",
    originalInvoiceId,
    invoiceNumber: `D-${id.slice(-12)}`,
    invoiceDate: "2026-10-03",
    currency: "USD",
    sellerProfileId: sellerId,
    status,
    totalAmount: cents(-1210),
  });
};

describe("which advances a final invoice can deduct", () => {
  test.each([
    INVOICE_STATUS.FINALIZED,
    INVOICE_STATUS.SENT,
    INVOICE_STATUS.PAID,
  ])("a %s advance is offered and taken off", async (status) => {
    const advanceId = await seedPaidAdvance(1210, { status });
    const invoiceId = await createFinalDraft();
    expect((await offeredAdvances(invoiceId)).get(advanceId)).toEqual({
      paid: 1210,
      deducted: 0,
      left: 1210,
    });
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]),
    ).toEqual({ id: invoiceId });
    expect(await storedTotal(invoiceId)).toBe(cents(1210));
  });

  test.each<[string, () => AdvanceOverrides]>([
    [
      "never issued",
      () => ({ status: INVOICE_STATUS.DRAFT, finalizedAt: null }),
    ],
    ["void", () => ({ status: INVOICE_STATUS.VOID })],
    ["an ordinary invoice", () => ({ documentType: "invoice" })],
    ["issued by another seller", () => ({ sellerProfileId: otherSellerId })],
    [
      "for another client's matter",
      () => ({ workspaceId: ids.wsA2, clientId: ids.contactA2 }),
    ],
    ["in another currency", () => ({ currency: "EUR" })],
  ])(
    "one that is %s is neither offered nor taken off",
    async (_name, overrides) => {
      const advanceId = await seedPaidAdvance(1210, overrides());
      const invoiceId = await createFinalDraft();
      expect((await offeredAdvances(invoiceId)).has(advanceId)).toBe(false);
      expect(
        await deduct(invoiceId, [
          { advanceInvoiceId: advanceId, amount: 1210 },
        ]),
      ).toMatchObject({ code: 422, ...REFUSED });
      expect(await storedDeductions(invoiceId)).toEqual([]);
      expect(await storedTotal(invoiceId)).toBe(cents(2420));
    },
  );

  test("a credit note takes its advance out of reach until it is voided", async () => {
    const credited = await seedPaidAdvance(1210);
    await seedCreditNote(credited, "draft");
    const released = await seedPaidAdvance(1210);
    await seedCreditNote(released, "void");
    const invoiceId = await createFinalDraft();
    const offered = await offeredAdvances(invoiceId);
    expect([offered.has(credited), offered.has(released)]).toEqual([
      false,
      true,
    ]);
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: credited, amount: 1 }]),
    ).toMatchObject({ code: 422, ...REFUSED });
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: released, amount: 1210 }]),
    ).toEqual({ id: invoiceId });
  });

  test("a refused replacement leaves the old deductions, the total and what is left of each advance", async () => {
    const kept = await seedPaidAdvance(1210);
    const short = await seedPaidAdvance(605);
    const invoiceId = await createFinalDraft();
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: kept, amount: 1000 }]),
    ).toEqual({ id: invoiceId });
    const before = await storedDeductions(invoiceId);
    // The first replacement would fit; the second is one cent over its advance.
    expect(
      await deduct(invoiceId, [
        { advanceInvoiceId: kept, amount: 500 },
        { advanceInvoiceId: short, amount: 606 },
      ]),
    ).toMatchObject({ code: 409, ...REFUSED });
    expect(before.map(({ gross }) => Number(gross))).toEqual([1000]);
    expect(await storedDeductions(invoiceId)).toEqual(before);
    // 24.20 less the 10.00 it still deducts.
    expect(await storedTotal(invoiceId)).toBe(cents(1420));
    const offered = await offeredAdvances(await createFinalDraft());
    expect([offered.get(kept)?.left, offered.get(short)?.left]).toEqual([
      210, 605,
    ]);
  });

  test("the same advance is never taken off twice in one request", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    expect(
      await deduct(invoiceId, [
        { advanceInvoiceId: advanceId, amount: 100 },
        { advanceInvoiceId: advanceId, amount: 100 },
      ]),
    ).toMatchObject({ code: 422, ...REFUSED });
    expect(await storedDeductions(invoiceId)).toEqual([]);
  });

  test("only a final invoice with a seller deducts anything", async () => {
    const advanceId = await seedPaidAdvance(1210);
    for (const pinned of [
      { documentType: "advance" },
      { sellerProfileId: null },
    ]) {
      const invoiceId = await createFinalDraft();
      expect(await change(invoiceId, pinned)).toEqual({ id: invoiceId });
      expect((await offeredAdvances(invoiceId)).size).toBe(0);
      expect(
        await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1 }]),
      ).toMatchObject({ code: 422, ...REFUSED });
    }
  });
});

describe("how much of an advance is left", () => {
  test("received money, less voided payments and what other invoices took", async () => {
    const advanceId = await seedPaidAdvance(1000);
    await recordPayment(advanceId, 210);
    await recordPayment(advanceId, 500, {
      voidedAt: VOIDED_AT,
      voidedBy: ids.userA1,
    });
    const take = async (invoiceId: SafeId<"invoice">, amount: number) =>
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount }]);
    const first = await createFinalDraft();
    const second = await createFinalDraft();
    expect(await take(first, 400)).toEqual({ id: first });
    expect((await offeredAdvances(second)).get(advanceId)).toEqual({
      paid: 1210,
      deducted: 400,
      left: 810,
    });
    expect(await take(second, 811)).toMatchObject({
      code: 409,
      response: {
        code: "advance_deduction_refused",
        hint: expect.stringMatching(/^8\.10 USD of advance/u),
      },
    });
    expect(await take(second, 810)).toEqual({ id: second });

    // 210 / 1210 of 4.00 is 0.694; the second invoice gets all that is left,
    // so the two together take off exactly the advance's 10.00 and 2.10.
    expect(await storedDeductions(first)).toEqual([
      {
        advanceInvoiceId: advanceId,
        vatRateBps: 2100,
        net: cents(331),
        vat: cents(69),
        gross: cents(400),
      },
    ]);
    expect(await storedDeductions(second)).toEqual([
      {
        advanceInvoiceId: advanceId,
        vatRateBps: 2100,
        net: cents(669),
        vat: cents(141),
        gross: cents(810),
      },
    ]);
    expect(await read(advanceId)).toMatchObject({
      deductedBy: {
        type: "complete",
        rows: [
          { invoiceId: first, amount: 400 },
          { invoiceId: second, amount: 810 },
        ],
      },
    });
    const third = await createFinalDraft();
    expect((await offeredAdvances(third)).has(advanceId)).toBe(false);

    // A replacement does not count the amount it replaces, and a refused one
    // leaves that amount in place.
    expect(await take(first, 400)).toEqual({ id: first });
    expect(await take(first, 401)).toMatchObject({ code: 409, ...REFUSED });
    expect(await storedDeductions(first)).toMatchObject([
      { gross: cents(400) },
    ]);
    expect(await storedTotal(first)).toBe(cents(2020));
  });

  test("an advance at two VAT rates is taken off each rate in its share, VAT rounded half up", async () => {
    // 10 000.00 at 21 % and 5 000.00 at 12 %: 17 700.00 in all.
    const advanceId = await seedPaidAdvance(1_770_000, {
      lines: [
        { vatRateBps: 2100, net: 1_000_000, vat: 210_000 },
        { vatRateBps: 1200, net: 500_000, vat: 60_000 },
      ],
    });
    const invoiceId = await createFinalDraft([
      { vatRateBps: 2100, net: 2_000_000 },
      { vatRateBps: 1200, net: 1_000_000 },
    ]);
    expect(
      await deduct(invoiceId, [
        { advanceInvoiceId: advanceId, amount: 100_001 },
      ]),
    ).toEqual({ id: invoiceId });
    // 12 100 / 17 700 of 1 000.01 is 683.623, 5 600 / 17 700 is 316.387: the
    // odd cent goes to the larger remainder. VAT within them is 118.645 and
    // 33.899.
    expect(await storedDeductions(invoiceId)).toEqual([
      {
        advanceInvoiceId: advanceId,
        vatRateBps: 2100,
        net: cents(56_498),
        vat: cents(11_864),
        gross: cents(68_362),
      },
      {
        advanceInvoiceId: advanceId,
        vatRateBps: 1200,
        net: cents(28_249),
        vat: cents(3390),
        gross: cents(31_639),
      },
    ]);
    // 24 200.00 + 11 200.00 - 1 000.01.
    const detail = await read(invoiceId);
    expect(detail).toMatchObject({
      totalAmount: 3_439_999,
      advanceDeductions: [{ advanceInvoiceId: advanceId, amount: 100_001 }],
      totals: {
        netAmountMinor: 2_915_253,
        vatAmountMinor: 524_746,
        grossAmountMinor: 3_439_999,
      },
    });
    if (!("advanceDeductions" in detail)) {
      return panic("Expected an invoice detail", { detail });
    }
    // The read promises no order of the rates within an advance.
    expect(
      detail.advanceDeductions
        .flatMap(({ buckets }) => buckets)
        .toSorted((left, right) => right.vatRateBps - left.vatRateBps),
    ).toEqual([
      {
        vatRateBps: 2100,
        vatTreatment: "domestic_vat",
        netAmountMinor: cents(56_498),
        vatAmountMinor: cents(11_864),
        grossAmountMinor: cents(68_362),
      },
      {
        vatRateBps: 1200,
        vatTreatment: "domestic_vat",
        netAmountMinor: cents(28_249),
        vatAmountMinor: cents(3390),
        grossAmountMinor: cents(31_639),
      },
    ]);
    return undefined;
  });

  test("an advance is not taken off work billed at another VAT rate", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft([{ vatRateBps: 1200, net: 2000 }]);
    expect(
      await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]),
    ).toMatchObject({ code: 409, ...REFUSED });
    expect(await storedDeductions(invoiceId)).toEqual([]);
    expect(await storedTotal(invoiceId)).toBe(cents(2240));
  });

  test("a deducted draft keeps the seller its advance came from, and its other fields stay free", async () => {
    const advanceId = await seedPaidAdvance(1210);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1210 }]);
    expect(
      await change(invoiceId, { sellerProfileId: otherSellerId }),
    ).toMatchObject({ code: 409, ...REFUSED });
    expect(
      await change(invoiceId, {
        sellerProfileId: sellerId,
        currency: "USD",
        notes: "Balance after the advance",
      }),
    ).toEqual({ id: invoiceId });
    expect(await storedTotal(invoiceId)).toBe(cents(1210));
    // Taking the deductions off again asks for the whole amount.
    expect(await deduct(invoiceId, [])).toEqual({ id: invoiceId });
    expect(await storedTotal(invoiceId)).toBe(cents(2420));
  });
});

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

  test("a payment the deductions do not need can be voided", async () => {
    const advanceId = await seedPaidAdvance(1000);
    const spareId = await recordPayment(advanceId, 210);
    const invoiceId = await createFinalDraft();
    await deduct(invoiceId, [{ advanceInvoiceId: advanceId, amount: 1000 }]);
    expect(
      await voidPayment.handler(
        contextFor(voidPayment.handler, {
          params: {
            workspaceId: ids.wsA1,
            invoiceId: advanceId,
            paymentId: spareId,
          },
          body: {},
        }),
      ),
    ).toMatchObject({ id: spareId });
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
