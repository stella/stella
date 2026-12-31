import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { entities, expenses, invoices, timeEntries } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

let db: TestDatabase;
let ids: TestIds;
const timeEntryId = createSafeId<"timeEntry">();
const expenseId = createSafeId<"expense">();
const invoiceId = createSafeId<"invoice">();
const workItemId = createSafeId<"entity">();

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db.insert(entities).values({
    id: workItemId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Lease",
  });
});

afterEach(async () => {
  await db.delete(timeEntries).where(eq(timeEntries.id, timeEntryId));
  await db.delete(expenses).where(eq(expenses.id, expenseId));
  await db.delete(invoices).where(eq(invoices.id, invoiceId));
});

afterAll(async () => {
  try {
    await db.delete(entities).where(eq(entities.id, workItemId));
  } finally {
    await releaseRlsFixture();
  }
});

const recorded = {
  "time entry": {
    insert: async () =>
      await db.insert(timeEntries).values({
        id: timeEntryId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        dateWorked: "2026-06-14",
        timezoneId: "UTC",
        durationMinutes: 60,
        billedMinutes: 60,
        rateAtEntry: cents(10_000),
        currency: "EUR",
        narrative: "Reviewed the lease",
      }),
    // A client reads whole milliseconds, so the versions compare as such.
    update: async (narrative: string) =>
      (
        await db
          .update(timeEntries)
          .set({ narrative })
          .where(eq(timeEntries.id, timeEntryId))
          .returning({ version: timeEntries.updatedAt })
      ).at(0)?.version,
    aheadOfClock: async () =>
      await db.execute(
        sql`UPDATE time_entries SET updated_at = '2100-01-01T00:00:00.000900Z' WHERE id = ${timeEntryId}`,
      ),
  },
  expense: {
    insert: async () =>
      await db.insert(expenses).values({
        id: expenseId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        matterId: workItemId,
        dateIncurred: "2026-06-14",
        amount: cents(1250),
        currency: "EUR",
        category: "travel",
        description: "Train",
      }),
    update: async (description: string) =>
      (
        await db
          .update(expenses)
          .set({ description })
          .where(eq(expenses.id, expenseId))
          .returning({ version: expenses.updatedAt })
      ).at(0)?.version,
    aheadOfClock: async () =>
      await db.execute(
        sql`UPDATE expenses SET updated_at = '2100-01-01T00:00:00.000900Z' WHERE id = ${expenseId}`,
      ),
  },
  invoice: {
    insert: async () =>
      await db.insert(invoices).values({
        id: invoiceId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        invoiceDate: "2026-06-14",
        currency: "EUR",
      }),
    update: async (notes: string) =>
      (
        await db
          .update(invoices)
          .set({ notes })
          .where(eq(invoices.id, invoiceId))
          .returning({ version: invoices.updatedAt })
      ).at(0)?.version,
    aheadOfClock: async () =>
      await db.execute(
        sql`UPDATE invoices SET updated_at = '2100-01-01T00:00:00.000900Z' WHERE id = ${invoiceId}`,
      ),
  },
};

describe("the version of a billing row", () => {
  for (const [name, row] of Object.entries(recorded)) {
    test(`every write of a ${name} moves it, however fast they follow`, async () => {
      await row.insert();
      const versions: number[] = [];
      for (let write = 0; write < 20; write += 1) {
        // One writer after another, as the row lock orders them.
        const version = await row.update(`Edit ${write}`);
        versions.push(
          version?.getTime() ?? panic("The update returned no version"),
        );
      }
      expect(new Set(versions).size).toBe(versions.length);
      expect(versions).toEqual(versions.toSorted((a, b) => a - b));
    });

    test(`a ${name} stored ahead of the clock still moves forward`, async () => {
      await row.insert();
      await row.aheadOfClock();
      expect((await row.update("Edit"))?.toISOString()).toBe(
        "2100-01-01T00:00:00.001Z",
      );
      expect((await row.update("Again"))?.toISOString()).toBe(
        "2100-01-01T00:00:00.002Z",
      );
    });
  }

  test("an upsert moves the stored one", async () => {
    await recorded.expense.insert();
    await recorded.expense.aheadOfClock();
    const [stored] = await db
      .select()
      .from(expenses)
      .where(eq(expenses.id, expenseId));
    const [upserted] = await db
      .insert(expenses)
      .values(stored ?? panic("The expense is gone"))
      .onConflictDoUpdate({
        target: expenses.id,
        set: { description: "Taxi" },
      })
      .returning();
    expect(upserted).toMatchObject({ description: "Taxi" });
    expect(upserted?.updatedAt?.toISOString()).toBe("2100-01-01T00:00:00.001Z");
  });

  test("no writer can set it by hand", () => {
    type EntryWrite = typeof timeEntries.$inferInsert.updatedAt;
    type ExpenseWrite = typeof expenses.$inferInsert.updatedAt;
    type InvoiceWrite = typeof invoices.$inferInsert.updatedAt;
    const byHand = new Date("2026-06-14T00:00:00Z");
    // @ts-expect-error -- the column owns its value
    const entry: EntryWrite = byHand;
    // @ts-expect-error -- the column owns its value
    const expense: ExpenseWrite = byHand;
    // @ts-expect-error -- the column owns its value
    const invoice: InvoiceWrite = byHand;
    // The refusal is the compiler's; at run time all are plain dates.
    expect(entry).toBeInstanceOf(Date);
    expect(expense).toBeInstanceOf(Date);
    expect(invoice).toBeInstanceOf(Date);
  });
});
