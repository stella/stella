import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  IDEMPOTENCY_IN_PROGRESS_CODE,
  IDEMPOTENCY_KEY_REUSED_CODE,
} from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";
import { parseTimeZoneId, Temporal } from "@stll/time";

import { user as authUser } from "@/api/db/auth-schema";
import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";
import {
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoicePayments,
  invoices,
  organizationSettings,
} from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createResponseSet } from "@/api/http/context";
import type { AuditEvent } from "@/api/lib/audit-log";
import { exportPaidDate } from "@/api/lib/billing/invoice-export-records";
import {
  INVOICE_LEGACY_PAYMENT_BACKFILL,
  INVOICE_SENT_AT_BACKFILL,
  LEGACY_PAYMENT_NOTE,
} from "@/api/lib/billing/invoice-payment-backfill";
import { INVOICE_CREDITED_AMOUNT_EXTRA } from "@/api/lib/billing/invoice-payments";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { effectiveOrganizationTimeZone } from "@/api/lib/organization-time-zone";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { isRecord } from "@/api/lib/type-guards";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import {
  removeIssuingSeller,
  seedIssuingSeller,
} from "@/api/tests/helpers/issuing-seller";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readInvoiceById from "../get";
import readInvoices from "../list";
import transitionInvoice from "../transition";
import recordInvoicePayment from "./create";
import listInvoicePayments from "./list";
import voidInvoicePayment from "./void";

setDefaultTimeout(120_000); // timeout: the shared PGlite RLS fixture builds its schema once for the file

let testDb: TestDatabase;
let ids: TestIds;
const seededInvoiceIds: SafeId<"invoice">[] = [];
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
    if (seededInvoiceIds.length > 0) {
      // The owner connection removes what the request role may only void.
      await testDb
        .delete(invoicePayments)
        .where(inArray(invoicePayments.invoiceId, seededInvoiceIds));
      await testDb
        .delete(invoices)
        .where(inArray(invoices.id, seededInvoiceIds));
    }
    await removeIssuingSeller(testDb, issuingSellerId);
  } finally {
    await releaseRlsFixture();
  }
});

const PAID_ON = Temporal.Now.plainDateISO("UTC")
  .subtract({ days: 1 })
  .toString();

// A seeded sent (or paid) invoice was marked sent, as the send transition does.
const sentAtFor = (status: InvoiceStatus) =>
  status === INVOICE_STATUS.SENT || status === INVOICE_STATUS.PAID
    ? new Date("2026-06-24T09:00:00Z")
    : null;

/**
 * A seeded invoice. `legacy` seeds one as stored before payment records and
 * sent markers existed: no sent marker, and a paid one carries only paidAt.
 */
const seedInvoice = async ({
  status,
  totalAmount = 10_000,
  documentType = "invoice",
  originalInvoiceId,
  legacy,
}: {
  status: InvoiceStatus;
  totalAmount?: number;
  documentType?: "invoice" | "credit_note";
  originalInvoiceId?: SafeId<"invoice">;
  legacy?: { paidAt: Date | null };
}) => {
  const stored =
    legacy === undefined
      ? { sentAt: sentAtFor(status) }
      : { sentAt: null, paidAt: legacy.paidAt };
  const invoiceId = createSafeId<"invoice">();
  seededInvoiceIds.push(invoiceId);
  if (documentType === "credit_note") {
    const original =
      originalInvoiceId ??
      (await seedInvoice({
        status: INVOICE_STATUS.SENT,
        totalAmount: Math.abs(totalAmount),
      }));
    await testDb.insert(invoices).values({
      id: invoiceId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      invoiceNumber: `CN-PAY-${invoiceId}`,
      documentType,
      originalInvoiceId: original,
      invoiceDate: "2026-06-23",
      currency: "USD",
      sellerProfileId: issuingSellerId,
      status,
      ...stored,
      totalAmount: cents(totalAmount),
    });
    return invoiceId;
  }
  await testDb.insert(invoices).values({
    id: invoiceId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceNumber: `INV-PAY-${invoiceId}`,
    invoiceDate: "2026-06-23",
    currency: "USD",
    sellerProfileId: issuingSellerId,
    status,
    ...stored,
    totalAmount: cents(totalAmount),
  });
  return invoiceId;
};

type AnyHandler = { handler: (ctx: never) => Promise<unknown> };

const run = async (
  handler: AnyHandler,
  {
    params,
    query = {},
    body = {},
    route,
    auditEvents = [],
    request,
    workspaceId = ids.wsA1,
    userId = ids.userA1,
  }: {
    params: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    route: ApiRoutePath;
    auditEvents?: AuditEvent[];
    request?: Request;
    workspaceId?: SafeId<"workspace">;
    userId?: SafeId<"user">;
  },
) => {
  const recordAuditEvent = async (
    _tx: unknown,
    events: AuditEvent | AuditEvent[],
  ) => {
    auditEvents.push(...(Array.isArray(events) ? events : [events]));
  };
  return await handler.handler(
    asTestRaw<never>({
      getActiveWorkspaceIds: async () => [workspaceId],
      getAccessibleWorkspaces: async () => [
        { id: workspaceId, status: "active" },
      ],
      getWorkspaceAccess: async () => ({ id: workspaceId, status: "active" }),
      body,
      query,
      createAuditRecorder: () => recordAuditEvent,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      params: { workspaceId, ...params },
      recordAuditEvent,
      request:
        request ??
        new Request(`https://example.test/workspaces/${workspaceId}`),
      set: createResponseSet(),
      route,
      safeDb: createSafeDb(testDb, [workspaceId], ids.orgA, userId),
      scopedDb: createScopedDb(testDb, [workspaceId], ids.orgA, userId),
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      workspaceId,
    }),
  );
};

const record = async (
  invoiceId: SafeId<"invoice">,
  body: Record<string, unknown>,
  {
    auditEvents = [],
    idempotencyKey,
  }: {
    auditEvents?: AuditEvent[];
    idempotencyKey?: string;
  } = {},
) =>
  await run(recordInvoicePayment, {
    request: new Request(
      `https://example.test/v1/invoices/${ids.wsA1}/${invoiceId}/payments`,
      {
        method: "POST",
        headers:
          idempotencyKey === undefined
            ? {}
            : { "Idempotency-Key": idempotencyKey },
      },
    ),
    params: { invoiceId },
    // As the route parses it: text trimmed, blank text stored as none.
    body: v.parse(recordInvoicePayment.config.body, {
      paidOn: PAID_ON,
      method: "bank_transfer",
      ...body,
    }),
    route: "/v1/invoices/:workspaceId/:invoiceId/payments",
    auditEvents,
  });

const voidPayment = async (invoiceId: SafeId<"invoice">, paymentId: string) =>
  await run(voidInvoicePayment, {
    params: { invoiceId, paymentId },
    route: "/v1/invoices/:workspaceId/:invoiceId/payments/:paymentId/void",
  });

const readDetail = async (invoiceId: SafeId<"invoice">) =>
  await run(readInvoiceById, {
    params: { invoiceId },
    route: "/v1/invoices/:workspaceId/:invoiceId",
  });

const readStored = async (invoiceId: SafeId<"invoice">) =>
  await testDb.query.invoices.findFirst({
    where: { id: { eq: invoiceId } },
    columns: { status: true, paidAt: true, totalAmount: true },
  });

const storedPayments = async (invoiceId: SafeId<"invoice">) =>
  await testDb
    .select({
      amount: invoicePayments.amount,
      voided: invoicePayments.voidedAt,
    })
    .from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, invoiceId));

const storedPaymentIds = async (invoiceId: SafeId<"invoice">) =>
  (
    await testDb
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, invoiceId))
  ).map(({ id }) => id);

// The online phase's connection, over the fixture's database owner.
const onlineConnection = (): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await testDb.$client.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await testDb.$client.query(query, [...params])).rows,
  release: () => {},
});

const runInvoiceBackfills = async () => {
  const connection = onlineConnection();
  await INVOICE_SENT_AT_BACKFILL.repair(connection);
  await INVOICE_LEGACY_PAYMENT_BACKFILL.repair(connection);
};

const paymentIdOf = (result: unknown): string =>
  isRecord(result) && typeof result["id"] === "string"
    ? result["id"]
    : panic("Expected a recorded payment", { result });

const listedItems = (result: unknown): unknown[] =>
  isRecord(result) && Array.isArray(result["items"])
    ? result["items"]
    : panic("Expected an invoice page", { result });

describe("invoice payments", () => {
  test.each(["invoice", "credit_note"] as const)(
    "a zero-total %s settles only when sent, without a payment",
    async (documentType) => {
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.DRAFT,
        totalAmount: 0,
        documentType,
      });
      const changeStatus = async (action: "finalize" | "send") =>
        await run(transitionInvoice, {
          params: { invoiceId },
          body: { action },
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
        });
      expect(await changeStatus("finalize")).toEqual({ id: invoiceId });
      expect(await readStored(invoiceId)).toMatchObject({
        status: INVOICE_STATUS.FINALIZED,
        paidAt: null,
        totalAmount: 0,
      });
      expect(await record(invoiceId, { amount: 1 })).toMatchObject({
        code: 409,
        response: { message: "This invoice has nothing outstanding" },
      });
      expect(await changeStatus("send")).toEqual({ id: invoiceId });
      const stored = await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { status: true, paidAt: true, sentAt: true },
      });
      expect(stored?.status).toBe(INVOICE_STATUS.PAID);
      expect(stored?.paidAt).toBeInstanceOf(Date);
      expect(stored?.paidAt).toEqual(stored?.sentAt);
      expect(await storedPayments(invoiceId)).toEqual([]);
      expect(await record(invoiceId, { amount: 1 })).toMatchObject({
        code: 409,
        response: {
          message: "This invoice is already paid; nothing is outstanding",
        },
      });
    },
  );

  test("retrying a partial payment replays its receipt while a new intent can record the same amount", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const auditEvents: AuditEvent[] = [];
    const intent = { auditEvents, idempotencyKey: `deposit-${invoiceId}` };
    const payment = { amount: 3000 };
    const first = await record(invoiceId, payment, intent);
    const firstId = paymentIdOf(first);

    const retry = await record(invoiceId, payment, intent);
    if (!(retry instanceof Response)) {
      panic("Expected the stored payment response", { retry });
    }
    expect(retry.status).toBe(200);
    expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await retry.json()).toEqual(first);
    expect(await record(invoiceId, { amount: 3100 }, intent)).toMatchObject({
      code: 422,
      response: { code: IDEMPOTENCY_KEY_REUSED_CODE },
    });
    expect([firstId]).toEqual(await storedPaymentIds(invoiceId));
    expect(auditEvents).toHaveLength(1);

    const second = await record(invoiceId, payment, {
      auditEvents,
      idempotencyKey: `instalment-${invoiceId}`,
    });
    const secondId = paymentIdOf(second);
    expect(secondId).not.toBe(firstId);
    expect([firstId, secondId].toSorted()).toEqual(
      (await storedPaymentIds(invoiceId)).toSorted(),
    );
    expect(auditEvents).toHaveLength(2);
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
      paidAmount: 6000,
      outstandingAmount: 4000,
    });
  });

  test("a final payment survives an overlapping retry and a retry after settlement", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const payment = { amount: 10_000 };
    const intent = { idempotencyKey: `final-${invoiceId}` };
    const submit = async () => await record(invoiceId, payment, intent);
    const results = await Promise.all([submit(), submit()]);
    const original = results.find(
      (result) => isRecord(result) && "id" in result,
    );
    const paymentId = paymentIdOf(original);
    const overlapping = results.find((result) => result !== original);
    // Depending on scheduling the second claim sees a pending or a completed receipt.
    if (overlapping instanceof Response) {
      expect(overlapping.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await overlapping.json()).toEqual(original);
    } else {
      expect(overlapping).toMatchObject({
        code: 409,
        response: { code: IDEMPOTENCY_IN_PROGRESS_CODE },
      });
    }
    const replay = await submit();
    if (!(replay instanceof Response)) {
      panic("Expected a replay after settlement", { replay });
    }
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(original);
    expect([paymentId]).toEqual(await storedPaymentIds(invoiceId));
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.PAID,
      outstandingAmount: 0,
    });
  });

  test("a failed receipt completion rolls back settlement and frees the same intent for retry", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const submit = async () =>
      await record(
        invoiceId,
        { amount: 10_000 },
        {
          idempotencyKey: `rollback-${invoiceId}`,
        },
      );
    // Allow the claim, then fail only when the handler stores its final response.
    await testDb.$client.query(`ALTER TABLE request_idempotency_receipts
      ADD CONSTRAINT payment_receipt_fixture CHECK (
        idempotency_key NOT LIKE 'rollback-%' OR completed_at IS NULL
      ) NOT VALID`);
    try {
      expect(await submit()).toMatchObject({ code: 500 });
      expect(await storedPaymentIds(invoiceId)).toEqual([]);
      expect(await readDetail(invoiceId)).toMatchObject({
        status: INVOICE_STATUS.SENT,
        outstandingAmount: 10_000,
      });
    } finally {
      await testDb.$client.query(
        "ALTER TABLE request_idempotency_receipts DROP CONSTRAINT payment_receipt_fixture",
      );
    }
    const paymentId = paymentIdOf(await submit());
    expect([paymentId]).toEqual(await storedPaymentIds(invoiceId));
  });

  test("a partial payment keeps the invoice sent; the remainder marks it paid", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const auditEvents: AuditEvent[] = [];

    const first = await record(
      invoiceId,
      { amount: 4000, reference: "  VS 2026001 ", note: "" },
      { auditEvents },
    );
    expect(first).toMatchObject({
      invoiceId,
      amount: 4000,
      paidOn: PAID_ON,
      method: "bank_transfer",
      reference: "VS 2026001",
      note: null,
      recordedBy: ids.userA1,
      voidedAt: null,
    });
    expect(await readStored(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
      paidAt: null,
    });
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
      paidAmount: 4000,
      outstandingAmount: 6000,
      payments: [
        { id: paymentIdOf(first), amount: 4000, evidence: "recorded" },
      ],
    });

    expect(
      await record(invoiceId, { amount: 6000, method: "card" }),
    ).toMatchObject({ amount: 6000, method: "card" });
    const stored = await readStored(invoiceId);
    expect(stored?.status).toBe(INVOICE_STATUS.PAID);
    expect(stored?.paidAt).toBeInstanceOf(Date);
    expect(await readDetail(invoiceId)).toMatchObject({
      paidAmount: 10_000,
      outstandingAmount: 0,
    });
    expect(auditEvents).toEqual([
      expect.objectContaining({
        resourceId: invoiceId,
        changes: expect.objectContaining({
          paidAmount: { old: 0, new: 4000 },
        }),
      }),
    ]);
  });

  test("a payment above the outstanding amount is refused and writes nothing", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 7000 });

    expect(await record(invoiceId, { amount: 3001 })).toMatchObject({
      code: 409,
      response: {
        message: "The payment is more than the invoice's outstanding amount",
        hint: "30.00 USD is outstanding; record that amount or less.",
      },
    });
    expect(await storedPayments(invoiceId)).toEqual([
      { amount: cents(7000), voided: null },
    ]);
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.SENT);
  });

  test.each([
    [INVOICE_STATUS.DRAFT, "A draft invoice cannot take payments"],
    [INVOICE_STATUS.VOID, "A void invoice cannot take payments"],
  ])("a %s invoice takes no payment", async (status, message) => {
    const invoiceId = await seedInvoice({ status });
    expect(await record(invoiceId, { amount: 100 })).toMatchObject({
      code: 409,
      response: { message },
    });
    expect(await storedPayments(invoiceId)).toEqual([]);
    expect((await readStored(invoiceId))?.status).toBe(status);
  });

  test("a payment dated today in the organization's time zone is taken, one dated a day later is refused", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    // Until 10:00 UTC it is still yesterday in Pago Pago (UTC-11); from then
    // on it is already tomorrow on Kiritimati (UTC+14). The organization's day
    // is therefore never the UTC day, and never ends while the test runs.
    const zone =
      Temporal.Now.zonedDateTimeISO("UTC").hour < 10
        ? "Pacific/Pago_Pago"
        : "Pacific/Kiritimati";
    const timeZone = parseTimeZoneId(zone) ?? panic("Unknown test time zone");
    const settings = await testDb.query.organizationSettings.findFirst({
      where: { organizationId: { eq: ids.orgA } },
      columns: { timeZone: true },
    });
    await testDb
      .insert(organizationSettings)
      .values({ organizationId: ids.orgA, timeZone })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { timeZone },
      });
    try {
      const today = Temporal.Now.plainDateISO(zone);
      expect(
        await record(invoiceId, {
          amount: 100,
          paidOn: today.add({ days: 1 }).toString(),
        }),
      ).toMatchObject({
        code: 422,
        response: { message: "A payment cannot be dated in the future" },
      });
      expect(await storedPayments(invoiceId)).toEqual([]);
      paymentIdOf(
        await record(invoiceId, { amount: 100, paidOn: today.toString() }),
      );
      expect(await storedPayments(invoiceId)).toEqual([
        { amount: cents(100), voided: null },
      ]);
    } finally {
      if (settings === undefined) {
        await testDb
          .delete(organizationSettings)
          .where(eq(organizationSettings.organizationId, ids.orgA));
      } else {
        await testDb
          .update(organizationSettings)
          .set({ timeZone: settings.timeZone })
          .where(eq(organizationSettings.organizationId, ids.orgA));
      }
    }
  });

  test("a paid invoice stays paid while its payments cover what a credit note leaves of it", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 7000 });
    const last = paymentIdOf(await record(invoiceId, { amount: 3000 }));
    await seedInvoice({
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      totalAmount: -3000,
    });
    // 100.00 less 30.00 credited is the 70.00 the first payment brought.
    expect(await voidPayment(invoiceId, last)).toMatchObject({ id: last });
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);
  });

  test("a refund may leave on the day of its credit note, but not for a void original", async () => {
    const day = "2026-06-23";
    const refundOf = async (original: SafeId<"invoice">) =>
      await record(
        await seedInvoice({
          status: INVOICE_STATUS.SENT,
          documentType: "credit_note",
          originalInvoiceId: original,
          totalAmount: -2500,
        }),
        { amount: 2500, paidOn: day },
      );
    const paid = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(paid, { amount: 10_000, paidOn: day });
    paymentIdOf(await refundOf(paid));

    const voided = await seedInvoice({ status: INVOICE_STATUS.VOID });
    expect(await refundOf(voided)).toMatchObject({ code: 404 });
  });

  test("voiding a payment keeps its record and returns a paid invoice to sent", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 10_000 }));
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);

    expect(await voidPayment(invoiceId, paymentId)).toMatchObject({
      id: paymentId,
      voidedAt: expect.any(String),
    });
    expect(await readStored(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
      paidAt: null,
    });
    const [kept] = await storedPayments(invoiceId);
    expect(kept?.amount).toBe(cents(10_000));
    expect(kept?.voided).toBeInstanceOf(Date);
    expect(await voidPayment(invoiceId, paymentId)).toMatchObject({
      code: 404,
    });
    expect(
      await run(listInvoicePayments, {
        params: { invoiceId },
        route: "/v1/invoices/:workspaceId/:invoiceId/payments",
      }),
    ).toMatchObject({
      currency: "USD",
      paidAmount: 0,
      outstandingAmount: 10_000,
      items: [{ id: paymentId, voidedAt: expect.any(String) }],
    });
    // The voided payment no longer counts: the full amount can be paid again.
    await record(invoiceId, { amount: 10_000 });
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);
  });

  test("repairing a newly settled finalized invoice preserves its unsent state", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const paymentId = paymentIdOf(
      await record(invoiceId, {
        amount: 10_000,
        note: LEGACY_PAYMENT_NOTE,
      }),
    );
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.PAID,
      sentAt: null,
    });
    const before = await readDetail(invoiceId);
    await runInvoiceBackfills();
    expect(await readDetail(invoiceId)).toEqual(before);
    await voidPayment(invoiceId, paymentId);
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.FINALIZED,
      sentAt: null,
      paidAt: null,
    });
  });

  test("invoice repairs are a fixed point after new-flow sequences", async () => {
    await assertProperty(
      "invoice repairs are a fixed point after new-flow sequences",
      fc.asyncProperty(
        fc.boolean(),
        fc.array(fc.constantFrom("send", "pay", "void"), {
          minLength: 1,
          maxLength: 8,
        }),
        async (zeroTotal, actions) => {
          const invoiceId = await seedInvoice({
            status: INVOICE_STATUS.FINALIZED,
            totalAmount: zeroTotal ? 0 : 10_000,
          });
          let paymentId: string | null = null;
          for (const action of actions) {
            const stored =
              (await readStored(invoiceId)) ??
              panic("Expected generated invoice");
            switch (action) {
              case "send":
                if (stored.status === INVOICE_STATUS.FINALIZED) {
                  expect(
                    await run(transitionInvoice, {
                      params: { invoiceId },
                      body: { action: "send" },
                      route: "/v1/invoices/:workspaceId/:invoiceId/transition",
                    }),
                  ).toEqual({ id: invoiceId });
                }
                break;
              case "pay":
                if (
                  !zeroTotal &&
                  (stored.status === INVOICE_STATUS.FINALIZED ||
                    stored.status === INVOICE_STATUS.SENT)
                ) {
                  paymentId = paymentIdOf(
                    await record(invoiceId, { amount: 10_000 }),
                  );
                }
                break;
              case "void":
                if (paymentId !== null) {
                  expect(await voidPayment(invoiceId, paymentId)).toMatchObject(
                    { id: paymentId },
                  );
                  paymentId = null;
                }
                break;
              default:
                action satisfies never;
            }
            const before = await readDetail(invoiceId);
            await runInvoiceBackfills();
            expect(await readDetail(invoiceId)).toEqual(before);
          }
        },
      ),
      { numRuns: 12 },
    );
  });

  test("settling a sent invoice without a marker retains its sent state on void", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      legacy: { paidAt: null },
    });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 10_000 }));
    expect(await readDetail(invoiceId)).toMatchObject({
      sentAt: expect.any(String),
    });
    await voidPayment(invoiceId, paymentId);
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
    });
  });

  test("a finalized invoice takes payments, is paid when settled and returns to finalized", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    await record(invoiceId, { amount: 4000 });
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.FINALIZED,
      sentAt: null,
      paidAmount: 4000,
      outstandingAmount: 6000,
    });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 6000 }));
    const paid = await readStored(invoiceId);
    expect(paid?.status).toBe(INVOICE_STATUS.PAID);
    expect(paid?.paidAt).toBeInstanceOf(Date);

    await voidPayment(invoiceId, paymentId);
    // Never marked sent, so it goes back to finalized, not sent.
    expect(await readStored(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.FINALIZED,
      paidAt: null,
    });
  });

  test("an invoice sent by the transition returns to sent when its payment is voided", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    expect(
      await run(transitionInvoice, {
        params: { invoiceId },
        body: { action: "send" },
        route: "/v1/invoices/:workspaceId/:invoiceId/transition",
      }),
    ).toEqual({ id: invoiceId });
    const sent = await testDb.query.invoices.findFirst({
      where: { id: { eq: invoiceId } },
      columns: { sentAt: true },
    });
    expect(sent?.sentAt).toBeInstanceOf(Date);
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 10_000 }));
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);
    await voidPayment(invoiceId, paymentId);
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.SENT);
  });

  test("a finalized invoice with unvoided payments cannot be reverted to draft", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.FINALIZED });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 2500 }));
    const revert = async () =>
      await run(transitionInvoice, {
        params: { invoiceId },
        body: { action: "revert_to_draft" },
        route: "/v1/invoices/:workspaceId/:invoiceId/transition",
      });
    expect(await revert()).toMatchObject({
      code: 409,
      response: {
        message: "Void the invoice's payments before reverting it to draft",
      },
    });
    expect((await readStored(invoiceId))?.status).toBe(
      INVOICE_STATUS.FINALIZED,
    );
    await voidPayment(invoiceId, paymentId);
    expect(await revert()).toEqual({ id: invoiceId });
  });

  test("a paid invoice takes no further payment until one is voided", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 10_000 }));
    expect(await record(invoiceId, { amount: 1 })).toMatchObject({
      code: 409,
      response: {
        message: "This invoice is already paid; nothing is outstanding",
      },
    });
    await voidPayment(invoiceId, paymentId);
    expect(await record(invoiceId, { amount: 1 })).toMatchObject({
      amount: 1,
    });
  });

  test("an invoice sent before sent markers existed is backfilled and returns to sent", async () => {
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      legacy: { paidAt: null },
    });
    await INVOICE_SENT_AT_BACKFILL.repair(onlineConnection());
    expect(await readDetail(invoiceId)).toMatchObject({
      sentAt: expect.any(String),
    });

    const paymentId = paymentIdOf(await record(invoiceId, { amount: 10_000 }));
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);
    await voidPayment(invoiceId, paymentId);
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.SENT);
  });

  test("a legacy settlement remains eligible when its payment is repaired before its sent marker", async () => {
    const paidAt = new Date("2026-07-01T10:00:00Z");
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.PAID,
      legacy: { paidAt },
    });
    await INVOICE_LEGACY_PAYMENT_BACKFILL.repair(onlineConnection());
    expect(await readDetail(invoiceId)).toMatchObject({
      sentAt: null,
      paidAmount: 10_000,
      outstandingAmount: 0,
    });
    await INVOICE_SENT_AT_BACKFILL.repair(onlineConnection());
    expect(await readDetail(invoiceId)).toMatchObject({
      sentAt: paidAt.toISOString(),
    });
  });

  test("an invoice marked paid before payment records existed gets its settling payment", async () => {
    const paidAt = new Date("2026-07-01T10:00:00Z");
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.PAID,
      legacy: { paidAt },
    });
    const creditNoteId = await seedInvoice({
      status: INVOICE_STATUS.PAID,
      documentType: "credit_note",
      totalAmount: -2500,
      legacy: { paidAt },
    });
    await runInvoiceBackfills();

    const detail = await readDetail(invoiceId);
    expect(detail).not.toHaveProperty("payments.0.origin");
    expect(detail).toMatchObject({
      status: INVOICE_STATUS.PAID,
      sentAt: paidAt.toISOString(),
      paidAmount: 10_000,
      outstandingAmount: 0,
      payments: [
        {
          amount: 10_000,
          paidOn: "2026-07-01",
          method: "other",
          note: LEGACY_PAYMENT_NOTE,
          evidence: "settlement",
          recordedBy: null,
          voidedAt: null,
        },
      ],
    });
    expect(await readDetail(creditNoteId)).toMatchObject({
      paidAmount: 2500,
      outstandingAmount: 0,
      payments: [{ amount: 2500, evidence: "settlement" }],
    });
    expect(await record(invoiceId, { amount: 4000 })).toMatchObject({
      code: 409,
    });
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.PAID);

    // Voiding the recorded settlement reopens it as the sent invoice it was.
    const [settlement] = await storedPaymentIds(invoiceId);
    await voidPayment(invoiceId, settlement ?? "");
    expect(await readDetail(invoiceId)).toMatchObject({
      status: INVOICE_STATUS.SENT,
      outstandingAmount: 10_000,
      payments: [{ evidence: "settlement", voidedAt: expect.any(String) }],
    });
  });

  test.each(["explicit", "practice-jurisdiction"] as const)(
    "legacy settlements preserve the organization's export day across the backfill (%s zone)",
    async (zoneSource) => {
      const paidAt = new Date("2026-07-01T23:30:00Z");
      const invoiceId = await seedInvoice({
        status: INVOICE_STATUS.PAID,
        legacy: { paidAt },
      });
      const settings = await testDb.query.organizationSettings.findFirst({
        where: { organizationId: { eq: ids.orgA } },
      });
      const timeZone =
        zoneSource === "explicit"
          ? (parseTimeZoneId("Europe/Prague") ??
            panic("Unknown test time zone"))
          : null;
      const practiceJurisdictions = [
        { countryCode: "CZ", isPrimary: true },
      ] as const;
      await testDb
        .insert(organizationSettings)
        .values({
          organizationId: ids.orgA,
          timeZone,
          practiceJurisdictions: [...practiceJurisdictions],
        })
        .onConflictDoUpdate({
          target: organizationSettings.organizationId,
          set: { timeZone, practiceJurisdictions: [...practiceJurisdictions] },
        });
      const exportDate = async () => {
        const scopedDb = createScopedDb(
          testDb,
          [ids.wsA1],
          ids.orgA,
          ids.userA1,
        );
        return await scopedDb(async (tx) => {
          const invoice =
            (await tx.query.invoices.findFirst({
              where: { id: { eq: invoiceId } },
              columns: { status: true, paidAt: true, totalAmount: true },
              extras: INVOICE_CREDITED_AMOUNT_EXTRA,
              with: {
                payments: {
                  columns: { amount: true, paidOn: true, voidedAt: true },
                },
              },
            })) ?? panic("Expected legacy invoice");
          const storedSettings =
            (await tx.query.organizationSettings.findFirst({
              where: { organizationId: { eq: ids.orgA } },
              columns: { timeZone: true, practiceJurisdictions: true },
            })) ?? panic("Expected organization settings");
          return exportPaidDate(
            invoice,
            effectiveOrganizationTimeZone(storedSettings),
          );
        });
      };
      try {
        expect(paidAt.toISOString().slice(0, 10)).toBe("2026-07-01");
        const before = await exportDate();
        expect(before).toBe("2026-07-02");
        await runInvoiceBackfills();
        expect(await readDetail(invoiceId)).toMatchObject({
          payments: [{ paidOn: "2026-07-02" }],
        });
        expect(await exportDate()).toBe(before);
      } finally {
        if (settings === undefined) {
          await testDb
            .delete(organizationSettings)
            .where(eq(organizationSettings.organizationId, ids.orgA));
        } else {
          await testDb
            .update(organizationSettings)
            .set({
              timeZone: settings.timeZone,
              practiceJurisdictions: settings.practiceJurisdictions,
            })
            .where(eq(organizationSettings.organizationId, ids.orgA));
        }
      }
    },
  );

  test("the invoice backfills reach a fixed point: a second run changes nothing", async () => {
    const paidId = await seedInvoice({
      status: INVOICE_STATUS.PAID,
      legacy: { paidAt: new Date("2026-07-02T08:00:00Z") },
    });
    const sentId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      legacy: { paidAt: null },
    });
    const connection = onlineConnection();
    expect(
      (await INVOICE_LEGACY_PAYMENT_BACKFILL.readCompletion(connection)).type,
    ).toBe("incomplete");
    expect(
      (await INVOICE_SENT_AT_BACKFILL.readCompletion(connection)).type,
    ).toBe("incomplete");
    await runInvoiceBackfills();
    const snapshot = async () => ({
      invoices: await testDb
        .select()
        .from(invoices)
        .where(inArray(invoices.id, [paidId, sentId])),
      payments: await testDb
        .select()
        .from(invoicePayments)
        .where(inArray(invoicePayments.invoiceId, [paidId, sentId])),
    });
    const first = await snapshot();
    expect(first.payments).toHaveLength(1);
    await runInvoiceBackfills();
    expect(await snapshot()).toEqual(first);
    expect(
      (await INVOICE_LEGACY_PAYMENT_BACKFILL.readCompletion(connection)).type,
    ).toBe("complete");
    expect(
      (await INVOICE_SENT_AT_BACKFILL.readCompletion(connection)).type,
    ).toBe("complete");
  });

  test("an invoice with unvoided payments cannot be voided", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 2500 }));
    const transition = async () =>
      await run(transitionInvoice, {
        params: { invoiceId },
        body: { action: "void" },
        route: "/v1/invoices/:workspaceId/:invoiceId/transition",
      });

    expect(await transition()).toMatchObject({
      code: 409,
      response: {
        message: "Void the invoice's payments before voiding the invoice",
      },
    });
    expect((await readStored(invoiceId))?.status).toBe(INVOICE_STATUS.SENT);
    await voidPayment(invoiceId, paymentId);
    expect(await transition()).toEqual({ id: invoiceId });
  });

  test("a draft credit previews the original without changing either balance", async () => {
    const originalInvoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
    });
    await record(originalInvoiceId, { amount: 6500 });
    const prior = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId,
      totalAmount: -1000,
    });
    const invoiceId = await seedInvoice({
      status: INVOICE_STATUS.DRAFT,
      documentType: "credit_note",
      originalInvoiceId,
      totalAmount: -3000,
    });
    const before = await readDetail(originalInvoiceId);
    expect(await readDetail(invoiceId)).toMatchObject({
      refundLimit: 0,
      originalInvoice: {
        id: originalInvoiceId,
        creditPreview: {
          current: { outstandingAmount: 2500, excessAmount: 0 },
          projected: { outstandingAmount: 0, excessAmount: 500 },
        },
      },
    });
    expect(await readDetail(prior)).toMatchObject({
      originalInvoice: { creditPreview: null },
    });
    expect(await readDetail(originalInvoiceId)).toEqual(before);
    expect(await storedPayments(invoiceId)).toEqual([]);
    expect(
      await run(readInvoiceById, {
        params: { invoiceId },
        route: "/v1/invoices/:workspaceId/:invoiceId",
        workspaceId: ids.wsA2,
        userId: ids.userA2,
      }),
    ).toMatchObject({ code: 404 });
    await record(originalInvoiceId, { amount: 2500 });
    expect(await readDetail(invoiceId)).toMatchObject({
      originalInvoice: {
        creditPreview: {
          current: { outstandingAmount: 0, excessAmount: 0 },
          projected: { outstandingAmount: 0, excessAmount: 3000 },
        },
      },
    });
  });

  test("a draft credit shows only the excess left after sibling refunds", async () => {
    const originalInvoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
    });
    await record(originalInvoiceId, { amount: 10_000 });
    const credit = {
      documentType: "credit_note",
      originalInvoiceId,
      totalAmount: -1000,
    } as const;
    const issued = await seedInvoice({
      ...credit,
      status: INVOICE_STATUS.SENT,
    });
    const draft = await seedInvoice({
      ...credit,
      status: INVOICE_STATUS.DRAFT,
    });
    expect(await readDetail(draft)).toMatchObject({
      originalInvoice: {
        creditPreview: {
          current: { excessAmount: 1000 },
          projected: { excessAmount: 2000 },
        },
      },
    });
    const partial = paymentIdOf(await record(issued, { amount: 500 }));
    const previewAfterRefund = async (remaining: number) => {
      const before = await readDetail(originalInvoiceId);
      expect(await readDetail(draft)).toMatchObject({
        originalInvoice: {
          creditPreview: {
            current: { outstandingAmount: 0, excessAmount: remaining },
            projected: { outstandingAmount: 0, excessAmount: remaining + 1000 },
          },
        },
      });
      expect(await readDetail(originalInvoiceId)).toEqual(before);
      expect(await storedPayments(draft)).toEqual([]);
    };
    await previewAfterRefund(500);
    await record(issued, { amount: 500 });
    await previewAfterRefund(0);
    await voidPayment(issued, partial);
    await previewAfterRefund(500);
    expect(
      await run(readInvoiceById, {
        params: { invoiceId: draft },
        route: "/v1/invoices/:workspaceId/:invoiceId",
        workspaceId: ids.wsA2,
        userId: ids.userA2,
      }),
    ).toMatchObject({ code: 404 });
  });

  test("an old paid mark on a sibling credit cannot prove a refund", async () => {
    const originalInvoiceId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
    });
    await record(originalInvoiceId, { amount: 10_000 });
    const credit = {
      documentType: "credit_note",
      originalInvoiceId,
      totalAmount: -1000,
    } as const;
    await seedInvoice({
      ...credit,
      status: INVOICE_STATUS.PAID,
      legacy: { paidAt: new Date("2026-06-24T09:00:00Z") },
    });
    const draft = await seedInvoice({
      ...credit,
      status: INVOICE_STATUS.DRAFT,
    });
    expect(await readDetail(draft)).toMatchObject({
      originalInvoice: { creditPreview: null },
    });
  });

  test("a credit note settles when its refund reaches the credited amount", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 10_000 });
    const creditNoteId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      totalAmount: -2500,
    });
    expect(await record(creditNoteId, { amount: 2501 })).toMatchObject({
      code: 409,
    });
    await record(creditNoteId, { amount: 2500 });
    expect((await readStored(creditNoteId))?.status).toBe(INVOICE_STATUS.PAID);
  });

  test("sibling credit notes share the refund budget and a retry replays the same payout", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 7000 });
    const credit = {
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      totalAmount: -4000,
    } as const;
    const first = await seedInvoice(credit);
    const second = await seedInvoice(credit);
    const intent = { idempotencyKey: `refund-${first}` };
    const payout = await record(first, { amount: 4000 }, intent);
    const replay = await record(first, { amount: 4000 }, intent);
    if (!(replay instanceof Response)) {
      panic("Expected the refund receipt");
    }
    expect(await replay.json()).toEqual(payout);
    expect(await readDetail(second)).toMatchObject({ refundLimit: 1000 });
    expect(await record(second, { amount: 1001 })).toMatchObject({ code: 409 });
    await record(second, { amount: 1000 });
    expect(await readDetail(invoiceId)).toMatchObject({
      refundedAmount: 5000,
      outstandingAmount: 0,
      settlement: { kind: "paid" },
    });
  });

  test("a refund entered late keeps the receipts of later refunds", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const receiptDays = ["2026-06-24", "2026-06-26", "2026-06-28"];
    for (const paidOn of receiptDays) {
      paymentIdOf(await record(invoiceId, { amount: 3000, paidOn }));
    }
    const creditNoteId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      totalAmount: -10_000,
    });
    const refund = async (paidOn: string, amount: number) =>
      await record(creditNoteId, { amount, paidOn });
    paymentIdOf(await refund("2026-06-27", 4000));
    // 3000 is free on the 25th and 5000 today, but only 2000 on the 27th.
    expect(await refund("2026-06-25", 2001)).toMatchObject({ code: 409 });
    paymentIdOf(await refund("2026-06-25", 2000));
    expect(await refund("2026-06-25", 1)).toMatchObject({ code: 409 });
    paymentIdOf(await refund("2026-06-28", 3000));
    expect(await readDetail(creditNoteId)).toMatchObject({ refundLimit: 0 });
  });

  test("refunds follow the original receipt through partial, full and voided payouts", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 6000 }));
    const creditNoteId = await seedInvoice({
      status: INVOICE_STATUS.SENT,
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      totalAmount: -10_000,
    });
    expect(await readDetail(creditNoteId)).toMatchObject({ refundLimit: 6000 });
    expect(await record(creditNoteId, { amount: 6001 })).toMatchObject({
      code: 409,
    });
    expect(
      await record(creditNoteId, { amount: 1, paidOn: "2026-06-22" }),
    ).toMatchObject({ code: 409 });
    const partial = paymentIdOf(await record(creditNoteId, { amount: 2500 }));
    expect(await readDetail(invoiceId)).toMatchObject({
      paidAmount: 6000,
      refundedAmount: 2500,
      outstandingAmount: 0,
      settlement: { kind: "overpaid", refundAmount: 3500 },
      creditNotes: { rows: [{ id: creditNoteId, refundedAmount: 2500 }] },
    });
    expect(await voidPayment(invoiceId, paymentId)).toMatchObject({
      code: 409,
    });
    const rest = paymentIdOf(await record(creditNoteId, { amount: 3500 }));
    expect(await readDetail(invoiceId)).toMatchObject({
      paidAmount: 6000,
      refundedAmount: 6000,
      outstandingAmount: 0,
      settlement: { kind: "paid" },
    });
    expect(await record(creditNoteId, { amount: 1 })).toMatchObject({
      code: 409,
    });
    await voidPayment(creditNoteId, partial);
    expect(await readDetail(invoiceId)).toMatchObject({
      settlement: { kind: "overpaid", refundAmount: 2500 },
    });
    await voidPayment(creditNoteId, rest);
    await voidPayment(invoiceId, paymentId);
    expect(await readDetail(invoiceId)).toMatchObject({
      paidAmount: 0,
      refundedAmount: 0,
      settlement: { kind: "credited" },
    });
    expect(await record(creditNoteId, { amount: 1 })).toMatchObject({
      code: 409,
    });
  });

  test("the invoice list shows each invoice's paid and outstanding amounts", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const paymentId = paymentIdOf(await record(invoiceId, { amount: 1500 }));
    await record(invoiceId, { amount: 500 });
    await voidPayment(invoiceId, paymentId);

    // Oldest first and paged: the other tests' invoices come before this one.
    const items: unknown[] = [];
    let cursor: string | undefined;
    do {
      const listed = await run(readInvoices, {
        params: {},
        query: cursor === undefined ? {} : { cursor },
        route: "/v1/invoices/:workspaceId",
      });
      items.push(...listedItems(listed));
      cursor =
        isRecord(listed) && typeof listed["nextCursor"] === "string"
          ? listed["nextCursor"]
          : undefined;
    } while (cursor !== undefined);
    expect(
      items.find((item) => isRecord(item) && item["id"] === invoiceId),
    ).toMatchObject({
      status: INVOICE_STATUS.SENT,
      totalAmount: 10_000,
      paidAmount: 500,
      outstandingAmount: 9500,
    });
  });

  test("a member without the invoice's matter sees none of its payments", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 1000 });
    const outsider = createSafeDb(testDb, [ids.wsA2], ids.orgA, ids.userA2);
    const visible = await outsider(
      async (tx) =>
        await tx
          .select({ id: invoicePayments.id })
          .from(invoicePayments)
          .where(eq(invoicePayments.invoiceId, invoiceId)),
    );
    expect(visible.unwrap()).toEqual([]);
    const owner = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
    const own = await owner(
      async (tx) =>
        await tx
          .select({ id: invoicePayments.id })
          .from(invoicePayments)
          .where(eq(invoicePayments.invoiceId, invoiceId)),
    );
    expect(own.unwrap()).toHaveLength(1);
  });

  test("another organization cannot attach a payment to the invoice", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    const otherOrganization = createSafeDb(
      testDb,
      [ids.wsB1],
      ids.orgB,
      ids.userB1,
    );
    const insert = await otherOrganization(
      async (tx) =>
        await tx.insert(invoicePayments).values({
          organizationId: ids.orgB,
          invoiceId,
          amount: cents(100),
          paidOn: PAID_ON,
          method: "cash",
          origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
          recordedBy: ids.userB1,
        }),
    );
    expect(insert.isErr()).toBe(true);
    expect(await storedPayments(invoiceId)).toEqual([]);
  });

  test("the request role cannot delete a payment", async () => {
    const invoiceId = await seedInvoice({ status: INVOICE_STATUS.SENT });
    await record(invoiceId, { amount: 1000 });
    const owner = createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
    const removed = await owner(
      async (tx) =>
        await tx
          .delete(invoicePayments)
          .where(eq(invoicePayments.invoiceId, invoiceId))
          .returning({ id: invoicePayments.id }),
    );
    expect(removed.unwrap()).toEqual([]);
    expect(await storedPayments(invoiceId)).toHaveLength(1);
  });
});
