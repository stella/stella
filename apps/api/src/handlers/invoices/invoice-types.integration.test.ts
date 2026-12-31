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

import { user as authUser } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  expenses,
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceLines,
  invoicePayments,
  invoices,
  timeEntries,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createInvoice from "@/api/handlers/invoices/create";
import deleteInvoice from "@/api/handlers/invoices/delete";
import addEntries from "@/api/handlers/invoices/entries/add";
import getInvoice from "@/api/handlers/invoices/get";
import createLine from "@/api/handlers/invoices/lines/create";
import updateLine from "@/api/handlers/invoices/lines/update";
import listInvoices from "@/api/handlers/invoices/list";
import transitionInvoice from "@/api/handlers/invoices/transition";
import updateInvoice from "@/api/handlers/invoices/update";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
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

setDefaultTimeout(120_000);
let testDb: TestDatabase;
let ids: TestIds;
const seededEntries: SafeId<"timeEntry">[] = [];
const seededExpenses: SafeId<"expense">[] = [];
const seededIds: SafeId<"invoice">[] = [];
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
  if (seededIds.length > 0) {
    await testDb
      .delete(invoiceLines)
      .where(inArray(invoiceLines.invoiceId, seededIds));
    await testDb.delete(invoices).where(inArray(invoices.id, seededIds));
  }
  if (seededEntries.length > 0) {
    await testDb
      .delete(timeEntries)
      .where(inArray(timeEntries.id, seededEntries));
  }
  if (seededExpenses.length > 0) {
    await testDb.delete(expenses).where(inArray(expenses.id, seededExpenses));
  }
  await removeIssuingSeller(testDb, issuingSellerId);
  await releaseRlsFixture();
});

const invoiceRouteForHandler = (handler: unknown): ApiRoutePath => {
  if (handler === createInvoice.handler) {
    return "/v1/invoices/:workspaceId";
  }
  if (handler === deleteInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId";
  }
  if (handler === addEntries.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/entries";
  }
  if (handler === createLine.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/lines";
  }
  if (handler === getInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId";
  }
  if (handler === listInvoices.handler) {
    return "/v1/invoices/:workspaceId";
  }
  if (handler === transitionInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/transition";
  }
  if (handler === updateInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId";
  }
  if (handler === updateLine.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/lines/:lineId";
  }
  return panic("Invoice test context received an unregistered handler");
};

const contextFor = <TContext extends SafeHandlerLogContext>(
  _handler: (context: TContext) => unknown,
  options: {
    body: unknown;
    params: Record<string, unknown>;
    auditEvents?: AuditEvent[];
    query?: Record<string, unknown>;
  },
): TContext => {
  const recordAuditEvent = async (
    _tx: unknown,
    events: AuditEvent | AuditEvent[],
  ) => {
    options.auditEvents?.push(...(Array.isArray(events) ? events : [events]));
  };
  return asTestRaw<TContext>({
    getActiveWorkspaceIds: async () => [ids.wsA1],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA1, status: "active" }],
    getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
    body: options.body,
    query: options.query ?? {},
    params: options.params,
    createAuditRecorder: () => recordAuditEvent,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    recordAuditEvent,
    request: new Request(`https://example.test/workspaces/${ids.wsA1}`),
    route: invoiceRouteForHandler(_handler),
    safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    workspaceId: ids.wsA1,
  });
};

const seedOriginal = async (
  options: Partial<typeof invoices.$inferInsert> = {},
) => {
  const id = createSafeId<"invoice">();
  seededIds.push(id);
  await testDb.insert(invoices).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    invoiceNumber: `ORIGINAL-${id}`,
    invoiceDate: "2026-09-29",
    currency: "USD",
    status: INVOICE_STATUS.FINALIZED,
    totalAmount: cents(1210),
    sellerProfileId: issuingSellerId,
    ...options,
  });
  return id;
};
const createCredit = async (
  originalInvoiceId: SafeId<"invoice">,
  auditEvents: AuditEvent[] = [],
) =>
  await createInvoice.handler(
    contextFor(createInvoice.handler, {
      params: { workspaceId: ids.wsA1 },
      body: {
        documentType: "credit_note",
        originalInvoiceId,
        invoiceNumber: `CREDIT-${createSafeId<"invoice">()}`,
        invoiceDate: "2026-09-29",
        currency: "USD",
        timeEntryIds: [],
      },
      auditEvents,
    }),
  );
const createdId = (result: unknown) => {
  if (
    typeof result !== "object" ||
    result === null ||
    !("id" in result) ||
    typeof result.id !== "string"
  ) {
    panic(`Expected created invoice, got ${JSON.stringify(result)}`);
  }
  const id = asTestRaw<SafeId<"invoice">>(result.id);
  if (!seededIds.includes(id)) {
    seededIds.push(id);
  }
  return id;
};
const lineBody = (unitPriceMinor: number) =>
  ({
    source: {
      type: "manual",
      description: "Credit advice",
      quantity: "1",
      unitPriceMinor,
    },
    vatRateBps: 2100,
    vatTreatment: "domestic_vat",
  }) as const;
const addLine = async (invoiceId: SafeId<"invoice">, amount: number) =>
  await createLine.handler(
    contextFor(createLine.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: lineBody(amount),
    }),
  );

const changeStatus = async (
  invoiceId: SafeId<"invoice">,
  action: "finalize" | "void" | "revert_to_draft",
) =>
  await transitionInvoice.handler(
    contextFor(transitionInvoice.handler, {
      params: { workspaceId: ids.wsA1, invoiceId },
      body: { action },
    }),
  );
const seedEntry = async () => {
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
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(100),
    currency: "USD",
    narrative: "Work",
    status: BILLING_STATUS.APPROVED,
  });
  return id;
};

describe("invoice document types", () => {
  test("unnumbered drafts keep null through detail, list, and metadata edits", async () => {
    const invoiceId = createdId(
      await createInvoice.handler(
        contextFor(createInvoice.handler, {
          params: { workspaceId: ids.wsA1 },
          body: {
            invoiceDate: "2026-09-29",
            currency: "USD",
            timeEntryIds: [],
          },
        }),
      ),
    );
    const params = { workspaceId: ids.wsA1, invoiceId };
    expect(
      await getInvoice.handler(
        contextFor(getInvoice.handler, { params, body: {} }),
      ),
    ).toMatchObject({ id: invoiceId, invoiceNumber: null });
    const listed = await listInvoices.handler(
      contextFor(listInvoices.handler, {
        params: { workspaceId: ids.wsA1 },
        body: {},
        query: { limit: 100 },
      }),
    );
    if (!("items" in listed)) {
      panic("Expected invoice list");
    }
    expect(listed.items).toContainEqual(
      expect.objectContaining({ id: invoiceId, invoiceNumber: null }),
    );
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params,
          body: { invoiceNumber: null, notes: "Draft notes" },
        }),
      ),
    ).toEqual({ id: invoiceId });
    expect(
      await getInvoice.handler(
        contextFor(getInvoice.handler, { params, body: {} }),
      ),
    ).toMatchObject({
      id: invoiceId,
      invoiceNumber: null,
      notes: "Draft notes",
    });
  });

  test("credit notes reject wrong-workspace, draft, void and credit-note originals", async () => {
    const valid = await seedOriginal();
    const originals = await Promise.all([
      seedOriginal({ workspaceId: ids.wsA2 }),
      seedOriginal({ status: INVOICE_STATUS.DRAFT }),
      seedOriginal({ status: INVOICE_STATUS.VOID }),
      seedOriginal({
        documentType: "credit_note",
        originalInvoiceId: valid,
        totalAmount: cents(-1210),
      }),
    ]);
    const results = await Promise.all(
      originals.map(async (original) => await createCredit(original)),
    );
    expect(
      results.map((result) => ("code" in result ? result.code : null)),
    ).toEqual([422, 409, 409, 422]);
  });

  test("credit creation records the original and stores negative line amounts and totals", async () => {
    const originalInvoiceId = await seedOriginal();
    const auditEvents: AuditEvent[] = [];
    const invoiceId = createdId(
      await createCredit(originalInvoiceId, auditEvents),
    );
    expect(auditEvents).toContainEqual(
      expect.objectContaining({
        resourceId: invoiceId,
        metadata: expect.objectContaining({ originalInvoiceId }),
      }),
    );
    expect(await addLine(invoiceId, 1000)).toMatchObject({
      totals: {
        netAmountMinor: -1000,
        vatAmountMinor: -210,
        grossAmountMinor: -1210,
      },
    });
    const rows = await testDb
      .select({
        netAmount: invoiceLines.netAmount,
        vatAmount: invoiceLines.vatAmount,
        grossAmount: invoiceLines.grossAmount,
      })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId));
    expect(rows).toEqual([
      {
        netAmount: cents(-1000),
        vatAmount: cents(-210),
        grossAmount: cents(-1210),
      },
    ]);
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: {
          documentType: true,
          originalInvoiceId: true,
          totalAmount: true,
        },
      }),
    ).toEqual({
      documentType: "credit_note",
      originalInvoiceId,
      totalAmount: cents(-1210),
    });
  });

  test("line creation and update cannot credit more than the original and roll back amounts", async () => {
    const invoiceId = createdId(await createCredit(await seedOriginal()));
    expect(await addLine(invoiceId, 1001)).toMatchObject({ code: 422 });
    expect(
      await testDb.$count(invoiceLines, eq(invoiceLines.invoiceId, invoiceId)),
    ).toBe(0);
    const created = await addLine(invoiceId, 1000);
    if (!("id" in created)) {
      panic("Expected created credit line");
    }
    expect(
      await updateLine.handler(
        contextFor(updateLine.handler, {
          params: { workspaceId: ids.wsA1, invoiceId, lineId: created.id },
          body: { unitPriceMinor: 1001 },
        }),
      ),
    ).toMatchObject({ code: 422 });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: invoiceId } },
        columns: { totalAmount: true },
      }),
    ).toEqual({ totalAmount: cents(-1210) });
  });

  test("changing a draft between invoice types preserves magnitudes and derives credit signs", async () => {
    const originalInvoiceId = await seedOriginal();
    const invoiceId = createdId(await createCredit(originalInvoiceId));
    const added = await addLine(invoiceId, 1000);
    expect(added).toMatchObject({ totals: { grossAmountMinor: -1210 } });
    for (const documentType of ["invoice", "advance", "credit_note"] as const) {
      const updated = await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: {
            documentType,
            originalInvoiceId:
              documentType === "credit_note" ? originalInvoiceId : null,
          },
        }),
      );
      expect(updated).toEqual({ id: invoiceId });
      expect(
        await testDb.query.invoices.findFirst({
          where: { id: { eq: invoiceId } },
          columns: { totalAmount: true },
        }),
      ).toEqual({
        totalAmount: cents(documentType === "credit_note" ? -1210 : 1210),
      });
    }
  });

  test("document type and original remain immutable after a finalize and revert", async () => {
    const originalInvoiceId = await seedOriginal();
    const invoiceId = createdId(await createCredit(originalInvoiceId));
    const transition = async (action: "finalize" | "revert_to_draft") =>
      await transitionInvoice.handler(
        contextFor(transitionInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { action },
        }),
      );
    expect(await transition("finalize")).toEqual({ id: invoiceId });
    expect(await transition("revert_to_draft")).toEqual({ id: invoiceId });
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { documentType: "invoice", originalInvoiceId: null },
        }),
      ),
    ).toMatchObject({ code: 409 });
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { originalInvoiceId: await seedOriginal() },
        }),
      ),
    ).toMatchObject({ code: 409 });
  });
  test("credit notes refuse entry attachments and type conversion without consuming unbilled work", async () => {
    const originalInvoiceId = await seedOriginal();
    const timeEntryId = await seedEntry();
    expect(
      await createInvoice.handler(
        contextFor(createInvoice.handler, {
          params: { workspaceId: ids.wsA1 },
          body: {
            documentType: "credit_note",
            originalInvoiceId,
            invoiceDate: "2026-09-29",
            currency: "USD",
            timeEntryIds: [timeEntryId],
          },
        }),
      ),
    ).toMatchObject({ code: 422 });
    const invoiceId = createdId(await createCredit(originalInvoiceId));
    expect(
      await addEntries.handler(
        contextFor(addEntries.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: { timeEntryIds: [timeEntryId] },
        }),
      ),
    ).toMatchObject({ code: 422 });
    for (const source of [
      { type: "time_entry", timeEntryId },
      { type: "expense", expenseId: createSafeId<"expense">() },
    ] as const) {
      expect(
        await createLine.handler(
          contextFor(createLine.handler, {
            params: { workspaceId: ids.wsA1, invoiceId },
            body: { source, vatRateBps: 0, vatTreatment: "domestic_vat" },
          }),
        ),
      ).toMatchObject({ code: 422 });
    }
    expect(
      await testDb.query.timeEntries.findFirst({
        where: { id: { eq: timeEntryId } },
        columns: { status: true, invoiceId: true },
      }),
    ).toEqual({ status: BILLING_STATUS.APPROVED, invoiceId: null });
    const draftId = createdId(
      await createInvoice.handler(
        contextFor(createInvoice.handler, {
          params: { workspaceId: ids.wsA1 },
          body: {
            invoiceDate: "2026-09-29",
            currency: "USD",
            timeEntryIds: [timeEntryId],
          },
        }),
      ),
    );
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId: draftId },
          body: { documentType: "credit_note", originalInvoiceId },
        }),
      ),
    ).toMatchObject({ code: 422 });
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: draftId } },
        columns: { documentType: true, totalAmount: true },
      }),
    ).toEqual({ documentType: "invoice", totalAmount: cents(100) });
  });

  test("cumulative credits serialize concurrent reservations and release capacity on void", async () => {
    const originalInvoiceId = await seedOriginal();
    const first = createdId(await createCredit(originalInvoiceId));
    const second = createdId(await createCredit(originalInvoiceId));
    const results = await Promise.all([
      addLine(first, 600),
      addLine(second, 600),
    ]);
    expect(
      results.filter((result) => "code" in result && result.code === 422),
    ).toHaveLength(1);
    const credited = await testDb.query.invoices.findMany({
      where: { id: { in: [first, second] } },
      columns: { id: true, totalAmount: true },
    });
    expect(
      credited.reduce((sum, row) => sum + Math.abs(row.totalAmount), 0),
    ).toBe(726);
    const winner = credited.find((row) => row.totalAmount < 0);
    const loser = credited.find((row) => row.totalAmount === 0);
    if (!winner || !loser) {
      panic("Expected one credit reservation");
    }
    expect(await changeStatus(winner.id, "finalize")).toEqual({
      id: winner.id,
    });
    expect(await changeStatus(winner.id, "void")).toEqual({ id: winner.id });
    expect(await addLine(loser.id, 1000)).toMatchObject({
      totals: { grossAmountMinor: -1210 },
    });
  });

  test("issuing and voiding credit notes settles and reopens their original", async () => {
    const statusOf = async (invoiceId: SafeId<"invoice">) => {
      const [row] = await testDb
        .select({ status: invoices.status, paidAt: invoices.paidAt })
        .from(invoices)
        .where(eq(invoices.id, invoiceId));
      return row ?? panic("Expected the original invoice");
    };
    const issuedCredit = async (
      originalInvoiceId: SafeId<"invoice">,
      netAmount: number,
    ) => {
      const creditId = createdId(await createCredit(originalInvoiceId));
      expect(await addLine(creditId, netAmount)).toMatchObject({
        totals: { netAmountMinor: -netAmount },
      });
      expect(await changeStatus(creditId, "finalize")).toEqual({
        id: creditId,
      });
      return creditId;
    };

    const settlementOf = async (invoiceId: SafeId<"invoice">) =>
      await getInvoice.handler(
        contextFor(getInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId },
          body: {},
        }),
      );

    // Credited in full: nothing is due, but no money was received, so the
    // original keeps its issued status and gets no payment time.
    const credited = await seedOriginal();
    const fullCredit = await issuedCredit(credited, 1000);
    expect(await statusOf(credited)).toEqual({
      status: INVOICE_STATUS.FINALIZED,
      paidAt: null,
    });
    expect(await settlementOf(credited)).toMatchObject({
      outstandingAmount: 0,
      settlement: { kind: "credited" },
    });
    // Taking the credit back reopens it.
    expect(await changeStatus(fullCredit, "void")).toEqual({ id: fullCredit });
    expect(await settlementOf(credited)).toMatchObject({
      outstandingAmount: 1210,
      settlement: { kind: "open" },
    });

    // A partial credit leaves the original open until a payment covers the rest.
    const partlyPaid = await seedOriginal();
    await testDb.insert(invoicePayments).values({
      id: createSafeId<"invoicePayment">(),
      organizationId: ids.orgA,
      invoiceId: partlyPaid,
      amount: cents(605),
      paidOn: "2026-09-30",
      method: "bank_transfer",
      origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
      recordedBy: ids.userA1,
    });
    expect((await statusOf(partlyPaid)).status).toBe(INVOICE_STATUS.FINALIZED);
    const partCredit = await issuedCredit(partlyPaid, 500);
    // The payment and the credit note together cover 1210: paid by payment.
    expect((await statusOf(partlyPaid)).status).toBe(INVOICE_STATUS.PAID);
    expect(await settlementOf(partlyPaid)).toMatchObject({
      settlement: { kind: "paid" },
    });
    expect(await changeStatus(partCredit, "revert_to_draft")).toEqual({
      id: partCredit,
    });
    expect((await statusOf(partlyPaid)).status).toBe(INVOICE_STATUS.FINALIZED);
  });

  test("linked credit notes protect original transitions and deletion", async () => {
    const originalInvoiceId = await seedOriginal();
    const creditId = createdId(await createCredit(originalInvoiceId));
    // Issued by the original's seller, which finalizing requires.
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: creditId } },
        columns: { sellerProfileId: true },
      }),
    ).toEqual({ sellerProfileId: issuingSellerId });
    for (const action of ["void", "revert_to_draft"] as const) {
      expect(await changeStatus(originalInvoiceId, action)).toMatchObject({
        code: 409,
      });
    }
    expect(await changeStatus(creditId, "finalize")).toEqual({ id: creditId });
    expect(await changeStatus(creditId, "void")).toEqual({ id: creditId });
    expect(await changeStatus(originalInvoiceId, "revert_to_draft")).toEqual({
      id: originalInvoiceId,
    });
    expect(
      await deleteInvoice.handler(
        contextFor(deleteInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId: originalInvoiceId },
          body: {},
        }),
      ),
    ).toMatchObject({ code: 409 });
  });
});

test("a draft named by a credit note the person cannot open is not deleted, and nothing is audited", async () => {
  const matter = await testDb.query.workspaces.findFirst({
    where: { id: { eq: ids.wsA1 } },
    columns: { clientId: true },
  });
  const clientId = matter?.clientId ?? panic("The matter has no client");
  const closedMatterId = createSafeId<"workspace">();
  await testDb.insert(workspaces).values({
    id: closedMatterId,
    organizationId: ids.orgA,
    clientId,
    name: "Second matter of the client",
    reference: closedMatterId,
  });
  // Both bill the client across its matters. One line of a matter the person
  // cannot open hides the whole credit note, so only its key is left to refuse.
  const billing = async (
    invoiceId: SafeId<"invoice">,
    workspaceId: SafeId<"workspace">,
  ) =>
    await testDb.insert(invoiceLines).values({
      organizationId: ids.orgA,
      workspaceId,
      invoiceId,
      position: 1,
      description: "Share purchase review",
      quantity: "1",
      unitPrice: cents(1000),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(1000),
      vatAmount: cents(210),
      grossAmount: cents(1210),
      source: "manual",
    });
  const across = {
    workspaceId: null,
    clientId,
    status: INVOICE_STATUS.DRAFT,
  };
  const draftId = await seedOriginal(across);
  await billing(draftId, ids.wsA1);
  const creditId = await seedOriginal({
    ...across,
    documentType: "credit_note",
    originalInvoiceId: draftId,
  });
  await billing(creditId, closedMatterId);
  try {
    const read = async () =>
      await testDb
        .select()
        .from(invoices)
        .where(inArray(invoices.id, [draftId, creditId]))
        .orderBy(invoices.id);
    const before = await read();
    expect(before).toHaveLength(2);

    const auditEvents: AuditEvent[] = [];
    expect(
      await deleteInvoice.handler(
        contextFor(deleteInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId: draftId },
          body: {},
          auditEvents,
        }),
      ),
    ).toEqual({
      code: 409,
      response: {
        code: "invoice_removal_blocked",
        message: "Another record still references this invoice",
        hint: "A credit note or a final invoice in a matter you cannot open refers to it; ask someone with access to that matter to remove the reference first.",
      },
    });
    expect(auditEvents).toEqual([]);
    expect(await read()).toEqual(before);
  } finally {
    await testDb.delete(invoices).where(eq(invoices.id, creditId));
    await testDb.delete(invoices).where(eq(invoices.id, draftId));
    await testDb.delete(workspaces).where(eq(workspaces.id, closedMatterId));
  }
});

describe("credit notes that credit original lines", () => {
  const seedExpense = async () => {
    const id = createSafeId<"expense">();
    seededExpenses.push(id);
    await testDb.insert(expenses).values({
      id,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      matterId: ids.entityA1,
      dateIncurred: "2026-09-29",
      amount: cents(5000),
      currency: "USD",
      category: "filing_fee",
      description: "Court filing fee",
      status: BILLING_STATUS.APPROVED,
    });
    return id;
  };
  /** An issued invoice billing two time entries and one expense. */
  const issueOriginal = async () => {
    const timeEntryIds = [await seedEntry(), await seedEntry()];
    const expenseId = await seedExpense();
    const invoiceId = createdId(
      await createInvoice.handler(
        contextFor(createInvoice.handler, {
          params: { workspaceId: ids.wsA1 },
          body: {
            invoiceNumber: `ORIGINAL-${createSafeId<"invoice">()}`,
            invoiceDate: "2026-09-29",
            currency: "USD",
            timeEntryIds,
            expenseIds: [expenseId],
          },
        }),
      ),
    );
    expect(await changeStatus(invoiceId, "finalize")).toEqual({
      id: invoiceId,
    });
    const lines = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { eq: invoiceId } },
      columns: {
        id: true,
        timeEntryId: true,
        expenseId: true,
        description: true,
        netAmount: true,
      },
    });
    return { invoiceId, timeEntryIds, expenseId, lines };
  };
  type OriginalLine = {
    id: SafeId<"invoiceLine">;
    timeEntryId: SafeId<"timeEntry"> | null;
    expenseId: SafeId<"expense"> | null;
  };
  const lineOf = (
    lines: readonly OriginalLine[],
    bills: (line: OriginalLine) => boolean,
  ) =>
    lines.find(bills) ?? panic("Expected the original to bill the seeded work");
  const creditLines = async (
    originalInvoiceId: SafeId<"invoice">,
    lines: readonly (
      | { type: "full"; lineId: SafeId<"invoiceLine"> }
      | {
          type: "amount";
          lineId: SafeId<"invoiceLine">;
          netAmountMinor: number;
        }
    )[],
  ) => {
    const result = await createInvoice.handler(
      contextFor(createInvoice.handler, {
        params: { workspaceId: ids.wsA1 },
        body: {
          documentType: "credit_note",
          originalInvoiceId,
          invoiceNumber: `CREDIT-${createSafeId<"invoice">()}`,
          invoiceDate: "2026-09-30",
          currency: "USD",
          timeEntryIds: [],
          creditLines: lines,
        },
      }),
    );
    // Also clean up an unexpectedly successful write when a refusal assertion fails.
    if ("id" in result) {
      createdId(result);
    }
    return result;
  };
  const workState = async (
    timeEntryIds: readonly SafeId<"timeEntry">[],
    expenseId: SafeId<"expense">,
  ) => ({
    entries: await testDb.query.timeEntries.findMany({
      where: { id: { in: [...timeEntryIds] } },
      columns: { id: true, status: true, invoiceId: true },
      orderBy: { id: "asc" },
    }),
    expense: await testDb.query.expenses.findFirst({
      where: { id: { eq: expenseId } },
      columns: { status: true, invoiceId: true },
    }),
  });

  test("a full credit releases every billed entry and expense once, on issue", async () => {
    const original = await issueOriginal();
    const creditId = createdId(
      await creditLines(
        original.invoiceId,
        original.lines.map((line) => ({ type: "full", lineId: line.id })),
      ),
    );
    // A draft credit note has not taken anything back yet.
    const drafted = await workState(original.timeEntryIds, original.expenseId);
    expect(
      drafted.entries.every(
        (entry) =>
          entry.status === BILLING_STATUS.BILLED &&
          entry.invoiceId === original.invoiceId,
      ),
    ).toBe(true);
    expect(
      await testDb.query.invoices.findFirst({
        where: { id: { eq: creditId } },
        columns: { totalAmount: true },
      }),
    ).toEqual({ totalAmount: cents(-5200) });

    expect(await changeStatus(creditId, "finalize")).toEqual({ id: creditId });
    const issued = await workState(original.timeEntryIds, original.expenseId);
    expect(
      issued.entries.map(({ status, invoiceId }) => ({ status, invoiceId })),
    ).toEqual([
      { status: BILLING_STATUS.APPROVED, invoiceId: null },
      { status: BILLING_STATUS.APPROVED, invoiceId: null },
    ]);
    expect(issued.expense).toEqual({
      status: BILLING_STATUS.APPROVED,
      invoiceId: null,
    });
    const originalLines = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { eq: original.invoiceId } },
      columns: { releasedAt: true },
    });
    expect(originalLines.every((line) => line.releasedAt !== null)).toBe(true);

    // Released work goes on a new invoice; the same lines cannot be credited again.
    const rebilled = createdId(
      await createInvoice.handler(
        contextFor(createInvoice.handler, {
          params: { workspaceId: ids.wsA1 },
          body: {
            invoiceDate: "2026-10-01",
            currency: "USD",
            timeEntryIds: original.timeEntryIds,
            expenseIds: [original.expenseId],
          },
        }),
      ),
    );
    expect(
      (await workState(original.timeEntryIds, original.expenseId)).expense,
    ).toEqual({ status: BILLING_STATUS.BILLED, invoiceId: rebilled });
    const firstLine =
      original.lines.at(0) ?? panic("Expected an original line");
    expect(
      await creditLines(original.invoiceId, [
        { type: "full", lineId: firstLine.id },
      ]),
    ).toMatchObject({ code: 409 });
  });

  test("a partial credit releases only the credited lines' work; an amount releases nothing", async () => {
    const original = await issueOriginal();
    const creditedEntry =
      original.timeEntryIds.at(0) ?? panic("Expected two seeded entries");
    const keptEntry =
      original.timeEntryIds.at(1) ?? panic("Expected two seeded entries");
    const creditId = createdId(
      await creditLines(original.invoiceId, [
        {
          type: "full",
          lineId: lineOf(
            original.lines,
            (line) => line.timeEntryId === creditedEntry,
          ).id,
        },
        {
          type: "amount",
          lineId: lineOf(
            original.lines,
            (line) => line.expenseId === original.expenseId,
          ).id,
          netAmountMinor: 1000,
        },
      ]),
    );
    expect(await changeStatus(creditId, "finalize")).toEqual({ id: creditId });
    const issued = await workState(original.timeEntryIds, original.expenseId);
    expect(
      issued.entries.find((entry) => entry.id === creditedEntry),
    ).toMatchObject({ status: BILLING_STATUS.APPROVED, invoiceId: null });
    expect(
      issued.entries.find((entry) => entry.id === keptEntry),
    ).toMatchObject({
      status: BILLING_STATUS.BILLED,
      invoiceId: original.invoiceId,
    });
    expect(issued.expense).toEqual({
      status: BILLING_STATUS.BILLED,
      invoiceId: original.invoiceId,
    });
  });

  test("an amount credit beyond its line, or one on another invoice's line, is refused", async () => {
    const original = await issueOriginal();
    const other = await issueOriginal();
    const line = original.lines.at(0) ?? panic("Expected an original line");
    expect(
      await creditLines(original.invoiceId, [
        { type: "amount", lineId: line.id, netAmountMinor: 1_000_000 },
      ]),
    ).toMatchObject({ code: 409 });
    const otherLine = other.lines.at(0) ?? panic("Expected an original line");
    expect(
      await creditLines(original.invoiceId, [
        { type: "full", lineId: otherLine.id },
      ]),
    ).toMatchObject({ code: 409 });
  });

  const lineConflict = {
    code: 409,
    response: { code: "invoice_line_not_creditable" },
  };
  const amountCredit = (
    lineId: SafeId<"invoiceLine">,
    netAmountMinor: number,
  ) => ({ type: "amount", lineId, netAmountMinor }) as const;

  const expectLineBalance = async (
    invoiceId: SafeId<"invoice">,
    line: { id: SafeId<"invoiceLine">; unreservedLineNet: number | null },
  ) => {
    const detail = await getInvoice.handler(
      contextFor(getInvoice.handler, {
        params: { workspaceId: ids.wsA1, invoiceId },
        body: {},
      }),
    );
    expect(detail).toMatchObject({
      lines: expect.arrayContaining([
        expect.objectContaining({ ...line, creditedById: null }),
      ]),
    });
  };

  test.each([INVOICE_STATUS.DRAFT, INVOICE_STATUS.FINALIZED])(
    "a %s amount credit reserves only its original line across new requests",
    async (status) => {
      const { invoiceId, lines } = await issueOriginal();
      const [first, second] = lines.filter((line) => line.timeEntryId !== null);
      if (!first || !second) {
        panic("Expected both billed entries");
      }
      // Identical lines must have independent balances. The separate expense
      // keeps every request below the invoice-wide limit, even on overrun.
      expect(first.netAmount).toBe(cents(100));
      expect(second).toMatchObject({
        description: first.description,
        netAmount: first.netAmount,
      });
      const committed = createdId(
        await creditLines(invoiceId, [amountCredit(first.id, 60)]),
      );
      if (status === INVOICE_STATUS.FINALIZED) {
        expect(await changeStatus(committed, "finalize")).toEqual({
          id: committed,
        });
      }

      await expectLineBalance(invoiceId, {
        id: first.id,
        unreservedLineNet: 40,
      });
      await expectLineBalance(invoiceId, {
        id: second.id,
        unreservedLineNet: null,
      });

      // Each retry uses a fresh credit note number.
      expect(
        await creditLines(invoiceId, [amountCredit(first.id, 41)]),
      ).toMatchObject(lineConflict);
      expect(
        await creditLines(invoiceId, [{ type: "full", lineId: first.id }]),
      ).toMatchObject(lineConflict);
      expect(
        await creditLines(invoiceId, [
          amountCredit(second.id, 100),
          amountCredit(first.id, 41),
        ]),
      ).toMatchObject(lineConflict);
      expect(
        await testDb.query.invoices.findMany({
          where: { originalInvoiceId: { eq: invoiceId } },
          columns: { id: true, status: true, totalAmount: true },
        }),
      ).toEqual([{ id: committed, status, totalAmount: cents(-60) }]);

      const remainder = createdId(
        await creditLines(invoiceId, [
          amountCredit(second.id, 100),
          amountCredit(first.id, 40),
        ]),
      );
      expect(
        await testDb.query.invoiceLines.findMany({
          where: { invoiceId: { eq: remainder } },
          columns: { netAmount: true, amountCreditedLineId: true },
          orderBy: { netAmount: "asc" },
        }),
      ).toEqual([
        { netAmount: cents(-100), amountCreditedLineId: second.id },
        { netAmount: cents(-40), amountCreditedLineId: first.id },
      ]);
      await expectLineBalance(invoiceId, {
        id: first.id,
        unreservedLineNet: 0,
      });
      for (const line of [first, second]) {
        expect(
          await creditLines(invoiceId, [amountCredit(line.id, 1)]),
        ).toMatchObject(lineConflict);
      }
    },
  );

  test("resizing an amount credit excludes its own share and voiding frees only the voided share", async () => {
    const original = await issueOriginal();
    const line = lineOf(
      original.lines,
      (item) => item.expenseId === original.expenseId,
    );
    const reserve = async (amount: number) =>
      await creditLines(original.invoiceId, [amountCredit(line.id, amount)]);
    const issued = createdId(await reserve(3000));
    expect(await changeStatus(issued, "finalize")).toEqual({ id: issued });
    const draft = createdId(await reserve(1500));
    const expectRemaining = async (unreservedLineNet: number) =>
      await expectLineBalance(original.invoiceId, {
        id: line.id,
        unreservedLineNet,
      });
    await expectRemaining(500);
    const params = { workspaceId: ids.wsA1, invoiceId: draft };
    for (const body of [
      { documentType: "invoice", originalInvoiceId: null },
      { originalInvoiceId: await seedOriginal() },
    ]) {
      expect(
        await updateInvoice.handler(
          contextFor(updateInvoice.handler, { params, body }),
        ),
      ).toMatchObject(lineConflict);
    }

    const readLine = async () =>
      await testDb.query.invoiceLines.findFirst({
        where: { invoiceId: { eq: draft } },
        columns: { id: true, netAmount: true },
      });
    const before = (await readLine()) ?? panic("Missing amount credit");
    const resize = async (unitPriceMinor: number) =>
      await updateLine.handler(
        contextFor(updateLine.handler, {
          params: { ...params, lineId: before.id },
          body: { unitPriceMinor },
        }),
      );
    expect(await resize(2001)).toMatchObject(lineConflict);
    expect(await readLine()).toEqual(before);
    expect(await resize(2000)).toMatchObject({
      totals: { netAmountMinor: -2000 },
    });
    expect(await reserve(1)).toMatchObject(lineConflict);
    await expectRemaining(0);
    expect(await changeStatus(issued, "void")).toEqual({ id: issued });
    await expectRemaining(3000);
    expect(await reserve(3001)).toMatchObject(lineConflict);
    createdId(await reserve(3000));
    expect(
      (await workState(original.timeEntryIds, original.expenseId)).expense,
    ).toEqual({ status: BILLING_STATUS.BILLED, invoiceId: original.invoiceId });
  });

  test("two drafts cannot both resize into the same balance and deleting one frees its share", async () => {
    const { invoiceId, lines } = await issueOriginal();
    const line = lineOf(lines, (item) => item.timeEntryId !== null);
    const reserve = async (value: number) =>
      await creditLines(invoiceId, [amountCredit(line.id, value)]);
    const drafts = [createdId(await reserve(30)), createdId(await reserve(30))];
    const rows = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { in: drafts } },
      columns: { id: true, invoiceId: true },
    });
    expect(rows).toHaveLength(2);
    const results = await Promise.all(
      rows.map(
        async (row) =>
          await updateLine.handler(
            contextFor(updateLine.handler, {
              params: {
                workspaceId: ids.wsA1,
                invoiceId: row.invoiceId,
                lineId: row.id,
              },
              body: { unitPriceMinor: 60 },
            }),
          ),
      ),
    );
    expect(results.filter((result) => "code" in result)).toMatchObject([
      lineConflict,
    ]);
    const balances = await testDb.query.invoiceLines.findMany({
      where: { invoiceId: { in: drafts } },
      columns: { invoiceId: true, netAmount: true },
      orderBy: { netAmount: "asc" },
    });
    expect(balances.map((row) => row.netAmount)).toEqual([
      cents(-60),
      cents(-30),
    ]);
    const smaller = balances.at(1) ?? panic("Missing unchanged credit");
    await deleteInvoice.handler(
      contextFor(deleteInvoice.handler, {
        params: { workspaceId: ids.wsA1, invoiceId: smaller.invoiceId },
        body: {},
      }),
    );
    expect(await reserve(41)).toMatchObject(lineConflict);
    createdId(await reserve(40));
  });

  test("concurrent amount credits cannot take the same remaining balance", async () => {
    const { invoiceId, lines } = await issueOriginal();
    const line = lineOf(lines, (item) => item.timeEntryId !== null);
    const results = await Promise.all([
      creditLines(invoiceId, [amountCredit(line.id, 60)]),
      creditLines(invoiceId, [amountCredit(line.id, 61)]),
    ]);
    const winners = results.filter((result) => "id" in result).map(createdId);
    expect(winners).toHaveLength(1);
    expect(results.find((result) => "code" in result)).toMatchObject(
      lineConflict,
    );
    expect(
      await testDb.query.invoices.findMany({
        where: { originalInvoiceId: { eq: invoiceId } },
        columns: { id: true },
      }),
    ).toEqual(winners.map((id) => ({ id })));
  });

  test("a line a draft credits in full takes no further amount credit", async () => {
    const original = await issueOriginal();
    const expenseLine = lineOf(
      original.lines,
      (line) => line.expenseId === original.expenseId,
    );
    createdId(
      await creditLines(original.invoiceId, [
        { type: "full", lineId: expenseLine.id },
      ]),
    );
    // Within the original's total, so only the line reservation refuses it.
    expect(
      await creditLines(original.invoiceId, [
        { type: "amount", lineId: expenseLine.id, netAmountMinor: 100 },
      ]),
    ).toMatchObject({ code: 409 });
  });

  test("a credit note that released work stays issued; its credited lines keep their amounts", async () => {
    const original = await issueOriginal();
    const line = lineOf(
      original.lines,
      (candidate) => candidate.timeEntryId === original.timeEntryIds.at(0),
    );
    const creditId = createdId(
      await creditLines(original.invoiceId, [
        { type: "full", lineId: line.id },
      ]),
    );
    const creditLine =
      (
        await testDb.query.invoiceLines.findMany({
          where: { invoiceId: { eq: creditId } },
          columns: { id: true },
        })
      ).at(0) ?? panic("Expected a credited line");
    expect(
      await updateLine.handler(
        contextFor(updateLine.handler, {
          params: {
            workspaceId: ids.wsA1,
            invoiceId: creditId,
            lineId: creditLine.id,
          },
          body: { unitPriceMinor: 1 },
        }),
      ),
    ).toMatchObject({ code: 409 });
    expect(
      await updateInvoice.handler(
        contextFor(updateInvoice.handler, {
          params: { workspaceId: ids.wsA1, invoiceId: creditId },
          body: { documentType: "invoice" },
        }),
      ),
    ).toMatchObject({ code: 409 });
    expect(await changeStatus(creditId, "finalize")).toEqual({ id: creditId });
    for (const action of ["void", "revert_to_draft"] as const) {
      expect(await changeStatus(creditId, action)).toMatchObject({
        code: 409,
      });
    }
    const after = await workState(original.timeEntryIds, original.expenseId);
    expect(
      after.entries.filter((entry) => entry.status === BILLING_STATUS.APPROVED),
    ).toHaveLength(1);
  });
});
