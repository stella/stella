import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";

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

// timeout: each journey runs about a dozen handler transactions
setDefaultTimeout(120_000);
let testDb: TestDatabase;
let ids: TestIds;
let sellerId: SafeId<"sellerProfile">;
const seededInvoices: SafeId<"invoice">[] = [];
const seededEntries: SafeId<"timeEntry">[] = [];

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
  if (seededInvoices.length > 0) {
    await testDb
      .delete(invoiceLines)
      .where(inArray(invoiceLines.invoiceId, seededInvoices));
    await testDb.delete(invoices).where(inArray(invoices.id, seededInvoices));
  }
  if (seededEntries.length > 0) {
    await testDb
      .delete(timeEntries)
      .where(inArray(timeEntries.id, seededEntries));
  }
  await removeIssuingSeller(testDb, sellerId);
  await releaseRlsFixture();
});

const ROUTES = new Map<unknown, ApiRoutePath>([
  [createInvoice.handler, "/v1/invoices/:workspaceId"],
  [addEntries.handler, "/v1/invoices/:workspaceId/:invoiceId/entries"],
  [removeEntries.handler, "/v1/invoices/:workspaceId/:invoiceId/entries"],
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

const contextFor = <TContext extends SafeHandlerLogContext>(
  handler: (context: TContext) => unknown,
  body: Record<string, unknown>,
  params: Record<string, unknown> = {},
): TContext => {
  const recordAuditEvent = async () => {};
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
      ROUTES.get(handler) ?? panic("Test context received an unknown handler"),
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

const takeOff = async (
  invoiceId: SafeId<"invoice">,
  timeEntryId: SafeId<"timeEntry">,
) => {
  expect(
    await removeEntries.handler(
      contextFor(
        removeEntries.handler,
        { timeEntryIds: [timeEntryId] },
        { invoiceId },
      ),
    ),
  ).toEqual({ success: true });
};

/** Splits an entry into parts of these percentages, and gives them in order. */
const splitInto = async (
  timeEntryId: SafeId<"timeEntry">,
  percentages: readonly number[],
) => {
  const result = await splitTimeEntry.handler(
    contextFor(splitTimeEntry.handler, {
      id: timeEntryId,
      splits: percentages.map((percentage) => ({
        workItemId: ids.entityA1,
        percentage,
      })),
    }),
  );
  if (!("entryIds" in result)) {
    return panic("Expected a split", { result: JSON.stringify(result) });
  }
  seededEntries.push(...result.entryIds);
  return result.entryIds;
};

const lineOf = async (
  invoiceId: SafeId<"invoice">,
  timeEntryId: SafeId<"timeEntry">,
) =>
  (
    await testDb.query.invoiceLines.findFirst({
      where: {
        invoiceId: { eq: invoiceId },
        timeEntryId: { eq: timeEntryId },
      },
      columns: { id: true },
    })
  )?.id ?? panic("The entry has no line on the invoice");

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
const on = (invoiceId: SafeId<"invoice">) => ({
  status: BILLING_STATUS.BILLED,
  invoiceId,
  chargedOn: [invoiceId],
});
/** Approved and on no invoice, so the next invoice can take it. */
const FREE = {
  status: BILLING_STATUS.APPROVED,
  invoiceId: null,
  chargedOn: [],
};

type Journey = {
  name: string;
  /** Where the hour is cut to 30 minutes: on the entry as it is billed, or only on its line. */
  loweredOn: "entry" | "line";
  /** Minutes the entry is edited to while it is on no invoice. */
  editedTo: number | null;
  returnsTo: "same draft" | "new invoice";
  /** What the entry is billed at in the end, in cents. */
  amount: number;
};

describe("an hour of work through lowering, taking off, billing again, issue and credit", () => {
  // The hour is 200.00. The other work on the draft is 90 minutes, 300.00.
  const JOURNEYS: readonly Journey[] = [
    {
      name: "30 billed minutes set on the entry stay when it moves to a new invoice",
      loweredOn: "entry",
      editedTo: null,
      returnsTo: "new invoice",
      amount: 10_000,
    },
    {
      name: "30 billed minutes set on the entry stay when it returns to the same draft",
      loweredOn: "entry",
      editedTo: null,
      returnsTo: "same draft",
      amount: 10_000,
    },
    {
      name: "a new duration of 48 minutes replaces the 30 billed minutes",
      loweredOn: "entry",
      editedTo: 48,
      returnsTo: "new invoice",
      amount: 16_000,
    },
    {
      name: "30 minutes set only on the invoice line leave with the line, so the hour is billed in full",
      loweredOn: "line",
      editedTo: null,
      returnsTo: "new invoice",
      amount: 20_000,
    },
  ];

  test.each(JOURNEYS)(
    "$name",
    async ({ loweredOn, editedTo, returnsTo, amount }) => {
      const hour = await seedWork(60, "Drafted the share purchase agreement");
      const other = await seedWork(90, "Reviewed the disclosure letter");

      // Create, with the hour lowered to 30 minutes: 100.00 + 300.00.
      const first = await invoice({
        timeEntryIds: [hour, other],
        ...(loweredOn === "entry"
          ? {
              entryAdjustments: [
                { timeEntryId: hour, billedMinutes: 30, noCharge: false },
              ],
            }
          : {}),
      });
      if (loweredOn === "line") {
        expect(await billedInTotal([first])).toBe(50_000);
        expect(
          await updateLine.handler(
            contextFor(
              updateLine.handler,
              { quantity: "0.5" },
              { invoiceId: first, lineId: await lineOf(first, hour) },
            ),
          ),
        ).toHaveProperty("id");
      }
      expect(await billedInTotal([first])).toBe(40_000);
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        on(first),
        on(first),
      ]);

      // Take the hour off: only the other work is left to pay.
      await takeOff(first, hour);
      expect(await billedInTotal([first])).toBe(30_000);
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        FREE,
        on(first),
      ]);

      if (editedTo !== null) {
        expect(
          await updateTimeEntry.handler(
            contextFor(updateTimeEntry.handler, {
              id: hour,
              durationMinutes: editedTo,
            }),
          ),
        ).toEqual({ id: hour });
        expect(await billedInTotal([first])).toBe(30_000);
        expect(await placeOf(hour)).toEqual(FREE);
      }

      // Bill it again.
      let second = first;
      if (returnsTo === "new invoice") {
        second = await invoice({ timeEntryIds: [hour] });
      } else {
        expect(
          await addEntries.handler(
            contextFor(
              addEntries.handler,
              { timeEntryIds: [hour] },
              { invoiceId: first },
            ),
          ),
        ).not.toHaveProperty("code");
      }
      const documents = [...new Set([first, second])];
      expect(await billedInTotal(documents)).toBe(30_000 + amount);
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        on(second),
        on(first),
      ]);

      // Issue. Neither entry can go on a further invoice.
      for (const id of documents) {
        // db-await-in-loop: one or two invoices, issued in order.
        await issue(id);
      }
      expect(await billedInTotal(documents)).toBe(30_000 + amount);
      for (const entry of [hour, other]) {
        // db-await-in-loop: two refusals, one per entry.
        expect(await tryInvoice({ timeEntryIds: [entry] })).toMatchObject({
          code: 400,
        });
      }
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        on(second),
        on(first),
      ]);

      // Credit the hour in full: its amount goes back and only it is free.
      const credit = await invoice({
        documentType: "credit_note",
        originalInvoiceId: second,
        creditLines: [{ type: "full", lineId: await lineOf(second, hour) }],
      });
      expect(await placeOf(hour)).toEqual(on(second));
      await issue(credit);
      expect(await billedInTotal([credit])).toBe(-amount);
      expect(await billedInTotal([...documents, credit])).toBe(30_000);
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        FREE,
        on(first),
      ]);

      // The credited hour is billed once more, at the same amount.
      const last = await invoice({ timeEntryIds: [hour] });
      await issue(last);
      expect(await billedInTotal([last])).toBe(amount);
      expect(await billedInTotal([...documents, credit, last])).toBe(
        30_000 + amount,
      );
      expect([await placeOf(hour), await placeOf(other)]).toEqual([
        on(last),
        on(first),
      ]);
    },
  );
});

test("an entry split between two invoices, credited and split again never bills more or less than it did", async () => {
  // Logged as an hour, billed as 25 minutes: 83.33 at 200.00 an hour.
  const hour = await seedWork(60, "Negotiated the escrow terms");
  const draft = await invoice({
    timeEntryIds: [hour],
    entryAdjustments: [
      { timeEntryId: hour, billedMinutes: 25, noCharge: false },
    ],
  });
  expect(await billedInTotal([draft])).toBe(8333);
  await takeOff(draft, hour);
  expect(await billedInTotal([draft])).toBe(0);

  // 50, 30 and 20 percent of 25 minutes: 13, 7 and 5.
  const parts = await splitInto(hour, [50, 30, 20]);
  expect(await tryInvoice({ timeEntryIds: [hour] })).toHaveProperty("code");
  const [largest = panic("The split has no parts"), ...rest] = parts;
  const first = await invoice({ timeEntryIds: [largest] });
  const second = await invoice({ timeEntryIds: rest });
  await issue(first);
  await issue(second);
  expect(await billedInTotal([draft, first, second])).toBe(8333);

  // The largest part is credited, split once more and billed again.
  const credit = await invoice({
    documentType: "credit_note",
    originalInvoiceId: first,
    creditLines: [{ type: "full", lineId: await lineOf(first, largest) }],
  });
  await issue(credit);
  expect(await billedInTotal([first, credit])).toBe(0);
  expect(await placeOf(largest)).toEqual(FREE);
  const halves = await splitInto(largest, [50, 50]);
  expect(await tryInvoice({ timeEntryIds: [largest] })).toHaveProperty("code");
  const last = await invoice({ timeEntryIds: halves });
  await issue(last);

  // The issued invoice keeps what it charged, though its entry is replaced.
  expect(await billedInTotal([first])).toBe(4333);
  expect(await billedInTotal([draft, first, second, credit, last])).toBe(8333);
  expect(await Promise.all([...rest, ...halves].map(placeOf))).toEqual([
    on(second),
    on(second),
    on(last),
    on(last),
  ]);
});

describe("an hour on an invoice that is corrected by a credit note and a replacement", () => {
  // The hour is 200.00 and 19 % VAT; the other work is 300.00 and 19 %.
  const HOUR_GROSS = 23_800;
  const INVOICE_GROSS = 59_500;
  const openScope = () =>
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  let vatSellerId: SafeId<"sellerProfile">;
  const vatRateId = createSafeId<"vatRate">();
  const seriesIds = [
    createSafeId<"numberSeries">(),
    createSafeId<"numberSeries">(),
  ] as const;

  beforeAll(async () => {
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
    if (seededInvoices.length > 0) {
      await testDb
        .delete(invoiceLines)
        .where(inArray(invoiceLines.invoiceId, seededInvoices));
      await testDb.delete(invoices).where(inArray(invoices.id, seededInvoices));
    }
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

  /**
   * Work is either free and charged nowhere, or billed on one invoice that is
   * still owed or that a live replacement stands for. The client never owes
   * more than one billing of it.
   */
  const expectOneBilling = async ({
    entries,
    original,
    documents,
  }: {
    entries: readonly SafeId<"timeEntry">[];
    original: SafeId<"invoice">;
    documents: readonly SafeId<"invoice">[];
  }) => {
    const total = await owed(documents);
    expect(total).toBeGreaterThanOrEqual(0);
    expect(total).toBeLessThanOrEqual(INVOICE_GROSS);
    const live = await testDb
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.correctsInvoiceId, original),
          ne(invoices.status, "void"),
        ),
      );
    const free = total === 0 && live.length === 0;
    expect(await Promise.all(entries.map(placeOf))).toEqual(
      entries.map(() => (free ? FREE : on(original))),
    );
  };

  type Step =
    | "issue credit note"
    | "void credit note"
    | "delete credit note"
    | "issue replacement"
    | "void replacement"
    | "delete replacement"
    | "correct again";

  const ORDERS: readonly {
    steps: readonly Step[];
    /** Where the work is once every step is done. */
    ends: "free" | "original";
  }[] = [
    { steps: ["issue credit note", "delete replacement"], ends: "free" },
    { steps: ["delete replacement", "issue credit note"], ends: "free" },
    {
      steps: ["issue credit note", "issue replacement", "void replacement"],
      ends: "free",
    },
    {
      steps: ["issue credit note", "issue replacement", "delete replacement"],
      ends: "free",
    },
    { steps: ["issue credit note", "issue replacement"], ends: "original" },
    {
      steps: ["issue credit note", "void credit note", "delete replacement"],
      ends: "original",
    },
    { steps: ["delete credit note", "delete replacement"], ends: "original" },
    { steps: ["delete replacement", "delete credit note"], ends: "original" },
    {
      steps: [
        "issue credit note",
        "void credit note",
        "correct again",
        "issue credit note",
        "delete replacement",
      ],
      ends: "free",
    },
    {
      steps: [
        "delete replacement",
        "delete credit note",
        "correct again",
        "issue credit note",
        "issue replacement",
        "void replacement",
      ],
      ends: "free",
    },
  ];

  test.each(
    ORDERS.map((order) => ({ ...order, name: order.steps.join(", ") })),
  )("$name", async ({ steps, ends }) => {
    const { hour, other, original } = await sentInvoice();
    const entries = [hour, other];
    let { creditNoteId, replacementInvoiceId } = await correct(original);
    const documents = new Set([original, creditNoteId, replacementInvoiceId]);
    const check = async () =>
      await expectOneBilling({
        entries,
        original,
        documents: [...documents],
      });
    await check();

    const take = async (step: Step): Promise<unknown> => {
      switch (step) {
        case "issue credit note":
          return await act(creditNoteId, "finalize");
        case "void credit note":
          return await act(creditNoteId, "void");
        case "delete credit note":
          return await remove(creditNoteId);
        case "issue replacement":
          return await act(replacementInvoiceId, "finalize");
        case "void replacement":
          return await act(replacementInvoiceId, "void");
        case "delete replacement":
          return await remove(replacementInvoiceId);
        case "correct again": {
          const kept = replacementInvoiceId;
          const replacementLives = (
            await testDb
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, kept))
          ).length;
          ({ creditNoteId, replacementInvoiceId } = await correct(original));
          documents.add(creditNoteId).add(replacementInvoiceId);
          expect(replacementInvoiceId === kept).toBe(replacementLives > 0);
          return {};
        }
        default:
          step satisfies never;
          return panic("Unknown step");
      }
    };
    for (const step of steps) {
      // db-await-in-loop: each step starts from the state the last one left.
      expect(await take(step)).not.toHaveProperty("code");
      await check();
    }

    if (ends === "original") {
      expect(await placeOf(hour)).toEqual(on(original));
      expect(
        await tryInvoice({ timeEntryIds: [hour], currency: "EUR" }),
      ).toHaveProperty("code");
      return;
    }
    expect(await placeOf(hour)).toEqual(FREE);
    // The credit note stands for good, before and after the hour is billed.
    const refused = {
      code: 409,
      response: { code: "credit_note_released_work" },
    };
    expect(await act(creditNoteId, "void")).toMatchObject(refused);
    expect(await act(creditNoteId, "revert_to_draft")).toMatchObject(refused);
    const again = await invoice({
      timeEntryIds: [hour],
      currency: "EUR",
      sellerProfileId: vatSellerId,
    });
    expect(await billedInTotal([again])).toBe(HOUR_GROSS);
    expect(await placeOf(hour)).toEqual(on(again));
    expect(await act(creditNoteId, "void")).toMatchObject(refused);
    expect(await placeOf(hour)).toEqual(on(again));
    expect(await placeOf(other)).toEqual(FREE);
  });

  test("a credit note the person changed is left alone, and only what it credits in full is freed", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    const line = await testDb.query.invoiceLines.findFirst({
      where: {
        invoiceId: { eq: creditNoteId },
        amountCreditedLineId: { eq: await lineOf(original, hour) },
      },
      columns: { id: true },
    });
    expect(
      await updateLine.handler(
        contextFor(
          updateLine.handler,
          { unitPriceMinor: 5000 },
          {
            invoiceId: creditNoteId,
            lineId: line?.id ?? panic("The hour is not credited"),
          },
        ),
      ),
    ).toHaveProperty("id");
    const linesOf = async () =>
      await testDb
        .select()
        .from(invoiceLines)
        .where(eq(invoiceLines.invoiceId, creditNoteId))
        .orderBy(asc(invoiceLines.position));
    const changed = await linesOf();

    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "stays_billed",
      invoiceId: original,
      invoiceNumber: (await read(original)).invoiceNumber,
    });
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    expect(await linesOf()).toEqual(changed);
    expect(await act(creditNoteId, "finalize")).toEqual({ id: creditNoteId });
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      on(original),
    ]);
  });

  test("a line credited in part stays billed when the replacement goes, the other is freed", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    const line = await testDb.query.invoiceLines.findFirst({
      where: {
        invoiceId: { eq: creditNoteId },
        amountCreditedLineId: { eq: await lineOf(original, hour) },
      },
      columns: { id: true },
    });
    expect(
      await updateLine.handler(
        contextFor(
          updateLine.handler,
          { unitPriceMinor: 5000 },
          {
            invoiceId: creditNoteId,
            lineId: line?.id ?? panic("The hour is not credited"),
          },
        ),
      ),
    ).toHaveProperty("id");
    expect(await act(creditNoteId, "finalize")).toEqual({ id: creditNoteId });
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "partly_freed",
      invoiceId: original,
      invoiceNumber: (await read(original)).invoiceNumber,
    });
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      FREE,
    ]);
    // It credits one released line, so it stays although it is no full credit.
    expect(await act(creditNoteId, "void")).toMatchObject({
      code: 409,
      response: { code: "credit_note_released_work" },
    });
  });

  /** A correction whose credit note was made anew, crediting whole lines. */
  const correctedByFullCredit = async (
    atNoCharge: readonly SafeId<"timeEntry">[] = [],
  ) => {
    const { hour, other, original } = await sentInvoice(
      "marked sent",
      atNoCharge,
    );
    const entries = [hour, other, ...atNoCharge];
    const correction = await correct(original);
    expect(await remove(correction.creditNoteId)).not.toHaveProperty("code");
    const creditNoteId = await invoice({
      documentType: "credit_note",
      originalInvoiceId: original,
      currency: "EUR",
      invoiceNumber: undefined,
      invoiceDate: "2026-10-05",
      taxableSupplyDate: "2026-10-05",
      creditLines: await Promise.all(
        entries.map(async (entry) => ({
          type: "full",
          lineId: await lineOf(original, entry),
        })),
      ),
    });
    const { replacementInvoiceId } = correction;
    const documents = [original, replacementInvoiceId, creditNoteId];
    return {
      hour,
      other,
      original,
      creditNoteId,
      replacementInvoiceId,
      check: async () =>
        await expectOneBilling({ entries, original, documents }),
    };
  };

  test("work at no charge that is credited in full is freed with the rest", async () => {
    const waived = await seedWork(30, "Call about the schedule", "EUR");
    await testDb
      .update(timeEntries)
      .set({ noCharge: true })
      .where(eq(timeEntries.id, waived));
    const { original, creditNoteId, replacementInvoiceId, check } =
      await correctedByFullCredit([waived]);
    await issue(creditNoteId);
    await check();
    expect(await placeOf(waived)).toEqual(on(original));
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    await check();
    expect(await placeOf(waived)).toEqual(FREE);
  });

  test("a full credit does not free work that a replacement still charges", async () => {
    const { hour, other, original, creditNoteId, replacementInvoiceId, check } =
      await correctedByFullCredit();
    await issue(creditNoteId);
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      on(original),
    ]);
    await issue(replacementInvoiceId);
    await check();
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    await check();
    expect([await placeOf(hour), await placeOf(other)]).toEqual([FREE, FREE]);
  });

  test("a credit note for whole lines stands once it is issued, also while a replacement lives", async () => {
    const { hour, original, creditNoteId, replacementInvoiceId } =
      await correctedByFullCredit();
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "freed_when_credited",
      invoiceId: original,
      invoiceNumber: (await read(original)).invoiceNumber,
      creditNoteId,
    });
    await issue(creditNoteId);
    for (const action of ["void", "revert_to_draft"] as const) {
      // db-await-in-loop: each refusal leaves the credit note as it was.
      expect(await act(creditNoteId, action)).toMatchObject({
        code: 409,
        response: { code: "credit_note_released_work" },
      });
    }
    expect(await placeOf(hour)).toEqual(on(original));
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    expect(await placeOf(hour)).toEqual(FREE);
  });

  test.each(["void", "revert_to_draft"] as const)(
    "%s on an invoice waits until the one that replaces it is gone",
    async (action) => {
      const { hour, original } = await sentInvoice(
        action === "void" ? "marked sent" : "sent before",
      );
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      expect(await remove(creditNoteId)).not.toHaveProperty("code");
      expect(await act(original, action)).toMatchObject({
        code: 409,
        response: {
          code: "invoice_replacement_live",
          message: expect.stringContaining(replacementInvoiceId),
        },
      });
      expect(await placeOf(hour)).toEqual(on(original));
      expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
      expect(await act(original, action)).toEqual({ id: original });
      expect(await placeOf(hour)).toEqual(
        action === "void" ? FREE : on(original),
      );
    },
  );

  test("an invoice whose payment was voided is deleted only after the one that replaces it", async () => {
    const { hour, other, original } = await sentInvoice("not recorded");
    const voidPayment = await pay(original);
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    await voidPayment();
    expect((await read(original)).removal).toMatchObject({
      type: "blocked",
      reason: "live_replacement",
      nextStep: expect.stringContaining(replacementInvoiceId),
    });
    expect(
      await deleteInvoice.handler(
        contextFor(
          deleteInvoice.handler,
          { confirm: "deletable-unsent", reason: "Entered in error" },
          { invoiceId: original },
        ),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "invoice_removal_blocked" },
    });
    expect([await placeOf(hour), await placeOf(other)]).toEqual([
      on(original),
      on(original),
    ]);
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    expect(await remove(original)).toMatchObject({ deleted: true });
    expect([await placeOf(hour), await placeOf(other)]).toEqual([FREE, FREE]);
  });

  test("a replacement that was itself replaced keeps the first invoice's work until the last one is gone", async () => {
    const { hour, original } = await sentInvoice();
    const first = await correct(original);
    await issue(first.creditNoteId);
    await issue(first.replacementInvoiceId);
    const voidPayment = await pay(first.replacementInvoiceId);
    const second = await correct(first.replacementInvoiceId);
    expect(await remove(second.creditNoteId)).not.toHaveProperty("code");
    await voidPayment();
    expect(
      await deleteInvoice.handler(
        contextFor(
          deleteInvoice.handler,
          { confirm: "deletable-unsent", reason: "Entered in error" },
          { invoiceId: first.replacementInvoiceId },
        ),
      ),
    ).toMatchObject({
      code: 409,
      response: { code: "invoice_removal_blocked" },
    });
    expect(await placeOf(hour)).toEqual(on(original));
    expect(await remove(second.replacementInvoiceId)).not.toHaveProperty(
      "code",
    );
    expect(await remove(first.replacementInvoiceId)).toMatchObject({
      deleted: true,
    });
    expect(await placeOf(hour)).toEqual(FREE);
  });

  test("a replacement whose original was voided before can still be removed", async () => {
    const { hour, other, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(await remove(creditNoteId)).not.toHaveProperty("code");
    // Stored by an earlier version: voiding did not look for a replacement.
    await testDb
      .update(invoiceLines)
      .set({ releasedAt: new Date("2026-10-06T08:00:00Z") })
      .where(eq(invoiceLines.invoiceId, original));
    await testDb
      .update(timeEntries)
      .set({ status: "approved", invoiceId: null })
      .where(inArray(timeEntries.id, [hour, other]));
    await testDb
      .update(invoices)
      .set({ status: "void" })
      .where(eq(invoices.id, original));
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "freed",
    });
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    expect([await placeOf(hour), await placeOf(other)]).toEqual([FREE, FREE]);
  });

  test.each([
    { wayOut: "issued again", voided: false },
    { wayOut: "issued again and voided", voided: true },
  ])(
    "a reverted credit note is left as it is, and $wayOut it decides where the work goes",
    async ({ voided }) => {
      const { hour, original } = await sentInvoice();
      const { creditNoteId, replacementInvoiceId } = await correct(original);
      await issue(creditNoteId);
      expect(await act(creditNoteId, "revert_to_draft")).toEqual({
        id: creditNoteId,
      });
      expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
        type: "freed_when_reissued",
        invoiceId: original,
        invoiceNumber: (await read(original)).invoiceNumber,
      });
      await issue(creditNoteId);
      if (voided) {
        expect(await act(creditNoteId, "void")).toEqual({ id: creditNoteId });
      }
      expect((await read(replacementInvoiceId)).workOnRemoval).toMatchObject({
        type: voided ? "stays_billed" : "freed",
      });
      expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
      expect(await placeOf(hour)).toEqual(voided ? on(original) : FREE);
    },
  );

  test("a credit note whose particulars the person changed is not converted", async () => {
    const { hour, original } = await sentInvoice();
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect(
      await updateInvoice.handler(
        contextFor(
          updateInvoice.handler,
          { notes: "Agreed by phone" },
          { invoiceId: creditNoteId },
        ),
      ),
    ).toHaveProperty("id");
    expect((await read(replacementInvoiceId)).workOnRemoval).toMatchObject({
      type: "stays_billed",
    });
    expect(await remove(replacementInvoiceId)).not.toHaveProperty("code");
    await issue(creditNoteId);
    expect(await placeOf(hour)).toEqual(on(original));
  });

  test("the page says what deleting the replacement does to the work", async () => {
    const { original } = await sentInvoice();
    const originalNumber = (await read(original)).invoiceNumber;
    expect((await read(original)).workOnRemoval).toEqual({ type: "freed" });
    const { creditNoteId, replacementInvoiceId } = await correct(original);
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "freed_when_credited",
      invoiceId: original,
      invoiceNumber: originalNumber,
      creditNoteId,
    });
    await issue(creditNoteId);
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "freed",
    });
    expect(await act(creditNoteId, "void")).toEqual({ id: creditNoteId });
    expect((await read(replacementInvoiceId)).workOnRemoval).toEqual({
      type: "stays_billed",
      invoiceId: original,
      invoiceNumber: originalNumber,
    });
  });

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
