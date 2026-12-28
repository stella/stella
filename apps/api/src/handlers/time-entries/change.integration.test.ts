import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  BILLING_STATUS,
  rateEntries,
  rateTables,
  timeEntries,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createTimeEntryHandler } from "@/api/lib/billing/time-entry-insert";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { deleteTimeEntryHandler } from "./delete";
import {
  updateTimeEntryHandler,
  type UpdateTimeEntryHandlerProps,
} from "./update";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

type Entry = typeof timeEntries.$inferInsert;
type EntryId = SafeId<"timeEntry">;

let db: TestDatabase;
let ids: TestIds;
const entryIds: EntryId[] = [];
const rateTableId = createSafeId<"rateTable">();

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
  await db.insert(rateTables).values({
    id: rateTableId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    name: "Current rates",
    currency: "CZK",
    isDefault: true,
  });
  // The rate rises on the very day the seeded entry was worked.
  await db.insert(rateEntries).values(
    [
      {
        hourlyRate: cents(250_000),
        effectiveFrom: "2026-01-01",
        effectiveTo: "2026-06-13",
      },
      { hourlyRate: cents(300_000), effectiveFrom: "2026-06-14" },
    ].map((rate) => ({
      ...rate,
      id: createSafeId<"rateEntry">(),
      workspaceId: ids.wsA1,
      rateTableId,
      userId: ids.userA1,
    })),
  );
});

afterEach(async () => {
  setSystemTime();
  if (entryIds.length > 0) {
    const seeded = entryIds.splice(0);
    await db.delete(auditLogs).where(inArray(auditLogs.resourceId, seeded));
    await db.delete(timeEntries).where(inArray(timeEntries.id, seeded));
  }
});

afterAll(async () => {
  try {
    await db.delete(rateTables).where(eq(rateTables.id, rateTableId));
  } finally {
    await releaseRlsFixture();
  }
});

const NARRATIVE = "Reviewed the lease";

/** An hour of the first member's, at a rate the matter has since replaced. */
const seedEntry = async (overrides: Partial<Omit<Entry, "id">> = {}) => {
  const id = createSafeId<"timeEntry">();
  entryIds.push(id);
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    dateWorked: "2026-06-14",
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(10_000),
    currency: "EUR",
    narrative: NARRATIVE,
    ...overrides,
  });
  return id;
};

const stored = async (id: EntryId) =>
  (await db.query.timeEntries.findFirst({ where: { id: { eq: id } } })) ??
  panic("The time entry is gone");

const auditOf = async (id: EntryId) =>
  await db
    .select({
      action: auditLogs.action,
      changes: auditLogs.changes,
      userId: auditLogs.userId,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, id));

type ActOptions = {
  /** Runs once the call has read the entry, before it writes. */
  meanwhile?: () => Promise<unknown>;
};

/** What the owner of the firm calls the handlers with. */
const ownerContext = ({ meanwhile }: ActOptions = {}) => {
  const scoped = createSafeDb(db, [ids.wsA1], ids.orgA, ids.userAdmin);
  let pending = meanwhile;
  const safeDb = asTestRaw<SafeDb>(
    async (run: Parameters<typeof scoped>[0]) => {
      const answer = await scoped(run);
      const change = pending;
      pending = undefined;
      await change?.();
      return answer;
    },
  );
  return {
    safeDb,
    workspaceId: ids.wsA1,
    actor: { userId: ids.userAdmin, memberRole: sessionMemberRole("owner") },
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userAdmin,
      request: new Request("https://example.test/time-entries"),
      server: null,
    }),
  };
};

const update = async (
  body: UpdateTimeEntryHandlerProps["body"],
  options?: ActOptions,
) =>
  await Result.gen(() =>
    updateTimeEntryHandler({ ...ownerContext(options), body }),
  );

const remove = async (id: EntryId, options?: ActOptions) =>
  await Result.gen(() =>
    deleteTimeEntryHandler({ ...ownerContext(options), body: { id } }),
  );

const refusalOf = <Value, Refusal>(result: Result<Value, Refusal>) =>
  Result.isError(result) ? result.error : null;

const CHANGED = {
  status: 409,
  message: "Time entry changed; reload and try again",
};

/** Everything an edit may set, and everything it derives from what it read. */
type GuardedColumn =
  | Exclude<
      keyof UpdateTimeEntryHandlerProps["body"],
      "id" | "expectedUpdatedAt"
    >
  | "billedMinutes"
  | "currency"
  | "rateAtEntry"
  | "status";

const guardedChanges = () =>
  ({
    activityCode: "A103",
    billable: false,
    billedMinutes: 30,
    currency: "CZK",
    dateWorked: "2026-06-13",
    durationMinutes: 45,
    invoiceNarrative: "Lease review",
    narrative: "Reviewed the lease and its annexes",
    narrativeLanguage: "cs",
    noCharge: true,
    rateAtEntry: cents(12_345),
    status: BILLING_STATUS.APPROVED,
    taskCode: "L310",
    timezoneId: "Europe/Prague",
    workItemId: ids.entityA1,
  }) satisfies { [Column in GuardedColumn]: Entry[Column] };

const GUARDED_COLUMNS = [
  "activityCode",
  "billable",
  "billedMinutes",
  "currency",
  "dateWorked",
  "durationMinutes",
  "invoiceNarrative",
  "narrative",
  "narrativeLanguage",
  "noCharge",
  "rateAtEntry",
  "status",
  "taskCode",
  "timezoneId",
  "workItemId",
] as const satisfies readonly GuardedColumn[];

/** The columns that may be empty, each with a value for a colleague to clear. */
const CLEARED_COLUMNS = [
  "activityCode",
  "invoiceNarrative",
  "narrativeLanguage",
  "taskCode",
  "workItemId",
] as const satisfies readonly GuardedColumn[];

/** Edits an entry a colleague changes while the edit is under way. */
const expectColleagueKept = async (
  id: EntryId,
  change: Partial<typeof timeEntries.$inferSelect>,
) => {
  const before = await stored(id);

  const result = await update(
    { id, narrative: "Drafted the lease" },
    {
      meanwhile: async () =>
        await db.update(timeEntries).set(change).where(eq(timeEntries.id, id)),
    },
  );

  expect(refusalOf(result)).toMatchObject(CHANGED);
  expect(await stored(id)).toEqual({
    ...before,
    ...change,
    updatedAt: expect.any(Date),
  });
  expect(await auditOf(id)).toEqual([]);
};

describe("adding a time entry", () => {
  const work = {
    dateWorked: "2026-06-14",
    durationMinutes: 30,
    narrative: "Called the client",
    billable: false,
  };
  const add = async (
    timezoneId: string,
    workItemId?: ReturnType<typeof createSafeId<"entity">>,
  ) => {
    const { safeDb, workspaceId, actor, recordAuditEvent } = ownerContext();
    return await Result.gen(() =>
      createTimeEntryHandler({
        safeDb,
        workspaceId,
        organizationId: ids.orgA,
        ...actor,
        recordAuditEvent,
        body: { ...work, timezoneId, workItemId },
      }),
    );
  };
  const entriesAndEvents = async () => [
    await db.$count(timeEntries, eq(timeEntries.workspaceId, ids.wsA1)),
    await db.$count(auditLogs, eq(auditLogs.workspaceId, ids.wsA1)),
  ];

  test("a time zone that does not exist is refused, and nothing is stored", async () => {
    setSystemTime(new Date("2026-06-15T10:00:00.000Z"));
    const before = await entriesAndEvents();

    // Named before a work item that is not there either.
    expect(
      refusalOf(await add("Europe/Atlantis", createSafeId<"entity">())),
    ).toMatchObject({
      status: 400,
      message: "Invalid timezone identifier",
    });
    expect(await entriesAndEvents()).toEqual(before);

    // The same work in a real time zone is stored.
    const { id } = (await add("Europe/Prague")).unwrap();
    entryIds.push(id);
    expect(await stored(id)).toMatchObject({
      ...work,
      timezoneId: "Europe/Prague",
    });
  });
});

describe("editing a time entry", () => {
  test("the columns below are all that an edit guards", () => {
    expect<string[]>([...GUARDED_COLUMNS]).toEqual(
      Object.keys(guardedChanges()).toSorted(),
    );
  });

  test.each(GUARDED_COLUMNS)(
    "a colleague's %s, changed while the edit was under way, is kept and the edit refused",
    async (column) => {
      await expectColleagueKept(await seedEntry(), {
        [column]: guardedChanges()[column],
      });
    },
  );

  test.each(CLEARED_COLUMNS)(
    "a colleague's clearing of %s while the edit was under way is kept and the edit refused",
    async (column) => {
      const id = await seedEntry({ [column]: guardedChanges()[column] });
      await expectColleagueKept(id, { [column]: null });
    },
  );

  test("an edit of the time leaves the rate, and its texts out of the audit log", async () => {
    const id = await seedEntry({ invoiceNarrative: "Lease" });
    const neighbourId = await seedEntry();
    const [before, neighbour] = [await stored(id), await stored(neighbourId)];

    const result = await update({
      id,
      billable: true,
      // The day it already has, sent along by a form: no new day to price.
      dateWorked: "2026-06-14",
      timezoneId: "Europe/Prague",
      durationMinutes: 90,
      narrative: "Private strategy",
      invoiceNarrative: "Private invoice text",
    });

    expect(refusalOf(result)).toBeNull();
    expect(await stored(id)).toEqual({
      ...before,
      durationMinutes: 90,
      billedMinutes: 90,
      narrative: "Private strategy",
      invoiceNarrative: "Private invoice text",
      updatedAt: expect.any(Date),
    });
    expect(await stored(neighbourId)).toEqual(neighbour);
    const audit = await auditOf(id);
    expect(audit).toMatchObject([
      {
        userId: ids.userAdmin,
        changes: { durationMinutes: { old: 60, new: 90 } },
      },
    ]);
    const text = JSON.stringify(audit);
    for (const secret of [NARRATIVE, "Lease", "Private"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("an edit that names only the entry changes nothing, once its version is checked", async () => {
    const id = await seedEntry();
    const before = await stored(id);

    const stale = await update({
      id,
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
    });
    const result = await update({
      id,
      expectedUpdatedAt: before.updatedAt?.toISOString() ?? null,
    });

    expect(refusalOf(stale)).toMatchObject({ status: 409 });
    expect(refusalOf(result)).toBeNull();
    expect(await stored(id)).toEqual(before);
    expect(await auditOf(id)).toEqual([]);
  });

  test("another day takes the rate of that day", async () => {
    const id = await seedEntry();

    const result = await update({
      id,
      dateWorked: "2026-06-13",
      timezoneId: "Europe/Prague",
    });

    expect(refusalOf(result)).toBeNull();
    expect(await stored(id)).toMatchObject({
      dateWorked: "2026-06-13",
      timezoneId: "Europe/Prague",
      rateAtEntry: 250_000,
      currency: "CZK",
    });
  });

  test("a day that has begun only in the chosen time zone is accepted there alone", async () => {
    const id = await seedEntry();
    // Half past midnight in Prague, still the day before in UTC.
    setSystemTime(new Date("2026-08-09T22:30:00.000Z"));

    const refused = await update({
      id,
      dateWorked: "2026-08-10",
      timezoneId: "UTC",
    });
    expect(refusalOf(refused)).toMatchObject({ status: 400 });
    expect(await stored(id)).toMatchObject({ dateWorked: "2026-06-14" });

    const accepted = await update({
      id,
      dateWorked: "2026-08-10",
      timezoneId: "Europe/Prague",
    });
    expect(refusalOf(accepted)).toBeNull();
    expect(await stored(id)).toMatchObject({
      dateWorked: "2026-08-10",
      timezoneId: "Europe/Prague",
    });
  });
});

describe("removing a time entry", () => {
  test("a billed entry stays on its invoice", async () => {
    const id = await seedEntry({ status: BILLING_STATUS.BILLED });
    const before = await stored(id);

    const result = await remove(id);

    expect(refusalOf(result)).toMatchObject({
      status: 400,
      message: "Cannot delete a billed entry; revert the invoice first",
    });
    expect(await stored(id)).toEqual(before);
    expect(await auditOf(id)).toEqual([]);
  });

  test("reviewed time is written off once, not deleted", async () => {
    const id = await seedEntry({ status: BILLING_STATUS.APPROVED });
    const neighbourId = await seedEntry({ status: BILLING_STATUS.APPROVED });
    const [before, neighbour] = [await stored(id), await stored(neighbourId)];

    const first = await remove(id);
    const second = await remove(id);

    expect(first).toEqual(Result.ok({ deleted: false }));
    expect(second).toEqual(Result.ok({ deleted: false }));
    expect(await stored(id)).toEqual({
      ...before,
      status: BILLING_STATUS.WRITTEN_OFF,
      updatedAt: expect.any(Date),
    });
    expect(await stored(neighbourId)).toEqual(neighbour);
    expect(await auditOf(id)).toMatchObject([
      { changes: { status: { old: "approved", new: "written_off" } } },
    ]);
  });

  test.each([
    { read: BILLING_STATUS.DRAFT, now: BILLING_STATUS.APPROVED },
    { read: BILLING_STATUS.APPROVED, now: BILLING_STATUS.BILLED },
  ])(
    "an entry read as $read that is $now by then is kept",
    async ({ read, now }) => {
      const id = await seedEntry({ status: read });

      const result = await remove(id, {
        meanwhile: async () =>
          await db
            .update(timeEntries)
            .set({ status: now })
            .where(eq(timeEntries.id, id)),
      });

      expect(refusalOf(result)).toMatchObject(CHANGED);
      expect(await stored(id)).toMatchObject({ status: now });
      expect(await auditOf(id)).toEqual([]);
    },
  );
});
