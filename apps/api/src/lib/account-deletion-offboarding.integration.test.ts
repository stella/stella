import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  MEMBER_REMOVAL_BUSY_CODE,
  TIME_ENTRY_ACTIVITY_GROUP,
} from "@stll/api-contract";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@stll/api-contract/billing";
import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";
import { TASK_STATUS } from "@stll/api-contract/entity-options";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import {
  accountDeletionRequests,
  auditLogs,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatLimitReminders,
  chatMessages,
  chatQueuedMessages,
  chatThreadReaderStates,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
  desktopPresence,
  entities,
  entityVersions,
  fields,
  legalHolds,
  organizationSettings,
  pdfSigningSessions,
  properties,
  rateEntries,
  rateTables,
  taskAssignees,
  timeEntries,
  timeTimerConfirmations,
  timeTimers,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import approveTimeEntries from "@/api/handlers/time-entries/approval-queue/approve";
import listApprovalQueue from "@/api/handlers/time-entries/approval-queue/list";
import readTimeEntries from "@/api/handlers/time-entries/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { lockDepartingTimePolicies } from "@/api/lib/db/aggregate-lock";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { createFileKey } from "@/api/lib/file-key";
import {
  removeOrganizationMemberInTransaction,
  selectMemberCleanupWorkspaceIds,
} from "@/api/lib/member-assignment-offboarding";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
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
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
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
const testState = createTestState({ file: import.meta.path, config: env });

testState.beforeAll(async () => {
  // The approval queue answers only where time billing is on.
  testState.setConfig("FEATURE_TIME_BILLING", true);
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

/** The timers' part of a removal, with the policy it takes before them. */
const closeTimersOf = async (tx: Transaction, userId: SafeId<"user">) => {
  await lockDepartingTimePolicies({
    tx,
    organizationIds: [ids.orgA],
    wait: "block",
  });
  return await closeRemovedMemberActiveTimer({
    organizationId: ids.orgA,
    tx,
    userId,
  });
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
const SUBMITTED = {
  status: "submitted",
  source: "timer",
  dateWorked: WORKED_ON,
  durationMinutes: WORKED_MINUTES,
  narrative: "Research",
  billable: false,
  rateAtEntry: 0,
  invoiceId: null,
};

const requestOf = async (
  actor: SafeId<"user">,
  matterIds: SafeId<"workspace">[],
) => {
  const [membership] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, actor), eq(member.organizationId, ids.orgA)));
  const request = new Request(
    "https://example.test/time-entries/approval-queue",
  );
  const recorder = (workspaceId: SafeId<"workspace"> | null) =>
    createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId,
      userId: actor,
      request,
      server: null,
    });
  return withTimeBillingEnrolment({
    request,
    route: "/v1/time-entries/approval-queue" satisfies ApiRoutePath,
    session: { activeOrganizationId: ids.orgA },
    user: { id: actor },
    memberRole: sessionMemberRole(
      membership?.role === "owner" ? "owner" : "member",
    ),
    safeDb: createSafeDb(db, matterIds, ids.orgA, actor),
    recordAuditEvent: recorder(null),
    createAuditRecorder: (options?: {
      workspaceId?: SafeId<"workspace"> | null;
    }) => recorder(options?.workspaceId ?? null),
  });
};

/** The person's entries in the approver's queue, as the whole queue lists them. */
const queueOf = async (
  approver: SafeId<"user">,
  person: Person,
  query: Parameters<typeof listApprovalQueue.handler>[0]["query"] = {},
) => {
  const listed = await listApprovalQueue.handler(
    asTestRaw<Parameters<typeof listApprovalQueue.handler>[0]>({
      ...(await requestOf(approver, [person.matterId])),
      query,
    }),
  );
  return "items" in listed
    ? listed.items
        .filter(({ userId }) => userId === person.userId)
        .map(({ id }) => id)
    : panic("The queue did not answer");
};

/** Approves what the approver's queue shows of the person's time. */
const approveTimeOf = async (approver: SafeId<"user">, person: Person) => {
  const shown = await queueOf(approver, person);
  if (shown.length > 0) {
    await approveTimeEntries.handler(
      asTestRaw<Parameters<typeof approveTimeEntries.handler>[0]>({
        ...(await requestOf(approver, [person.matterId])),
        body: { ids: shown },
      }),
    );
  }
  return shown;
};

/** The colleague sees none of the person's time; an owner sees and approves it. */
const expectOwnersDecide = async (person: Person) => {
  expect(await approveTimeOf(ids.userA1, person)).toEqual([]);
  const entries = await entriesOf(person);
  // The queue can still be narrowed to the person who left.
  expect(
    (
      await queueOf(ids.userAdmin, person, { member: person.userId })
    ).toSorted(),
  ).toEqual(entries.map(({ id }) => id).toSorted());
  expect((await approveTimeOf(ids.userAdmin, person)).toSorted()).toEqual(
    entries.map(({ id }) => id).toSorted(),
  );
  for (const entry of await entriesOf(person)) {
    expect(entry).toMatchObject({
      status: "approved",
      approvedByUserId: ids.userAdmin,
    });
  }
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
  [
    "an account deletion",
    async (person: Person) => Result.isOk(await deleteAccount(person)),
  ],
  [
    "a member removal",
    async (person: Person) => Result.isOk(await removeMember(person)),
  ],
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

    expect(await depart(person)).toBe(true);

    expect(await timersOf(person)).toEqual([]);
    const entries = await entriesOf(person);
    expect(entries).toEqual([
      expect.objectContaining({
        ...SUBMITTED,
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
    // Nobody can submit it any more, and the lead decides it as it stands.
    expect(await approveTimeOf(ids.userA1, person)).toEqual(
      entries.map(({ id }) => id),
    );
    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({
        status: "approved",
        approvedByUserId: ids.userA1,
      }),
    ]);
  });

  test("one from a locked month stands on the first open day and names its own", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: 45 * 60,
      startedAt: new Date("2025-12-15T10:00:00.000Z"),
      userId: person.userId,
      workspaceId: person.matterId,
    });

    await withBilling(
      { invoiceLanguage: "cs", timeLockedThroughMonth: "2025-12-31" },
      async () => {
        expect(await depart(person)).toBe(true);

        expect(await entriesOf(person)).toEqual([
          expect.objectContaining({
            ...SUBMITTED,
            dateWorked: "2026-01-01",
            durationMinutes: 45,
            narrative: "Research\nDatum práce: 15. prosince 2025",
          }),
        ]);
        await expectOwnersDecide(person);
      },
    );
  });

  test("its date is written day first in English, as on the invoice", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: 45 * 60,
      startedAt: new Date("2025-12-15T10:00:00.000Z"),
      userId: person.userId,
      workspaceId: person.matterId,
    });

    await withBilling(
      { invoiceLanguage: "en", timeLockedThroughMonth: "2025-12-31" },
      async () => {
        expect(await depart(person)).toBe(true);
      },
    );

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({
        narrative: "Research\nDate worked: 15 December 2025",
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
      expect(await depart(person)).toBe(true);
    });

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({ ...SUBMITTED, narrative: "Erfasste Zeit" }),
    ]);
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

    expect(await depart(person)).toBe(true);

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({ ...SUBMITTED, approverUserId: null }),
    ]);
    await expectOwnersDecide(person);
  });

  test("internal time waits for the owners", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: null,
    });

    expect(await depart(person)).toBe(true);

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({
        ...SUBMITTED,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
        workspaceId: null,
      }),
    ]);
    await expectOwnersDecide(person);
  });

  test("a time zone that does not exist leaves an entry the owners can decide", async () => {
    const person = await createPerson();
    await db
      .update(user)
      .set({ timezoneId: "Nowhere/Unknown" })
      .where(eq(user.id, person.userId));
    await startTimer({
      organizationId: ids.orgA,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });

    expect(await depart(person)).toBe(true);

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining({ ...SUBMITTED, timezoneId: "UTC" }),
    ]);
    await expectOwnersDecide(person);
  });

  test("a paused one of a matter under a legal hold still becomes an entry the owners can decide", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: WORKED_MINUTES * 60,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });
    const holdId = createSafeId<"legalHold">();
    await db.insert(legalHolds).values({
      id: holdId,
      organizationId: ids.orgA,
      scopeType: "matter",
      workspaceId: person.matterId,
      reason: "Preserve matter evidence",
      placedBy: ids.userAdmin,
    });

    expect(await depart(person)).toBe(true);

    expect(await timersOf(person)).toEqual([]);
    expect(await entriesOf(person)).toEqual([
      expect.objectContaining(SUBMITTED),
    ]);
    await expectOwnersDecide(person);
    await db.delete(legalHolds).where(eq(legalHolds.id, holdId));
  });

  test("a paused one of an archived matter still becomes an entry the owners can decide", async () => {
    const person = await createPerson();
    await startTimer({
      organizationId: ids.orgA,
      pausedAfterSeconds: WORKED_MINUTES * 60,
      startedAt: STARTED_AT,
      userId: person.userId,
      workspaceId: person.matterId,
    });
    await db
      .update(workspaces)
      .set({ status: "archived" })
      .where(eq(workspaces.id, person.matterId));

    expect(await depart(person)).toBe(true);

    expect(await entriesOf(person)).toEqual([
      expect.objectContaining(SUBMITTED),
    ]);
    await expectOwnersDecide(person);
  });
});

test("a matter's time can be listed for a person who left, and for no unknown person", async () => {
  const person = await createPerson();
  await startTimer({
    organizationId: ids.orgA,
    startedAt: STARTED_AT,
    userId: person.userId,
    workspaceId: person.matterId,
  });
  expect(Result.isOk(await removeMember(person))).toBe(true);
  const listFor = async (userId: SafeId<"user">) =>
    await readTimeEntries.handler(
      asTestRaw<Parameters<typeof readTimeEntries.handler>[0]>({
        ...(await requestOf(ids.userAdmin, [person.matterId])),
        workspaceId: person.matterId,
        query: { userId },
      }),
    );

  expect(await listFor(person.userId)).toMatchObject({
    items: (await entriesOf(person)).map(({ id }) => ({ id })),
  });
  expect(await listFor(mintAuthProviderId<"user">())).toMatchObject({
    code: 404,
  });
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
      async (tx) => await closeTimersOf(testTransaction(tx), person.userId),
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

/** A document in the person's matter, with one stored file, both theirs. */
const createDocument = async ({ matterId, userId }: Person) => {
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fileId = Bun.randomUUIDv7();
  await db.insert(entities).values({
    id: entityId,
    workspaceId: matterId,
    kind: "document",
    name: "Lease",
    createdBy: userId,
    lastEditedBy: userId,
  });
  await db.insert(entityVersions).values({
    id: versionId,
    entityId,
    versionNumber: 1,
    workspaceId: matterId,
    createdBy: userId,
  });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await db.insert(properties).values({
    id: propertyId,
    workspaceId: matterId,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await db.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId: matterId,
    propertyId,
    entityVersionId: versionId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 1,
      encrypted: false,
      sha256Hex: "0".repeat(64),
      pdfFileId: null,
    },
  });
  return {
    entityId,
    propertyId,
    versionId,
    key: createFileKey({
      organizationId: ids.orgA,
      workspaceId: matterId,
      fileId,
      mimeType: DOCX_MIME_TYPE,
    }),
  };
};

/** The document as stored: its row, its versions and their fields. */
const storedDocument = async ({
  entityId,
  versionId,
}: Awaited<ReturnType<typeof createDocument>>) => ({
  entity: await db.select().from(entities).where(eq(entities.id, entityId)),
  fields: await db
    .select()
    .from(fields)
    .where(eq(fields.entityVersionId, versionId)),
  versions: await db
    .select()
    .from(entityVersions)
    .where(eq(entityVersions.entityId, entityId)),
});

/** The stored files the person's deletion erases. */
const erasedKeysOf = async ({ userId }: Person) => {
  const requests = await db
    .select({ cleanup: accountDeletionRequests.storageCleanup })
    .from(accountDeletionRequests)
    .where(eq(accountDeletionRequests.userId, userId));
  expect(requests).toHaveLength(1);
  return requests.flatMap(({ cleanup }) => cleanup.s3Keys);
};

describe("account deletion and the person's work", () => {
  test("keeps a matter's documents and finished tasks under the deleted account", async () => {
    const person = await createPerson();
    const document = await createDocument(person);
    const taskId = createSafeId<"entity">();
    await db.insert(entities).values({
      id: taskId,
      workspaceId: person.matterId,
      kind: "task",
      name: "Finished work",
      status: TASK_STATUS.DONE,
    });
    await db.insert(taskAssignees).values({
      entityId: taskId,
      workspaceId: person.matterId,
      userId: person.userId,
      role: "assignee",
    });
    const before = await storedDocument(document);
    expect(before.fields).toHaveLength(1);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await storedDocument(document)).toEqual(before);
    expect(
      await db
        .select({ author: user.name })
        .from(entities)
        .innerJoin(user, eq(user.id, entities.createdBy))
        .where(eq(entities.id, document.entityId)),
    ).toEqual([{ author: "Deleted account" }]);
    expect(
      await db
        .select({ assignee: user.name })
        .from(taskAssignees)
        .innerJoin(user, eq(user.id, taskAssignees.userId))
        .where(eq(taskAssignees.entityId, taskId)),
    ).toEqual([{ assignee: "Deleted account" }]);
    expect(await erasedKeysOf(person)).not.toContain(document.key);
  });

  test("keeps the person's time entries as they are, with their amounts", async () => {
    const person = await createPerson();
    await db.insert(timeEntries).values(
      (["draft", "submitted", "approved"] as const).map((status) => ({
        id: createSafeId<"timeEntry">(),
        organizationId: ids.orgA,
        workspaceId: person.matterId,
        userId: person.userId,
        dateWorked: WORKED_ON,
        timezoneId: "UTC",
        durationMinutes: 90,
        billedMinutes: 90,
        rateAtEntry: cents(12_500),
        currency: "EUR",
        narrative: `Reviewed the file (${status})`,
        status,
        ...(status === "approved" && {
          approvedByUserId: ids.userA1,
          approvedAt: STARTED_AT,
        }),
      })),
    );
    const stored = async () =>
      await db
        .select({ entry: timeEntries, person: user.name })
        .from(timeEntries)
        .innerJoin(user, eq(user.id, timeEntries.userId))
        .where(eq(timeEntries.workspaceId, person.matterId))
        .orderBy(timeEntries.id);
    const before = await stored();
    expect(before.map((row) => row.person)).toEqual([
      PERSON_NAME,
      PERSON_NAME,
      PERSON_NAME,
    ]);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await stored()).toEqual(
      before.map(({ entry }) => ({ entry, person: "Deleted account" })),
    );
  });

  test("keeps a signed version with its signature details and audit entry", async () => {
    const person = await createPerson();
    const { matterId, userId } = person;
    const document = await createDocument(person);
    await db
      .update(entityVersions)
      .set({
        source: {
          kind: "signature",
          baseVersionId: document.versionId,
          certificateSha256Hex: "a".repeat(64),
          level: "B-B",
          signingTime: STARTED_AT.toISOString(),
          timestampAuthorityUrl: null,
          warnings: [],
        },
      })
      .where(eq(entityVersions.id, document.versionId));
    const sessionId = createSafeId<"pdfSigningSession">();
    await db.insert(pdfSigningSessions).values({
      id: sessionId,
      workspaceId: matterId,
      entityId: document.entityId,
      propertyId: document.propertyId,
      createdBy: userId,
      baseVersionId: document.versionId,
      finalizedVersionId: document.versionId,
      status: "finalized",
      closedAt: STARTED_AT,
      handoffTokenHash: Bun.randomUUIDv7(),
      handoffExpiresAt: STARTED_AT,
      tokenExpiresAt: STARTED_AT,
    });
    await db.transaction(
      async (tx) =>
        await createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: matterId,
          userId,
          request: new Request("http://localhost"),
          server: null,
        })(testTransaction(tx), {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
          resourceId: sessionId,
          changes: { status: { old: "open", new: "finalized" } },
        }),
    );
    const auditOfSigning = async () =>
      await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, sessionId));
    const signed = await storedDocument(document);
    const audit = await auditOfSigning();
    expect(audit).toHaveLength(1);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await storedDocument(document)).toEqual(signed);
    expect(await auditOfSigning()).toEqual(audit);
    expect(await erasedKeysOf(person)).not.toContain(document.key);
    // The exchange with the person's computer holds their certificate.
    expect(
      await db.$count(pdfSigningSessions, eq(pdfSigningSessions.id, sessionId)),
    ).toBe(0);
  });
});

describe("account deletion ends what member removal ends", () => {
  test("turns the timers of every organization into submitted entries", async () => {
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
        ...SUBMITTED,
        organizationId: ids.orgA,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
        workspaceId: person.matterId,
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        ...SUBMITTED,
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
        async (tx) => await closeTimersOf(testTransaction(tx), person.userId),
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

  test("refuses, to be retried, when the person joins an organization after its locks are taken", async () => {
    const person = await createPerson();
    await db
      .delete(member)
      .where(
        and(
          eq(member.userId, person.userId),
          eq(member.organizationId, ids.orgB),
        ),
      );
    const code = await createConfirmationOtp({
      purpose: "delete-account",
      email: person.email,
    });
    if (Result.isError(code)) {
      panic(code.error.message);
    }
    const deletion = async () =>
      await verifyAndDeleteUser(person.userId, person.email, code.value);
    // Reading the code falls between taking the locks and the first step.
    await db.execute(
      sql.raw(`
        CREATE FUNCTION public.join_while_code_is_read() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
          INSERT INTO public.member (id, organization_id, user_id, role, created_at)
          VALUES ('${mintAuthProviderIdValue()}', '${ids.orgB}', '${person.userId}', 'member', now());
          RETURN NULL;
        END $$
      `),
    );
    await db.execute(
      sql.raw(`
        CREATE TRIGGER join_while_code_is_read AFTER DELETE ON public.verification
        FOR EACH STATEMENT EXECUTE FUNCTION public.join_while_code_is_read()
      `),
    );
    try {
      const refused = await deletion();
      expect(Result.isError(refused) ? refused.error : null).toMatchObject({
        status: 409,
        code: MEMBER_REMOVAL_BUSY_CODE,
        retryable: true,
      });
    } finally {
      await db.execute(
        sql.raw("DROP FUNCTION public.join_while_code_is_read() CASCADE"),
      );
    }
    expect(Result.isOk(await deletion())).toBe(true);
  });

  test("ends the person's part in chats other people own and leaves the chats", async () => {
    const person = await createPerson();
    const colleague = await createPerson();
    const owner = await createPerson();
    const threadId = createSafeId<"chatThread">();
    await db.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: owner.userId,
      title: "Shared research",
    });
    const participants = [person.userId, colleague.userId];
    for (const [index, userId] of participants.entries()) {
      await db.insert(chatThreadShares).values({
        id: createSafeId<"chatThreadShare">(),
        threadId,
        organizationId: ids.orgA,
        targetKind: CHAT_THREAD_SHARE_TARGET.member,
        userId,
        role: CHAT_THREAD_PARTICIPANT_ROLE.cowork,
        invitedByUserId: owner.userId,
      });
      await db.insert(chatThreadReaderStates).values({
        threadId,
        organizationId: ids.orgA,
        userId,
        pinnedAt: NOW,
      });
      await db.insert(chatQueuedMessages).values({
        id: createSafeId<"chatMessage">(),
        organizationId: ids.orgA,
        userId,
        threadId,
        position: index + 1,
        request: {},
      });
    }
    const sentMessageId = createSafeId<"chatMessage">();
    await db.insert(chatMessages).values({
      id: sentMessageId,
      threadId,
      userId: person.userId,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Hello" }],
      }),
    });
    const turnId = createSafeId<"chatTurn">();
    await db.insert(chatTurns).values({
      id: turnId,
      organizationId: ids.orgA,
      threadId,
      userId: person.userId,
      userMessageId: sentMessageId,
      status: "accepted",
      leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(
      await db
        .select({ userId: chatThreadShares.userId })
        .from(chatThreadShares)
        .where(eq(chatThreadShares.threadId, threadId)),
    ).toEqual([{ userId: colleague.userId }]);
    expect(
      await db
        .select({ userId: chatThreadReaderStates.userId })
        .from(chatThreadReaderStates)
        .where(eq(chatThreadReaderStates.threadId, threadId)),
    ).toEqual([{ userId: colleague.userId }]);
    expect(
      await db
        .select({
          userId: chatQueuedMessages.userId,
          position: chatQueuedMessages.position,
        })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId)),
    ).toEqual([{ userId: colleague.userId, position: 1 }]);
    expect(
      await db.$count(
        chatTurns,
        and(
          eq(chatTurns.id, turnId),
          inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
        ),
      ),
    ).toBe(0);
    expect(
      await db.$count(chatMessages, eq(chatMessages.id, sentMessageId)),
    ).toBe(1);
    const events = await db
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, threadId));
    expect(events).toContainEqual({
      metadata: expect.objectContaining({ coworkEndedFor: person.userId }),
    });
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
        await db.insert(chatAgentPermissions).values({
          id: createSafeId<"chatAgentPermission">(),
          organizationId,
          userId,
          harness: "antigravity",
          subjectType: "web_search",
          subjectKey: "",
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
      agentPermissions: await db.$count(
        chatAgentPermissions,
        eq(chatAgentPermissions.userId, userId),
      ),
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
      agentPermissions: 2,
      browserSiteGrants: 2,
      limitReminders: 1,
      presence: 2,
      toolGrants: 2,
    };
    expect(await rows(person.userId)).toEqual(owned);

    expect(Result.isOk(await deleteAccount(person))).toBe(true);

    expect(await rows(person.userId)).toEqual({
      agentPermissions: 0,
      browserSiteGrants: 0,
      limitReminders: 0,
      presence: 0,
      toolGrants: 0,
    });
    expect(await rows(colleague.userId)).toEqual(owned);
  });
});
