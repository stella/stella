import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";

import type { SafeDb } from "@/api/db/safe-db";
import { auditLogs, organizationSettings, timeEntries } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { deleteTimeEntryHandler } from "@/api/handlers/time-entries/delete";
import {
  updateTimeEntryHandler,
  type UpdateTimeEntryHandlerProps,
} from "@/api/handlers/time-entries/update";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createTimeEntryHandler } from "@/api/lib/billing/time-entry-insert";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();

const POLICY = {
  timeMinimumUnitMinutes: 6,
  timeEditWindowDays: 90,
  timeLockedThroughMonth: null,
  timeNarrativeRequired: true,
} satisfies Partial<typeof organizationSettings.$inferInsert>;

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const setPolicy = async (
  policy: Partial<typeof organizationSettings.$inferInsert>,
) => {
  await database
    .update(organizationSettings)
    .set({ ...POLICY, ...policy })
    .where(eq(organizationSettings.organizationId, ids.orgA));
};

beforeEach(async () => {
  setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
  await setPolicy({});
});

afterEach(() => setSystemTime());

/** Seven minutes of the member's own, worked on the last day of August. */
const newEntry = async (
  overrides: Partial<Omit<typeof timeEntries.$inferInsert, "id">> = {},
) => {
  const id = createSafeId<"timeEntry">();
  await database.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    dateWorked: "2026-08-31",
    timezoneId: "UTC",
    durationMinutes: 7,
    billedMinutes: 12,
    narrative: "Original work",
    billable: false,
    rateAtEntry: cents(0),
    currency: "XXX",
    ...overrides,
  });
  return id;
};

const stored = async (id: SafeId<"timeEntry">) =>
  await database.query.timeEntries.findFirst({ where: { id: { eq: id } } });

const historyOf = async (id: SafeId<"timeEntry">) =>
  await database
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, id));

type Asker = "member" | "owner";

const contextOf = (asker: Asker) => {
  const userId = asker === "owner" ? ids.userAdmin : ids.userA1;
  return {
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(database, [ids.wsA1], ids.orgA, userId),
    ),
    workspaceId: ids.wsA1,
    actor: { userId, memberRole: sessionMemberRole(asker) },
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId,
      request: new Request("https://api.example.test/v1/time-entries"),
      server: null,
    }),
  };
};

const edit = async (asker: Asker, body: UpdateTimeEntryHandlerProps["body"]) =>
  await Result.gen(() => updateTimeEntryHandler({ ...contextOf(asker), body }));

const remove = async (asker: Asker, id: SafeId<"timeEntry">) =>
  await Result.gen(() =>
    deleteTimeEntryHandler({ ...contextOf(asker), body: { id } }),
  );

const add = async (work: { narrative: string; billable: boolean }) => {
  const { actor, ...context } = contextOf("member");
  return await Result.gen(() =>
    createTimeEntryHandler({
      ...context,
      ...actor,
      organizationId: ids.orgA,
      body: {
        dateWorked: "2026-09-01",
        timezoneId: "UTC",
        durationMinutes: 7,
        ...work,
      },
    }),
  );
};

const refusalOf = <Value, Refusal>(result: Result<Value, Refusal>) =>
  Result.isError(result) ? result.error : null;

const entriesOfMatter = async () =>
  await database.$count(timeEntries, eq(timeEntries.workspaceId, ids.wsA1));

describe("adding time", () => {
  test("work without a rate is stored unpriced, and refused once it is billable", async () => {
    const before = await entriesOfMatter();

    expect(
      refusalOf(await add({ narrative: "Work", billable: true })),
    ).toMatchObject({ status: 400, code: TIME_ENTRY_RATE_REQUIRED_CODE });
    expect(await entriesOfMatter()).toBe(before);

    const { id } = (await add({ narrative: "Work", billable: false })).unwrap();
    expect(await stored(id)).toMatchObject({
      billable: false,
      rateAtEntry: 0,
      currency: "XXX",
    });
  });

  test("a blank narrative is refused only where the firm requires one", async () => {
    const before = await entriesOfMatter();
    const blank = { narrative: " ", billable: false };

    expect(refusalOf(await add(blank))).toMatchObject({
      status: 400,
      code: "narrative_required",
    });
    expect(await entriesOfMatter()).toBe(before);

    await setPolicy({ timeNarrativeRequired: false });
    const { id } = (await add(blank)).unwrap();
    expect(await stored(id)).toMatchObject({ narrative: " " });
  });
});

describe("changing time already recorded", () => {
  test("an entry without a rate cannot be made billable", async () => {
    const id = await newEntry();
    const before = await stored(id);

    expect(
      refusalOf(await edit("member", { id, billable: true })),
    ).toMatchObject({ status: 400, code: TIME_ENTRY_RATE_REQUIRED_CODE });
    expect(await stored(id)).toEqual(before);
  });

  const CHANGES = [
    {
      change: "edited",
      refusal: async (asker: Asker, id: SafeId<"timeEntry">) =>
        refusalOf(await edit(asker, { id, durationMinutes: 10 })),
      minutesLeft: 10,
    },
    {
      change: "deleted",
      refusal: async (asker: Asker, id: SafeId<"timeEntry">) =>
        refusalOf(await remove(asker, id)),
      minutesLeft: undefined,
    },
  ];

  test.each(CHANGES)(
    "the last day of a locked month cannot be $change, not even by an owner",
    async ({ refusal, minutesLeft }) => {
      await setPolicy({ timeLockedThroughMonth: "2026-08-31" });
      const id = await newEntry();
      const before = await stored(id);

      expect(await refusal("owner", id)).toMatchObject({
        status: 400,
        code: "time_period_locked",
      });
      expect(await stored(id)).toEqual(before);
      expect(await historyOf(id)).toEqual([]);

      // The first day after the lock is open.
      const open = await newEntry({ dateWorked: "2026-09-01" });
      expect(await refusal("owner", open)).toBeNull();
      expect((await stored(open))?.durationMinutes).toBe(minutesLeft);
      expect(await historyOf(open)).toHaveLength(1);
    },
  );

  test.each(CHANGES)(
    "an entry older than the edit window can be $change by an owner, not by a member",
    async ({ refusal, minutesLeft }) => {
      await setPolicy({ timeEditWindowDays: 1 });
      const id = await newEntry({ dateWorked: "2026-08-30" });
      const before = await stored(id);

      expect(await refusal("member", id)).toMatchObject({
        status: 400,
        code: "outside_edit_window",
      });
      expect(await stored(id)).toEqual(before);
      expect(await historyOf(id)).toEqual([]);
      expect(await refusal("owner", id)).toBeNull();
      expect((await stored(id))?.durationMinutes).toBe(minutesLeft);

      // The oldest day of the window is still the member's to change.
      const recent = await newEntry({ dateWorked: "2026-08-31" });
      expect(await refusal("member", recent)).toBeNull();
      expect((await stored(recent))?.durationMinutes).toBe(minutesLeft);
      expect(await historyOf(recent)).toHaveLength(1);
    },
  );

  test("the edit window is counted in the entry's own time zone, not in a new one", async () => {
    // Already September in Tokyo, still August in Los Angeles.
    setSystemTime(new Date("2026-08-31T23:30:00.000Z"));
    await setPolicy({ timeEditWindowDays: 0 });
    const id = await newEntry({ timezoneId: "Asia/Tokyo" });
    const before = await stored(id);

    expect(
      refusalOf(
        await edit("member", { id, timezoneId: "America/Los_Angeles" }),
      ),
    ).toMatchObject({ status: 400, code: "outside_edit_window" });
    expect(await stored(id)).toEqual(before);
  });

  test("a new duration is billed in the firm's own unit", async () => {
    await setPolicy({ timeMinimumUnitMinutes: 15 });
    const id = await newEntry();

    expect(
      refusalOf(await edit("member", { id, durationMinutes: 16 })),
    ).toBeNull();

    const entry = (await stored(id)) ?? panic("The time entry is gone");
    expect(entry).toMatchObject({ durationMinutes: 16, billedMinutes: 30 });
  });
});
