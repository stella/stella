import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { user as authUser } from "@/api/db/auth-schema";
import {
  auditLogs,
  BILLING_STATUS,
  billingArrangements,
  entities,
  expenses,
  featureEnrolments,
  INVOICE_ATTACHMENT,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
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

import createInvoice from "./create";
import deleteInvoice from "./delete";
import addEntries from "./entries/add";
import removeEntries from "./entries/remove";
import getInvoice from "./get";
import createLine from "./lines/create";
import deleteLine from "./lines/delete";
import updateLine from "./lines/update";
import transitionInvoice from "./transition";
import updateInvoice from "./update";

setDefaultTimeout(120_000);
let db: TestDatabase;
let ids: TestIds;
const entryIds: SafeId<"timeEntry">[] = [];
const invoiceIds: SafeId<"invoice">[] = [];
const auditEvents: AuditEvent[] = [];
let issuingSellerId: SafeId<"sellerProfile">;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;

  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1]));
  await db
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
  issuingSellerId = await seedIssuingSeller(db, ids.orgA);
});
afterEach(async () => {
  if (invoiceIds.length) {
    await db.delete(invoices).where(inArray(invoices.id, invoiceIds));
  }
  if (entryIds.length) {
    await db.delete(timeEntries).where(inArray(timeEntries.id, entryIds));
  }
  await db
    .delete(billingArrangements)
    .where(eq(billingArrangements.workspaceId, ids.wsA2));
  entryIds.length = 0;
  invoiceIds.length = 0;
  auditEvents.length = 0;
});
afterAll(async () => {
  try {
    await removeIssuingSeller(db, issuingSellerId);
  } finally {
    await releaseRlsFixture();
  }
});

const recordAuditEvent = async (
  _tx: unknown,
  events: AuditEvent | AuditEvent[],
) => {
  auditEvents.push(...(Array.isArray(events) ? events : [events]));
};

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
  if (handler === removeEntries.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/entries";
  }
  if (handler === createLine.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/lines";
  }
  if (handler === deleteLine.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/lines/:lineId";
  }
  if (handler === updateLine.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/lines/:lineId";
  }
  if (handler === getInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId";
  }
  if (handler === transitionInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId/transition";
  }
  if (handler === updateInvoice.handler) {
    return "/v1/invoices/:workspaceId/:invoiceId";
  }
  return panic("Invoice test context received an unregistered handler");
};

const context = <TContext extends SafeHandlerLogContext>(
  _handler: (context: TContext) => unknown,
  body: unknown,
  params: Record<string, unknown> = {},
): TContext =>
  asTestRaw<TContext>({
    body,
    params: { workspaceId: ids.wsA2, ...params },
    query: {},
    workspaceId: ids.wsA2,
    safeDb: createSafeDb(db, [ids.wsA2], ids.orgA, ids.userA1),
    scopedDb: createScopedDb(db, [ids.wsA2], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    request: new Request("https://example.test/invoices", { method: "POST" }),
    route: invoiceRouteForHandler(_handler),
    memberRole: sessionMemberRole("owner"),
    getWorkspaceAccess: async () => ({ id: ids.wsA2, status: "active" }),
    getActiveWorkspaceIds: async () => [ids.wsA2],
    getAccessibleWorkspaces: async () => [{ id: ids.wsA2, status: "active" }],
    recordAuditEvent,
    createAuditRecorder: () => recordAuditEvent,
    getOrgAISettings: createTestOrgAISettingsGetter(),
  });
const seedEntry = async (billable = true) => {
  const id = createSafeId<"timeEntry">();
  entryIds.push(id);
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    dateWorked: "2026-09-30",
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: billable ? 60 : 0,
    rateAtEntry: cents(billable ? 600 : 0),
    currency: billable ? "USD" : UNPRICED_TIME_ENTRY_CURRENCY,
    billable,
    status: "approved",
    narrative: "Covered work retains its snapshot",
  });
  return id;
};
const setArrangement = async (mode: "hourly" | "flat_fee", amount: number) => {
  const row = {
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    mode,
    currency: "USD",
    flatFeeAmount: mode === "flat_fee" ? cents(amount) : null,
    capAmount: mode === "hourly" ? cents(amount) : null,
    alertThresholdBps: mode === "hourly" ? 8000 : null,
  };
  await db
    .insert(billingArrangements)
    .values(row)
    .onConflictDoUpdate({ target: billingArrangements.workspaceId, set: row });
};
const draft = async (timeEntryIds: SafeId<"timeEntry">[]) => {
  const result = await createInvoice.handler(
    context(createInvoice.handler, {
      invoiceNumber: `A10-${createSafeId<"invoice">()}`,
      invoiceDate: "2026-09-30",
      currency: "USD",
      timeEntryIds,
    }),
  );
  if ("id" in result) {
    invoiceIds.push(result.id);
  }
  return result;
};
const invoiceIdFrom = (result: Awaited<ReturnType<typeof draft>>) => {
  if (!("id" in result)) {
    return panic(`Invoice failed: ${JSON.stringify(result)}`);
  }
  return result.id;
};

test("flat fee snapshots one fee and covers both priced and unpriced client entries without double counting", async () => {
  await setArrangement("flat_fee", 1000);
  const priced = await seedEntry();
  const unpriced = await seedEntry(false);
  const invoiceId = invoiceIdFrom(await draft([priced, unpriced]));
  expect(
    await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } }),
  ).toMatchObject({
    billingMode: "flat_fee",
    flatFeeAmount: 1000,
    totalAmount: 1000,
  });
  const lines = await db.query.invoiceLines.findMany({
    where: { invoiceId: { eq: invoiceId } },
  });
  expect(lines).toHaveLength(1);
  expect(lines.at(0)).toMatchObject({
    source: "manual",
    billingPurpose: "flat_fee",
    netAmount: 1000,
  });
  for (const id of [priced, unpriced]) {
    expect(
      await db.query.timeEntries.findFirst({ where: { id: { eq: id } } }),
    ).toMatchObject({
      status: "billed",
      invoiceId,
      invoiceAttachment: INVOICE_ATTACHMENT.COVERED,
    });
  }
  const read = await getInvoice.handler(
    context(getInvoice.handler, {}, { invoiceId }),
  );
  expect(read).toMatchObject({
    netAmount: 1000,
    totals: { grossAmountMinor: 1000 },
  });
  // Editing the current arrangement must not reprice an already-created invoice.
  await setArrangement("flat_fee", 2000);
  expect(
    await updateLine.handler(
      context(
        updateLine.handler,
        { description: "Agreed fee" },
        { invoiceId, lineId: lines.at(0)?.id },
      ),
    ),
  ).toMatchObject({ totals: { grossAmountMinor: 1000 } });
  const detached = await removeEntries.handler(
    context(removeEntries.handler, { timeEntryIds: [priced] }, { invoiceId }),
  );
  expect(detached).toMatchObject({ success: true });
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: priced } } }),
  ).toMatchObject({
    status: "approved",
    invoiceId: null,
    invoiceAttachment: INVOICE_ATTACHMENT.CHARGED,
    rateAtEntry: 600,
    billedMinutes: 60,
  });
  expect(
    await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } }),
  ).toMatchObject({ totalAmount: 1000 });
});

test("covered time never prices an hourly charge even when that charge would overflow", async () => {
  await setArrangement("flat_fee", 1000);
  const entryId = await seedEntry();
  await db
    .update(timeEntries)
    .set({
      durationMinutes: 61,
      billedMinutes: 61,
      rateAtEntry: cents(Number.MAX_SAFE_INTEGER),
    })
    .where(eq(timeEntries.id, entryId));
  const invoiceId = invoiceIdFrom(await draft([entryId]));
  expect(
    await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } }),
  ).toMatchObject({ totalAmount: 1000, flatFeeAmount: 1000 });
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: entryId } } }),
  ).toMatchObject({
    invoiceId,
    invoiceAttachment: INVOICE_ATTACHMENT.COVERED,
    durationMinutes: 61,
    billedMinutes: 61,
    rateAtEntry: Number.MAX_SAFE_INTEGER,
  });
  expect(
    await getInvoice.handler(context(getInvoice.handler, {}, { invoiceId })),
  ).toMatchObject({ totals: { grossAmountMinor: 1000 } });
});

test("a canonical flat fee cannot accept extra lines, attachments, price edits, or deletion", async () => {
  await setArrangement("flat_fee", 1000);
  const invoiceId = invoiceIdFrom(await draft([]));
  const line = await db.query.invoiceLines.findFirst({
    where: { invoiceId: { eq: invoiceId } },
  });
  if (!line) {
    panic("Flat fee line missing");
  }
  expect(line.unit).not.toBe("hours");
  const entry = await seedEntry();
  const attempts = [
    await createLine.handler(
      context(
        createLine.handler,
        {
          source: {
            type: "manual",
            description: "Extra",
            quantity: "1",
            unitPriceMinor: 1,
          },
          vatRateBps: 0,
          vatTreatment: "domestic_vat",
        },
        { invoiceId },
      ),
    ),
    await addEntries.handler(
      context(addEntries.handler, { timeEntryIds: [entry] }, { invoiceId }),
    ),
    await updateLine.handler(
      context(
        updateLine.handler,
        { unitPriceMinor: 999 },
        { invoiceId, lineId: line.id },
      ),
    ),
    await updateLine.handler(
      context(
        updateLine.handler,
        { unit: "hours" },
        { invoiceId, lineId: line.id },
      ),
    ),
    await deleteLine.handler(
      context(deleteLine.handler, {}, { invoiceId, lineId: line.id }),
    ),
  ];
  for (const result of attempts) {
    expect(result).toMatchObject({
      code: 409,
      response: { code: "flat_fee_invoice_locked" },
    });
  }
  expect(
    await db.query.invoiceLines.findMany({
      where: { invoiceId: { eq: invoiceId } },
    }),
  ).toHaveLength(1);
  await deleteInvoice.handler(
    context(deleteInvoice.handler, {}, { invoiceId }),
  );
});

test("hourly draft reservations consume the cap; refused claims roll back and deleting a reservation frees it", async () => {
  await setArrangement("hourly", 1000);
  const first = await seedEntry();
  const second = await seedEntry();
  const invoiceId = invoiceIdFrom(await draft([first]));
  const rejected = await draft([second]);
  expect(rejected).toMatchObject({
    code: 409,
    response: { code: "billing_cap_exceeded" },
  });
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: second } } }),
  ).toMatchObject({
    status: "approved",
    invoiceId: null,
    billedMinutes: 60,
    rateAtEntry: 600,
  });
  expect(
    await db.query.invoices.findMany({
      where: { workspaceId: { eq: ids.wsA2 } },
    }),
  ).toHaveLength(1);
  await deleteInvoice.handler(
    context(deleteInvoice.handler, {}, { invoiceId }),
  );
  expect(await draft([second])).toHaveProperty("id");
});

test("a refused invoice line restores its time claim, line and transactional audit", async () => {
  await setArrangement("hourly", 1000);
  const first = await seedEntry();
  const invoiceId = invoiceIdFrom(await draft([first]));
  const second = await seedEntry();
  const beforeEntry =
    (await db.query.timeEntries.findFirst({
      where: { id: { eq: second } },
    })) ?? panic("The approved invoice entry fixture is missing");
  expect(beforeEntry.status).toBe(BILLING_STATUS.APPROVED);
  expect(beforeEntry.invoiceId).toBeNull();
  const beforeLines = await timeLines(invoiceId);
  expect(beforeLines).toHaveLength(1);
  const beforeInvoice = await invoiceRow(invoiceId);
  const resources = [invoiceId, second];
  const beforeAudits = await db
    .select()
    .from(auditLogs)
    .where(inArray(auditLogs.resourceId, resources));
  const handlerContext = context(
    createLine.handler,
    {
      source: { type: "time_entry", timeEntryId: second },
      vatRateBps: 0,
      vatTreatment: "domestic_vat",
    },
    { invoiceId },
  );
  const recorder = createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    request: handlerContext.request,
    server: null,
  });
  const attemptedAudits: AuditEvent[] = [];
  const result = await createLine.handler({
    ...handlerContext,
    recordAuditEvent: async (tx, events) => {
      attemptedAudits.push(...(Array.isArray(events) ? events : [events]));
      await recorder(tx, events);
    },
  });
  expect(result).toMatchObject({
    code: 409,
    response: { code: "billing_cap_exceeded" },
  });
  expect(attemptedAudits).toEqual([
    expect.objectContaining({
      resourceId: invoiceId,
      changes: {
        linesAdded: {
          old: null,
          new: [expect.objectContaining({ source: "time_entry" })],
        },
      },
    }),
  ]);
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: second } } }),
  ).toEqual(beforeEntry);
  expect(await timeLines(invoiceId)).toEqual(beforeLines);
  expect(await invoiceRow(invoiceId)).toEqual(beforeInvoice);
  expect(
    await db
      .select()
      .from(auditLogs)
      .where(inArray(auditLogs.resourceId, resources)),
  ).toEqual(beforeAudits);
});

test.each([40, 41])(
  "finalizing %i candidate minutes beside 60 reserved minutes enforces a 100-minute cap",
  async (candidateMinutes) => {
    const reserved = await seedEntry();
    invoiceIdFrom(await draft([reserved]));
    const candidate = await seedEntry();
    await db
      .update(timeEntries)
      .set({
        durationMinutes: candidateMinutes,
        billedMinutes: candidateMinutes,
      })
      .where(eq(timeEntries.id, candidate));
    const invoiceId = invoiceIdFrom(await draft([candidate]));
    await db.insert(billingArrangements).values({
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      mode: "hourly",
      currency: "USD",
      capMinutes: 100,
      alertThresholdBps: 8000,
    });

    const result = await transitionInvoice.handler(
      context(transitionInvoice.handler, { action: "finalize" }, { invoiceId }),
    );
    if (candidateMinutes === 40) {
      expect(result).toHaveProperty("id", invoiceId);
    } else {
      expect(result).toMatchObject({
        code: 409,
        response: { code: "billing_cap_exceeded" },
      });
    }
    expect(
      await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } }),
    ).toMatchObject({
      status: candidateMinutes === 40 ? "finalized" : "draft",
    });
  },
);

test("finalize rechecks a lowered cap atomically and void releases covered markers", async () => {
  const entry = await seedEntry();
  const invoiceId = invoiceIdFrom(await draft([entry]));
  await setArrangement("hourly", 500);
  expect(
    await transitionInvoice.handler(
      context(transitionInvoice.handler, { action: "finalize" }, { invoiceId }),
    ),
  ).toMatchObject({ code: 409, response: { code: "billing_cap_exceeded" } });
  expect(
    await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } }),
  ).toMatchObject({ status: "draft", finalizedAt: null });
  await deleteInvoice.handler(
    context(deleteInvoice.handler, {}, { invoiceId }),
  );
  await setArrangement("flat_fee", 1000);
  const flatId = invoiceIdFrom(await draft([entry]));
  expect(
    await transitionInvoice.handler(
      context(
        transitionInvoice.handler,
        { action: "finalize" },
        { invoiceId: flatId },
      ),
    ),
  ).toHaveProperty("id", flatId);
  const beforeVoidAudit = auditEvents.length;
  expect(
    await transitionInvoice.handler(
      context(
        transitionInvoice.handler,
        { action: "void" },
        { invoiceId: flatId },
      ),
    ),
  ).toHaveProperty("id", flatId);
  expect(
    auditEvents
      .slice(beforeVoidAudit)
      .filter((event) => event.resourceId === entry),
  ).toEqual([
    {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
      resourceId: entry,
      changes: {
        status: {
          old: BILLING_STATUS.BILLED,
          new: BILLING_STATUS.APPROVED,
        },
        invoiceId: { old: flatId, new: null },
      },
    },
  ]);
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: entry } } }),
  ).toMatchObject({
    status: "approved",
    invoiceId: null,
    invoiceAttachment: INVOICE_ATTACHMENT.CHARGED,
    rateAtEntry: 600,
  });
});

test.each([
  { creditedBy: "an amount of the fee line", refusal: 409 },
  { creditedBy: "a line of its own", refusal: 422 },
] as const)(
  "a flat fee of 1 000.00 credited 400.00 by $creditedBy keeps the work it covers; only a full credit frees it",
  async ({ creditedBy, refusal }) => {
    await setArrangement("flat_fee", 100_000);
    const covered = await seedEntry();
    const feeId = invoiceIdFrom(await draft([covered]));
    const act = async (
      invoiceId: SafeId<"invoice">,
      action: "finalize" | "void",
    ) =>
      expect(
        await transitionInvoice.handler(
          context(transitionInvoice.handler, { action }, { invoiceId }),
        ),
      ).toEqual({ id: invoiceId });
    await act(feeId, "finalize");
    const feeLine =
      (await db.query.invoiceLines.findFirst({
        where: { invoiceId: { eq: feeId } },
      })) ?? panic("Flat fee line missing");
    const credit = async (creditLines: Record<string, unknown>[]) => {
      const result = await createInvoice.handler(
        context(createInvoice.handler, {
          documentType: "credit_note",
          originalInvoiceId: feeId,
          invoiceNumber: `A10-${createSafeId<"invoice">()}`,
          invoiceDate: "2026-09-30",
          currency: "USD",
          timeEntryIds: [],
          creditLines,
        }),
      );
      if ("id" in result) {
        invoiceIds.push(result.id);
      }
      return result;
    };
    // The fee less every credit note that is not void.
    const billed = async () =>
      (await db.select().from(invoices).where(inArray(invoices.id, invoiceIds)))
        .filter((row) => row.status !== "void")
        .reduce((sum, row) => sum + Number(row.totalAmount), 0);
    const stillCovered = async () => {
      expect(await entryRow(covered)).toMatchObject({
        status: "billed",
        invoiceId: feeId,
        invoiceAttachment: INVOICE_ATTACHMENT.COVERED,
      });
      expect(await draft([covered])).toMatchObject({
        code: 409,
        response: {
          code: "time_entry_invoiced",
          existingInvoice: { workspaceId: ids.wsA2, invoiceId: feeId },
        },
      });
    };

    // Part of the fee.
    const partId = invoiceIdFrom(
      await credit(
        creditedBy === "an amount of the fee line"
          ? [{ type: "amount", lineId: feeLine.id, netAmountMinor: 40_000 }]
          : [],
      ),
    );
    if (creditedBy === "a line of its own") {
      expect(
        await createLine.handler(
          context(
            createLine.handler,
            {
              source: {
                type: "manual",
                description: "Agreed reduction",
                quantity: "1",
                unitPriceMinor: 40_000,
              },
              vatRateBps: feeLine.vatRateBps,
              vatTreatment: feeLine.vatTreatment,
            },
            { invoiceId: partId },
          ),
        ),
      ).toHaveProperty("id");
    }
    await stillCovered();
    await act(partId, "finalize");
    expect(await billed()).toBe(60_000);
    await stillCovered();

    // All of it on top of that part is refused and frees nothing.
    expect(await credit([{ type: "full", lineId: feeLine.id }])).toMatchObject({
      code: refusal,
    });
    expect(await billed()).toBe(60_000);
    await stillCovered();

    // With the part taken back, the whole fee can be credited, which frees the
    // work once.
    await act(partId, "void");
    const fullId = invoiceIdFrom(
      await credit([{ type: "full", lineId: feeLine.id }]),
    );
    await stillCovered();
    await act(fullId, "finalize");
    expect(await billed()).toBe(0);
    expect(await entryRow(covered)).toMatchObject({
      status: "approved",
      invoiceId: null,
      invoiceAttachment: INVOICE_ATTACHMENT.CHARGED,
    });
    const next = invoiceIdFrom(await draft([covered]));
    expect(await billed()).toBe(100_000);
    expect(await draft([covered])).toMatchObject({
      code: 409,
      response: {
        code: "time_entry_invoiced",
        existingInvoice: { workspaceId: ids.wsA2, invoiceId: next },
      },
    });
  },
);

test("capped invoices refuse foreign-currency time even when its charge is zero", async () => {
  await setArrangement("hourly", 1000);
  const entryId = await seedEntry();
  await db
    .update(timeEntries)
    .set({ currency: "EUR", rateAtEntry: cents(0) })
    .where(eq(timeEntries.id, entryId));
  const result = await createInvoice.handler(
    context(createInvoice.handler, {
      invoiceNumber: `A10-${createSafeId<"invoice">()}`,
      invoiceDate: "2026-09-30",
      currency: "EUR",
      timeEntryIds: [entryId],
    }),
  );
  expect(result).toMatchObject({
    code: 409,
    response: { code: "billing_currency_mismatch" },
  });
  expect(
    await db.query.timeEntries.findFirst({ where: { id: { eq: entryId } } }),
  ).toMatchObject({
    status: "approved",
    invoiceId: null,
    currency: "EUR",
    rateAtEntry: 0,
  });
  expect(
    await db.query.invoices.findMany({
      where: { workspaceId: { eq: ids.wsA2 } },
    }),
  ).toHaveLength(0);
});

// Approved work the matter has not invoiced yet, recorded in another currency.
const seedForeignApproved = async () => {
  const id = await seedEntry();
  await db
    .update(timeEntries)
    .set({ currency: "EUR" })
    .where(eq(timeEntries.id, id));
  return id;
};
const invoiceRow = async (invoiceId: SafeId<"invoice">) =>
  await db.query.invoices.findFirst({ where: { id: { eq: invoiceId } } });
const entryRow = async (id: SafeId<"timeEntry">) =>
  await db.query.timeEntries.findFirst({ where: { id: { eq: id } } });
const timeLines = async (invoiceId: SafeId<"invoice">) => {
  const lines = await db.query.invoiceLines.findMany({
    where: { invoiceId: { eq: invoiceId } },
  });
  return lines.filter((line) => line.timeEntryId !== null);
};
const lineFor = async (
  invoiceId: SafeId<"invoice">,
  timeEntryId: SafeId<"timeEntry">,
) => {
  const lines = await timeLines(invoiceId);
  return (
    lines.find((line) => line.timeEntryId === timeEntryId) ??
    panic("Time entry has no invoice line")
  );
};
// A capped hourly draft holding two 600 charges, in a matter that afterwards
// gains approved unbilled work in another currency.
const cappedDraftBesideForeignApprovedWork = async () => {
  await setArrangement("hourly", 2000);
  const first = await seedEntry();
  const second = await seedEntry();
  const invoiceId = invoiceIdFrom(await draft([first, second]));
  const foreign = await seedForeignApproved();
  return { invoiceId, first, second, foreign };
};
const expectForeignWorkUntouched = async (foreign: SafeId<"timeEntry">) => {
  expect(await entryRow(foreign)).toMatchObject({
    status: "approved",
    invoiceId: null,
    currency: "EUR",
  });
};

test("an invoice takes hours and expenses of its own currency only, and keeps that currency while it bills any", async () => {
  const matterId = createSafeId<"entity">();
  const expenseId = createSafeId<"expense">();
  try {
    await db.insert(entities).values({
      id: matterId,
      workspaceId: ids.wsA2,
      kind: "document",
      name: "Lease",
    });
    await db.insert(expenses).values({
      id: expenseId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      userId: ids.userA1,
      matterId,
      dateIncurred: "2026-09-30",
      amount: cents(1500),
      currency: "EUR",
      category: "filing_fee",
      description: "Filing",
      status: BILLING_STATUS.APPROVED,
    });
    const own = await seedEntry();
    const foreign = await seedForeignApproved();
    const invoiceId = invoiceIdFrom(await draft([own]));
    const refusals = [
      {
        work: { timeEntryIds: [foreign] },
        message: "All time entries must match the invoice currency",
      },
      {
        work: { expenseIds: [expenseId] },
        message: "All expenses must match the invoice currency",
      },
    ];
    for (const { work, message } of refusals) {
      const refusal = { code: 400, response: { message } };
      expect(
        await createInvoice.handler(
          context(createInvoice.handler, {
            invoiceNumber: `A10-${createSafeId<"invoice">()}`,
            invoiceDate: "2026-09-30",
            currency: "USD",
            timeEntryIds: [],
            ...work,
          }),
        ),
      ).toMatchObject(refusal);
      expect(
        await addEntries.handler(
          context(addEntries.handler, work, { invoiceId }),
        ),
      ).toMatchObject(refusal);
    }
    const changeCurrency = async (id: SafeId<"invoice">) =>
      await updateInvoice.handler(
        context(updateInvoice.handler, { currency: "EUR" }, { invoiceId: id }),
      );
    const attached = {
      code: 400,
      response: {
        message: "Invoice currency cannot change while entries are attached",
      },
    };
    expect(await changeCurrency(invoiceId)).toMatchObject(attached);
    // The same holds for an older draft, whose hours have no line yet.
    await db.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
    expect(await changeCurrency(invoiceId)).toMatchObject(attached);

    expect(
      await db.query.invoices.findMany({
        where: { workspaceId: { eq: ids.wsA2 } },
        columns: { id: true, currency: true, totalAmount: true },
      }),
    ).toEqual([{ id: invoiceId, currency: "USD", totalAmount: cents(600) }]);
    await expectForeignWorkUntouched(foreign);
    expect(
      await db.query.expenses.findFirst({ where: { id: { eq: expenseId } } }),
    ).toMatchObject({ status: "approved", invoiceId: null });

    // Without anything billed on it, the draft may still change.
    const empty = invoiceIdFrom(await draft([]));
    expect(await changeCurrency(empty)).toEqual({ id: empty });
    expect(await invoiceRow(empty)).toMatchObject({ currency: "EUR" });
  } finally {
    await db.delete(expenses).where(eq(expenses.id, expenseId));
    await db.delete(entities).where(eq(entities.id, matterId));
  }
});

test("approved work in another currency does not block editing a capped draft's line", async () => {
  const { invoiceId, first, foreign } =
    await cappedDraftBesideForeignApprovedWork();
  const line = await lineFor(invoiceId, first);
  expect(
    await updateLine.handler(
      context(
        updateLine.handler,
        { description: "Reworded narrative" },
        { invoiceId, lineId: line.id },
      ),
    ),
  ).toMatchObject({ id: line.id, totals: { netAmountMinor: 1200 } });
  expect(await lineFor(invoiceId, first)).toMatchObject({
    description: "Reworded narrative",
    netAmount: 600,
  });
  await expectForeignWorkUntouched(foreign);
});

test("approved work in another currency does not block removing an entry from a capped draft", async () => {
  const { invoiceId, first, second, foreign } =
    await cappedDraftBesideForeignApprovedWork();
  expect(
    await removeEntries.handler(
      context(removeEntries.handler, { timeEntryIds: [first] }, { invoiceId }),
    ),
  ).toMatchObject({ success: true });
  expect(await entryRow(first)).toMatchObject({
    status: "approved",
    invoiceId: null,
  });
  expect(await entryRow(second)).toMatchObject({
    status: "billed",
    invoiceId,
  });
  expect(await invoiceRow(invoiceId)).toMatchObject({ netAmount: 600 });
  await expectForeignWorkUntouched(foreign);
});

test("approved work in another currency does not block deleting a capped draft's line", async () => {
  const { invoiceId, first, second, foreign } =
    await cappedDraftBesideForeignApprovedWork();
  const line = await lineFor(invoiceId, first);
  expect(
    await deleteLine.handler(
      context(deleteLine.handler, {}, { invoiceId, lineId: line.id }),
    ),
  ).toMatchObject({ id: line.id, totals: { netAmountMinor: 600 } });
  const remaining = await timeLines(invoiceId);
  expect(remaining.map((row) => row.timeEntryId)).toEqual([second]);
  expect(await invoiceRow(invoiceId)).toMatchObject({ netAmount: 600 });
  await expectForeignWorkUntouched(foreign);
});

test("approved work in another currency does not block adding charges to a capped draft, and the cap still applies", async () => {
  const { invoiceId, foreign } = await cappedDraftBesideForeignApprovedWork();
  const third = await seedEntry();
  expect(
    await addEntries.handler(
      context(addEntries.handler, { timeEntryIds: [third] }, { invoiceId }),
    ),
  ).toHaveProperty("totalAmount");
  expect(await invoiceRow(invoiceId)).toMatchObject({ netAmount: 1800 });
  // 1800 of 2000 is reserved: the next 600 is refused for the cap, not for
  // the currency of the unbilled work.
  const fourth = await seedEntry();
  const capExceeded = {
    code: 409,
    response: { code: "billing_cap_exceeded" },
  };
  expect(
    await addEntries.handler(
      context(addEntries.handler, { timeEntryIds: [fourth] }, { invoiceId }),
    ),
  ).toMatchObject(capExceeded);
  expect(await draft([fourth])).toMatchObject(capExceeded);
  expect(await invoiceRow(invoiceId)).toMatchObject({ netAmount: 1800 });
  await expectForeignWorkUntouched(foreign);
});

test("approved work in another currency does not block drafting or finalizing a capped invoice", async () => {
  const { invoiceId, foreign } = await cappedDraftBesideForeignApprovedWork();
  const third = await seedEntry();
  const secondInvoiceId = invoiceIdFrom(await draft([third]));
  expect(await invoiceRow(secondInvoiceId)).toMatchObject({ netAmount: 600 });
  expect(
    await transitionInvoice.handler(
      context(transitionInvoice.handler, { action: "finalize" }, { invoiceId }),
    ),
  ).toHaveProperty("id", invoiceId);
  expect(await invoiceRow(invoiceId)).toMatchObject({
    status: "finalized",
    netAmount: 1200,
  });
  await expectForeignWorkUntouched(foreign);
  expect(
    await transitionInvoice.handler(
      context(transitionInvoice.handler, { action: "void" }, { invoiceId }),
    ),
  ).toHaveProperty("id", invoiceId);
});

test("approved work in another currency does not block giving an older capped draft its lines", async () => {
  const { invoiceId, first, second, foreign } =
    await cappedDraftBesideForeignApprovedWork();
  // Drafts written before invoice lines existed carry attached entries only;
  // their first line edit writes those lines and recalculates.
  await db.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  expect(
    await createLine.handler(
      context(
        createLine.handler,
        {
          source: {
            type: "manual",
            description: "Courier",
            quantity: "1",
            unitPriceMinor: 50,
          },
          vatRateBps: 0,
          vatTreatment: "domestic_vat",
        },
        { invoiceId },
      ),
    ),
  ).toMatchObject({ totals: { netAmountMinor: 1250 } });
  const written = await timeLines(invoiceId);
  expect(written).toHaveLength(2);
  expect(new Set(written.map((line) => line.timeEntryId))).toEqual(
    new Set([first, second]),
  );
  expect(await invoiceRow(invoiceId)).toMatchObject({ netAmount: 1250 });
  await expectForeignWorkUntouched(foreign);
});

test("time already invoiced in another currency still blocks changes to a capped draft", async () => {
  // Both drafts predate the cap, so the matter holds invoiced time in two
  // currencies when the cap arrives.
  const first = await seedEntry();
  const invoiceId = invoiceIdFrom(await draft([first]));
  const foreign = await seedForeignApproved();
  const foreignInvoice = await createInvoice.handler(
    context(createInvoice.handler, {
      invoiceNumber: `A10-${createSafeId<"invoice">()}`,
      invoiceDate: "2026-09-30",
      currency: "EUR",
      timeEntryIds: [foreign],
    }),
  );
  if (!("id" in foreignInvoice)) {
    panic(`Invoice failed: ${JSON.stringify(foreignInvoice)}`);
  }
  const foreignInvoiceId = foreignInvoice.id;
  invoiceIds.push(foreignInvoiceId);
  await setArrangement("hourly", 2000);
  const line = await lineFor(invoiceId, first);
  const mismatch = {
    code: 409,
    response: { code: "billing_currency_mismatch" },
  };
  const expectEveryChangeRefused = async () => {
    expect(
      await updateLine.handler(
        context(
          updateLine.handler,
          { description: "Reworded narrative" },
          { invoiceId, lineId: line.id },
        ),
      ),
    ).toMatchObject(mismatch);
    expect(
      await removeEntries.handler(
        context(
          removeEntries.handler,
          { timeEntryIds: [first] },
          { invoiceId },
        ),
      ),
    ).toMatchObject(mismatch);
    expect(
      await transitionInvoice.handler(
        context(
          transitionInvoice.handler,
          { action: "finalize" },
          { invoiceId },
        ),
      ),
    ).toMatchObject(mismatch);
    expect(await draft([await seedEntry()])).toMatchObject(mismatch);
    expect(await lineFor(invoiceId, first)).toMatchObject({
      description: line.description,
    });
    expect(await entryRow(first)).toMatchObject({
      status: "billed",
      invoiceId,
    });
    expect(await invoiceRow(invoiceId)).toMatchObject({
      status: "draft",
      netAmount: 600,
    });
  };
  await expectEveryChangeRefused();
  // The same holds for invoiced time that has no line yet.
  await db
    .delete(invoiceLines)
    .where(eq(invoiceLines.invoiceId, foreignInvoiceId));
  await expectEveryChangeRefused();
});
