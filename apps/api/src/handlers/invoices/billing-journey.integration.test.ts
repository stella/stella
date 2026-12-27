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
  featureEnrolments,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import createInvoice from "@/api/handlers/invoices/create";
import addEntries from "@/api/handlers/invoices/entries/add";
import removeEntries from "@/api/handlers/invoices/entries/remove";
import updateLine from "@/api/handlers/invoices/lines/update";
import transitionInvoice from "@/api/handlers/invoices/transition";
import splitTimeEntry from "@/api/handlers/time-entries/split";
import updateTimeEntry from "@/api/handlers/time-entries/update";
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

/** Approved work at 200.00 USD an hour. */
const seedWork = async (minutes: number, narrative: string) => {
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
    currency: "USD",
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
