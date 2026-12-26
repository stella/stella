import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { contacts } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { cents } from "@/api/lib/money";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import updateContact from "./update";

type UpdateContactContext = Parameters<typeof updateContact.handler>[0];
let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
}, 60_000);

afterAll(async () => {
  await releaseTestDb();
});

const storedVersion = async () => {
  const [row] = await testDb
    .select({ updatedAt: contacts.updatedAt })
    .from(contacts)
    .where(eq(contacts.id, ids.contactA));
  if (!row) {
    return panic("The contact fixture is missing");
  }
  return row.updatedAt.toISOString();
};

/** Saves at the stored version, or at the older one a test names. */
const update = async ({
  expectedUpdatedAt,
  ...fields
}: Partial<UpdateContactContext["body"]>) => {
  const body = {
    ...fields,
    expectedUpdatedAt: expectedUpdatedAt ?? (await storedVersion()),
  };
  const auditFields: unknown[] = [];
  const result = await updateContact.handler(
    createTestHandlerContext<UpdateContactContext>({
      scopedDb: NO_DB,
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      params: { contactId: ids.contactA },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
      ),
      audit: async (_tx, events) => {
        for (const event of Array.isArray(events) ? events : [events]) {
          auditFields.push(event.changes);
        }
      },
      body,
    }),
  );
  const [row] = await testDb
    .select({
      currency: contacts.currency,
      defaultHourlyRate: contacts.defaultHourlyRate,
      notes: contacts.notes,
    })
    .from(contacts)
    .where(eq(contacts.id, ids.contactA));
  return { result, row, auditFields };
};

test.each([
  { source: "USD", target: "JPY", amount: 15_050, expected: 151 },
  { source: "JPY", target: "KWD", amount: 151, expected: 151_000 },
  { source: "USD", target: "EUR", amount: 15_050, expected: 15_050 },
  { source: "USD", target: "USD", amount: 15_050, expected: 15_050 },
  { source: "KWD", target: "JPY", amount: 150_499, expected: 150 },
  { source: "JPY", target: "KWD", amount: 0, expected: 0 },
  {
    source: "JPY",
    target: "KWD",
    amount: 9_007_199_254_740,
    expected: 9_007_199_254_740_000,
  },
])(
  "restates the currency's minor units: %j",
  async ({ source, target, amount, expected }) => {
    await testDb
      .update(contacts)
      .set({
        currency: source,
        defaultHourlyRate: cents(amount),
      })
      .where(eq(contacts.id, ids.contactA));
    const { result, row, auditFields } = await update({ currency: target });
    expect(result).toEqual({
      id: ids.contactA,
      updatedAt: await storedVersion(),
    });
    expect(row).toMatchObject({
      currency: target,
      defaultHourlyRate: expected,
    });
    expect(auditFields).toHaveLength(1);
    if (source === "USD" && target === "JPY") {
      expect(auditFields).toEqual([
        { fields: { old: null, new: ["currency", "defaultHourlyRate"] } },
      ]);
    }
  },
);

test("refuses an unsafe restatement before changing any field", async () => {
  await testDb
    .update(contacts)
    .set({
      currency: "JPY",
      defaultHourlyRate: cents(9_007_199_254_741),
      notes: "Before",
    })
    .where(eq(contacts.id, ids.contactA));
  const { result, row, auditFields } = await update({
    currency: "KWD",
    notes: "After",
  });
  expect(result).toEqual({
    code: 400,
    response: {
      message: "Currency change would put the contact rate out of range",
    },
  });
  expect(row).toEqual({
    currency: "JPY",
    defaultHourlyRate: cents(9_007_199_254_741),
    notes: "Before",
  });
  expect(auditFields).toEqual([]);
});

test.each([150_500, null])(
  "an explicit replacement rate %s uses the target currency",
  async (suppliedRate) => {
    await testDb
      .update(contacts)
      .set({
        currency: "JPY",
        defaultHourlyRate: cents(Number.MAX_SAFE_INTEGER),
      })
      .where(eq(contacts.id, ids.contactA));
    const { result, row } = await update({
      currency: "KWD",
      defaultHourlyRate: suppliedRate,
    });
    expect(result).toEqual({
      id: ids.contactA,
      updatedAt: await storedVersion(),
    });
    expect(row).toMatchObject({
      currency: "KWD",
      defaultHourlyRate: suppliedRate,
    });
  },
);

test.each([
  { source: "USD", target: "JPY", amount: null },
  { source: null, target: "JPY", amount: 151 },
  { source: "USD", target: null, amount: 15_050 },
])(
  "preserves nullable currency and rate: %j",
  async ({ source, target, amount }) => {
    await testDb
      .update(contacts)
      .set({
        currency: source,
        defaultHourlyRate: amount === null ? null : cents(amount),
      })
      .where(eq(contacts.id, ids.contactA));
    const { result, row } = await update({ currency: target });
    expect(result).toEqual({
      id: ids.contactA,
      updatedAt: await storedVersion(),
    });
    expect(row).toMatchObject({ currency: target, defaultHourlyRate: amount });
  },
);

test("a save at an older version is refused and writes nothing", async () => {
  await testDb
    .update(contacts)
    .set({ notes: "Before", currency: "USD", defaultHourlyRate: null })
    .where(eq(contacts.id, ids.contactA));
  const read = await storedVersion();
  const first = await update({ expectedUpdatedAt: read, notes: "First" });
  expect(first.row?.notes).toBe("First");

  const stale = await update({ expectedUpdatedAt: read, notes: "Second" });
  expect(stale.result).toMatchObject({
    code: 409,
    response: { code: VERSION_CONFLICT_ERROR_CODE },
  });
  expect(stale.row?.notes).toBe("First");
  expect(stale.auditFields).toEqual([]);

  const again = await update({ notes: "Second" });
  expect(again.row?.notes).toBe("Second");
});

test("the version a save returns is the one the next save sends", async () => {
  let version = await storedVersion();
  for (const notes of ["One", "Two", "Three"]) {
    const { result, row } = await update({ expectedUpdatedAt: version, notes });
    expect(row?.notes).toBe(notes);
    const next = await storedVersion();
    expect(result).toEqual({ id: ids.contactA, updatedAt: next });
    expect(next > version).toBe(true);
    version = next;
  }
});
