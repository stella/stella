import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@stll/api-contract/billing";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  chatBrowserSiteGrants,
  chatLimitReminders,
  chatMessages,
  chatThreads,
  chatToolGrants,
  chatTurns,
  desktopPresence,
  organizationSettings,
  rateEntries,
  rateTables,
  timeEntries,
  timeTimerConfirmations,
  timeTimers,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import {
  removeOrganizationMemberInTransaction,
  selectMemberCleanupWorkspaceIds,
} from "@/api/lib/member-assignment-offboarding";
import { cents } from "@/api/lib/money";
import { closeRemovedMemberActiveTimer } from "@/api/lib/time-entry-offboarding";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  connectOwner,
  disconnectOwner,
  ownerDatabaseOf,
} from "@/api/tests/helpers/owner-connection";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: a first run migrates and seeds the shared test database.
setDefaultTimeout(120_000);

const ids = createTestIds();
let db: TestDatabase;

beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  setSystemTime(NOW);
  connectOwner(ownerDatabaseOf(db));
});

afterEach(() => {
  setSystemTime();
  disconnectOwner();
});

const clock = createTestClock();
const STARTED_AT = new Date(clock.now());
const WORKED_MINUTES = 90;
const NOW = new Date(clock.now() + WORKED_MINUTES * 60_000);
const WORKED_ON = STARTED_AT.toISOString().slice(0, 10);

const PERSON_NAME = "Quentin Departing";

/** A person in two organizations, assigned to a matter of their own in the
 *  first: a clock one test leaves running counts in no other test's matter. */
const createPerson = async () => {
  const userId = mintAuthProviderId<"user">();
  const email = `${userId.toLowerCase()}@offboarding.test`;
  await db
    .insert(user)
    .values({ id: userId, name: PERSON_NAME, email, emailVerified: true });
  await db.insert(member).values(
    [ids.orgA, ids.orgB].map((organizationId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member",
      createdAt: STARTED_AT,
    })),
  );
  const matterId = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: matterId,
    organizationId: ids.orgA,
    name: "Offboarding matter",
    reference: matterId,
  });
  // The colleague is who asks later whether a clock still runs on the matter.
  await db.insert(workspaceMembers).values(
    [userId, ids.userA1].map((memberId) => ({
      id: createSafeId<"workspaceMember">(),
      workspaceId: matterId,
      userId: memberId,
    })),
  );
  return { userId, email, matterId };
};

type Person = Awaited<ReturnType<typeof createPerson>>;

const deleteAccount = async ({ email, userId }: Person) => {
  const code = await createConfirmationOtp({
    purpose: "delete-account",
    email,
  });
  if (Result.isError(code)) {
    return panic(code.error.message);
  }
  return await verifyAndDeleteUser(userId, email, code.value);
};

const startTimer = async ({
  description = "Research",
  legacyTimeEntryId = null,
  pausedAfterSeconds,
  organizationId,
  startedAt,
  userId,
  workspaceId,
}: {
  description?: string | null;
  legacyTimeEntryId?: SafeId<"timeEntry"> | null;
  /** Left out, the timer still runs. */
  pausedAfterSeconds?: number;
  organizationId: SafeId<"organization">;
  startedAt: Date;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const id = createSafeId<"timeTimer">();
  await createScopedDb(
    db,
    workspaceId === null ? [] : [workspaceId],
    organizationId,
    userId,
  )(async (tx) => {
    await tx.insert(timeTimers).values({
      id,
      organizationId,
      userId,
      workspaceId,
      description,
      legacyTimeEntryId,
      startedAt,
      ...(pausedAfterSeconds === undefined
        ? { state: "running", lastResumedAt: startedAt }
        : { state: "paused", accumulatedSeconds: pausedAfterSeconds }),
    });
  });
  return id;
};

/** A draft entry that a timer still runs on. */
const startEntryTimer = async (
  { matterId, userId }: Person,
  { dateWorked, startedAt }: { dateWorked: string; startedAt: Date },
) => {
  const entryId = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    id: entryId,
    organizationId: ids.orgA,
    workspaceId: matterId,
    userId,
    activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
    dateWorked,
    timezoneId: "UTC",
    durationMinutes: 0,
    billedMinutes: 0,
    rateAtEntry: cents(0),
    currency: UNPRICED_TIME_ENTRY_CURRENCY,
    billable: false,
    narrative: "Research",
    source: "timer",
    timerStartedAt: startedAt,
  });
  const timerId = await startTimer({
    legacyTimeEntryId: entryId,
    organizationId: ids.orgA,
    startedAt,
    userId,
    workspaceId: matterId,
  });
  return { entryId, timerId };
};

const matterHasRunningTimers = async ({ matterId }: Person) =>
  await createScopedDb(
    db,
    [matterId],
    ids.orgA,
    ids.userA1,
  )(async (tx) => {
    const [row] = await tx
      .select({
        running: sql<boolean>`public.stella_matter_has_running_timers(${matterId}::uuid)`,
      })
      .from(sql`(SELECT 1) AS presence`);
    return row?.running;
  });

const timersOf = async ({ userId }: Person) =>
  await db.select().from(timeTimers).where(eq(timeTimers.userId, userId));

const entriesOf = async ({ userId }: Person) =>
  await db.select().from(timeEntries).where(eq(timeEntries.userId, userId));

/** What a timer of `WORKED_MINUTES` without a rate leaves. */
const DRAFT = {
  status: "draft",
  source: "timer",
  dateWorked: WORKED_ON,
  durationMinutes: WORKED_MINUTES,
  narrative: "Research",
  billable: false,
  rateAtEntry: 0,
  invoiceId: null,
};

const removeMember = async ({ userId }: Person) => {
  const [membership] = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, ids.orgA)));
  if (!membership) {
    return panic("The person is not a member");
  }
  return await Result.tryPromise(
    async () =>
      await db.transaction(
        async (tx) =>
          await removeOrganizationMemberInTransaction(testTransaction(tx), {
            organizationId: ids.orgA,
            memberId: membership.id,
            userId,
            actor: { type: "user", userId: ids.userA1 },
          }),
      ),
  );
};

/** Both ways out of the organization. */
const DEPARTURES = [
  ["an account deletion", deleteAccount],
  ["a member removal", removeMember],
] as const;

type OrganizationBilling = Pick<
  typeof organizationSettings.$inferSelect,
  "invoiceLanguage" | "timeLockedThroughMonth"
>;

const withBilling = async (
  billing: Partial<OrganizationBilling>,
  run: () => Promise<void>,
) => {
  const set = async (values: Partial<OrganizationBilling>) =>
    await db
      .update(organizationSettings)
      .set(values)
      .where(eq(organizationSettings.organizationId, ids.orgA));
  await set(billing);
  try {
    await run();
  } finally {
    await set({ invoiceLanguage: null, timeLockedThroughMonth: null });
  }
};

describe.each(DEPARTURES)("timers after %s", (_name, depart) => {
  test("a paused one keeps its matter, rate and approver, without access to the matter", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: 45 * 60,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });
    await db
      .update(workspaces)
      .set({ leadUserId: ids.userA1 })
      .where(eq(workspaces.id, person.matterId));
    await db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, person.matterId),
          eq(workspaceMembers.userId, person.userId),
        ),
      );
    const rateTableId = createSafeId<"rateTable">();
    await db.insert(rateTables).values({
      id: rateTableId,
      organizationId: ids.orgA,
      name: "Matter rates",
      scope: "matter",
      workspaceId: person.matterId,
      currency: "EUR",
      isDefault: true,
    });
    await db.insert(rateEntries).values({
      id: createSafeId<"rateEntry">(),
      workspaceId: person.matterId,
      rateTableId,
      userId: person.userId,
      hourlyRate: cents(12_000),
      effectiveFrom: "2020-01-01",
    });

    expect(Result.isOk(await depart(person))).toBe(true);

    expect(await timersOf(person)).toEqual([]);
    const entries = await entriesOf(person);
    expect(entries).toEqual([
      expect.objectContaining({
        ...DRAFT,
        approverUserId: ids.userA1,
        billable: true,
        currency: "EUR",
        durationMinutes: 45,
        rateAtEntry: 12_000,
        workspaceId: person.matterId,
      }),
    ]);
    // The colleague of the matter reads it.
    const seen = await createScopedDb(
      db,
      [person.matterId],
      ids.orgA,
      ids.userA1,
    )(
      async (tx) =>
        await tx
          .select({ id: timeEntries.id })
          .from(timeEntries)
          .where(eq(timeEntries.userId, person.userId)),
    );
    expect(seen).toEqual(entries.map(({ id }) => ({ id })));
  });

  test("one from a locked month stands on the first open day and names its own", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: 45 * 60,
      startedAt: new Date("2026-01-15T10:00:00.000Z"),
      userId: person.userId,
      workspaceId: person.matterId,
    });

    await withBilling(
      { invoiceLanguage: "cs", timeLockedThroughMonth: "2026-01-31" },
      async () => {
        expect(Result.isOk(await depart(person))).toBe(true);
      },
    );

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({
        ...DRAFT,
        dateWorked: "2026-02-01",
        durationMinutes: 45,
        narrative: "Research\nDatum práce: 15. ledna 2026 (uzamčený měsíc)",
      }),
    ]);
  });

  test("one without a text says so in the organization's language", async () => {
    const person = await createPerson();
    await startTimer({
      description: "  ",
      organizationId: ids.orgA,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });

    await withBilling({ invoiceLanguage: "de" }, async () => {
      expect(Result.isOk(await depart(person))).toBe(true);
    });

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({ ...DRAFT, narrative: "Erfasste Zeit" }),
    ]);
  });
});

test("the time of a matter's lead waits for the owners once the lead has left", async () => {
  const person = await createPerson();
  await db
    .update(workspaces)
    .set({ leadUserId: person.userId })
    .where(eq(workspaces.id, person.matterId));
  await startTimer({
    organizationId: ids.orgA,
    startedAt: STARTED_AT,
    userId: person.userId,
    workspaceId: person.matterId,
  });

  expect(Result.isOk(await removeMember(person))).toBe(true);

  expect(await entriesOf(person)).toEqual([
    expect.objectContaining({ ...DRAFT, approverUserId: null }),
  ]);
});

test("a second departure writes no second entry", async () => {
  const person = await createPerson();
  await startTimer({
    organizationId: ids.orgA,
    startedAt: STARTED_AT,
    userId: person.userId,
    workspaceId: person.matterId,
  });
  const close = async () =>
    await db.transaction(
      async (tx) =>
        await closeRemovedMemberActiveTimer({
          organizationId: ids.orgA,
          tx: testTransaction(tx),
          userId: person.userId,
        }),
    );

  expect(Result.isOk(await close())).toBe(true);
  expect(Result.isOk(await close())).toBe(true);

  expect(await entriesOf(person)).toHaveLength(1);
});

test("a departure locks the matters of all timers", async () => {
  const person = await createPerson();
  await startTimer({
    organizationId: ids.orgA,
    pausedAfterSeconds: 60,
    startedAt: STARTED_AT,
    userId: person.userId,
    workspaceId: person.matterId,
  });
  await db
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.userId, person.userId));

  const { userId } = person;
  for (const scope of [{}, { organizationId: ids.orgA }]) {
    expect(
      await db.transaction(
        async (tx) =>
          await selectMemberCleanupWorkspaceIds({
            tx: testTransaction(tx),
            userId,
            ...scope,
          }),
      ),
    ).toEqual([person.matterId]);
  }
});

describe("account deletion ends what member removal ends", () => {
  test("turns the timers of every organization into draft entries", async () => {
    const person = await createPerson();
    const timerIds = [
      await startTimer({
        organizationId: ids.orgA,
        startedAt: STARTED_AT,
        userId: person.userId,
        workspaceId: person.matterId,
      }),
      await startTimer({
        organizationId: ids.orgB,
        startedAt: STARTED_AT,
        userId: person.userId,
        workspaceId: null,
      }),
    ];
    expect(await matterHasRunningTimers(person)).toBe(true);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await timersOf(person)).toEqual([]);
    // A clock that no one can stop would keep the matter from being archived.
    expect(await matterHasRunningTimers(person)).toBe(false);
    const entries = await entriesOf(person);
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual(
      expect.objectContaining({
        ...DRAFT,
        organizationId: ids.orgA,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
        workspaceId: person.matterId,
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        ...DRAFT,
        organizationId: ids.orgB,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
        workspaceId: null,
        billedMinutes: 0,
      }),
    );
    const receipts = await db
      .select({
        timerId: timeTimerConfirmations.timerId,
        entryId: timeTimerConfirmations.timeEntryId,
      })
      .from(timeTimerConfirmations)
      .where(eq(timeTimerConfirmations.userId, person.userId));
    expect(new Set(receipts.map(({ timerId }) => timerId))).toEqual(
      new Set(timerIds),
    );
    expect(new Set(receipts.map(({ entryId }) => entryId))).toEqual(
      new Set(entries.map(({ id }) => id)),
    );
  });

  test("writes no name or address of the person into the entry or its audit", async () => {
    const person = await createPerson();
    const timerId = await startTimer({
      organizationId: ids.orgA,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    const entries = await entriesOf(person);
    const events = await db
      .select()
      .from(auditLogs)
      .where(
        inArray(auditLogs.resourceId, [
          timerId,
          ...entries.map(({ id }) => id),
        ]),
      );
    expect(events.map(({ action }) => action).toSorted()).toEqual([
      "create",
      "delete",
    ]);
    const written = JSON.stringify([entries, events]).toLowerCase();
    expect(written).toContain("research");
    expect(written).not.toContain(PERSON_NAME.toLowerCase());
    expect(written).not.toContain(person.email.toLowerCase());
    const [account] = await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, person.userId));
    expect(account).toEqual({ name: "Deleted account" });
  });

  test("ends an entry's timer into the same draft entry", async () => {
    const person = await createPerson();
    const { entryId, timerId } = await startEntryTimer(person, {
      dateWorked: WORKED_ON,
      startedAt: STARTED_AT,
    });

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    const [entry] = await db
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.id, entryId));
    expect(entry).toMatchObject({
      status: "draft",
      userId: person.userId,
      workspaceId: person.matterId,
      timerStartedAt: null,
    });
    expect(entry?.timerStoppedAt).toBeInstanceOf(Date);
    expect(entry?.durationMinutes).toBe(WORKED_MINUTES);
    const [timer] = await db
      .select({ state: timeTimers.state })
      .from(timeTimers)
      .where(eq(timeTimers.id, timerId));
    expect(timer?.state).toBe("paused");
    const events = await db
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.resourceId, entryId),
        ),
      );
    expect(events).toEqual([
      { metadata: expect.objectContaining({ cause: "account_deleted" }) },
    ]);
  });

  test("pauses a timer whose entry is in a locked month and leaves the entry as it is", async () => {
    const person = await createPerson();
    const { entryId, timerId } = await startEntryTimer(person, {
      dateWorked: "2026-01-15",
      startedAt: STARTED_AT,
    });
    const readEntry = async () =>
      await db.select().from(timeEntries).where(eq(timeEntries.id, entryId));
    const before = await readEntry();
    expect(before).toHaveLength(1);
    await db
      .update(organizationSettings)
      .set({ timeLockedThroughMonth: "2026-01-31" })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    try {
      expect(Result.isOk(await deleteAccount(person))).toBe(true);
    } finally {
      await db
        .update(organizationSettings)
        .set({ timeLockedThroughMonth: null })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    }

    expect(await readEntry()).toEqual(before);
    expect(
      await db
        .select({
          state: timeTimers.state,
          seconds: timeTimers.accumulatedSeconds,
          entryId: timeTimers.legacyTimeEntryId,
        })
        .from(timeTimers)
        .where(eq(timeTimers.id, timerId)),
    ).toEqual([{ state: "paused", seconds: WORKED_MINUTES * 60, entryId }]);
    const events = await db
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.resourceId, timerId),
        ),
      );
    expect(events).toContainEqual({
      metadata: expect.objectContaining({
        cause: "account_deleted",
        reason: "time_period_locked",
        timeEntryId: entryId,
      }),
    });
  });

  test("removing a member still waits for the month to be unlocked", async () => {
    const person = await createPerson();
    await startEntryTimer(person, {
      dateWorked: "2026-01-15",
      startedAt: STARTED_AT,
    });
    await db
      .update(organizationSettings)
      .set({ timeLockedThroughMonth: "2026-01-31" })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    try {
      const closed = await db.transaction(
        async (tx) =>
          await closeRemovedMemberActiveTimer({
            organizationId: ids.orgA,
            tx: testTransaction(tx),
            userId: person.userId,
          }),
      );
      expect(Result.isError(closed) ? closed.error.body : null).toMatchObject({
        error: "time_period_locked",
      });
    } finally {
      await db
        .update(organizationSettings)
        .set({ timeLockedThroughMonth: null })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    }
  });

  test("clears the person's presence, approvals and reminders and no one else's", async () => {
    const person = await createPerson();
    const colleague = await createPerson();
    for (const { userId } of [person, colleague]) {
      const threadId = createSafeId<"chatThread">();
      const turnId = createSafeId<"chatTurn">();
      // The reminder is in the colleague's own thread, which stays.
      await db.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: colleague.userId,
        title: "Shared research",
      });
      const userMessageId = createSafeId<"chatMessage">();
      await db.insert(chatMessages).values({
        id: userMessageId,
        threadId,
        userId,
        role: "user",
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: "Hello" }],
        }),
      });
      await db.insert(chatTurns).values({
        id: turnId,
        organizationId: ids.orgA,
        threadId,
        userId,
        userMessageId,
        status: "running",
        executionId: Bun.randomUUIDv7(),
        leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      await db.insert(chatLimitReminders).values({
        threadId,
        turnId,
        organizationId: ids.orgA,
        userId,
        remindAt: NOW,
      });
      for (const organizationId of [ids.orgA, ids.orgB]) {
        await db.insert(desktopPresence).values({
          userId,
          organizationId,
          desktopId: Bun.randomUUIDv7(),
          version: "1.0.0",
          protocol: 1,
        });
        await db.insert(chatToolGrants).values({
          id: createSafeId<"chatToolGrant">(),
          organizationId,
          userId,
          scope: "always",
          toolName: "create-task",
        });
        await db.insert(chatBrowserSiteGrants).values({
          id: createSafeId<"chatBrowserSiteGrant">(),
          organizationId,
          userId,
          origin: "https://example.test",
        });
      }
    }
    const rows = async (userId: SafeId<"user">) => ({
      browserSiteGrants: await db.$count(
        chatBrowserSiteGrants,
        eq(chatBrowserSiteGrants.userId, userId),
      ),
      limitReminders: await db.$count(
        chatLimitReminders,
        eq(chatLimitReminders.userId, userId),
      ),
      presence: await db.$count(
        desktopPresence,
        eq(desktopPresence.userId, userId),
      ),
      toolGrants: await db.$count(
        chatToolGrants,
        eq(chatToolGrants.userId, userId),
      ),
    });
    const owned = {
      browserSiteGrants: 2,
      limitReminders: 1,
      presence: 2,
      toolGrants: 2,
    };
    expect(await rows(person.userId)).toEqual(owned);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await rows(person.userId)).toEqual({
      browserSiteGrants: 0,
      limitReminders: 0,
      presence: 0,
      toolGrants: 0,
    });
    expect(await rows(colleague.userId)).toEqual(owned);
  });
});
