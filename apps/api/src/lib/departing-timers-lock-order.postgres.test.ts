import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member, organization, user, verification } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  accountDeletionRequests,
  BILLING_STATUS,
  entityDeletionCleanupRequests,
  hostedCustomerErasures,
  organizationSettings,
  timeEntries,
  timeTimers,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { finalizeTimer } from "@/api/handlers/time-timers/finalize";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { approveTimeEntryBatch } from "@/api/lib/billing/time-entry-approval";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { hostedExternalAccountRef } from "@/api/lib/hosted-usage-provider/external-account-ref";
import { updatePersonalApiKeyPolicy } from "@/api/lib/machine-api-keys/personal-lifecycle";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { cents } from "@/api/lib/money";
import { completeOrganizationDeletion } from "@/api/lib/organization-storage-teardown";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  type GatedTestTransaction,
  isWaiting,
  openWork,
  someoneWaitsFor,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: each case runs up to five clients that wait for one another
setDefaultTimeout(120_000);

const STARTED_AT = new Date("2026-12-01T09:00:00.000Z");

const DEPARTURES = ["removal", "account deletion"] as const;
const WRITERS = ["finalize", "approval"] as const;
const SETTINGS = ["no row", "a row", "a row an administrator changes"] as const;

type MemberScope = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/** As a request of the member: the timers are theirs alone, by row policy. */
const asMember = async <T>(
  tx: GatedTestTransaction,
  { organizationId, userId, workspaceId }: MemberScope,
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await runScopedWorkInTransaction({
    tx: testTransaction(tx),
    organizationId,
    userId,
    workspaceScope: {
      type: WORKSPACE_ACCESS_MODE.explicit,
      workspaceIds: [workspaceId],
    },
    fn,
  });

/** An owner's departure asks for more of the organization than a member's. */
const LEAVER_ROLES = ["member", "owner"] as const;
type LeaverRole = (typeof LEAVER_ROLES)[number];

type MemberOptions = Pick<MemberScope, "organizationId" | "workspaceId">;

/** A member of the matter with one running timer, and the code to delete the account. */
const addLeaver = async (
  db: GatedTestDb,
  { organizationId, workspaceId }: MemberOptions,
  role: LeaverRole,
) => {
  const leaverId = brandPersistedUserId(mintAuthProviderId<"user">());
  const leaverMemberId = Bun.randomUUIDv7();
  const timerId = createSafeId<"timeTimer">();
  const email = `${leaverId.toLowerCase()}@timers.test`;
  await db.insert(user).values({ id: leaverId, name: "Leaver", email });
  await db.insert(member).values({
    id: leaverMemberId,
    organizationId,
    userId: leaverId,
    role,
    createdAt: STARTED_AT,
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId: leaverId });
  await db.transaction(
    async (tx) =>
      await asMember(
        tx,
        { organizationId, userId: leaverId, workspaceId },
        async (scoped) =>
          await scoped.insert(timeTimers).values({
            id: timerId,
            organizationId,
            userId: leaverId,
            workspaceId,
            description: "Timed work",
            state: "running",
            startedAt: STARTED_AT,
            lastResumedAt: STARTED_AT,
          }),
      ),
  );
  const otp = await createConfirmationOtp({ purpose: "delete-account", email });
  if (Result.isError(otp)) {
    throw otp.error;
  }
  return {
    leaverId,
    leaverMemberId,
    timerId,
    email,
    otpIdentifier: `delete-account:${email}`,
    code: otp.value,
    cleanUp: async () => {
      await db
        .delete(accountDeletionRequests)
        .where(eq(accountDeletionRequests.userId, leaverId));
      await db.delete(user).where(eq(user.id, leaverId));
      await db
        .delete(verification)
        .where(eq(verification.identifier, `delete-account:${email}`));
    },
  };
};

/** An organization with a leaver and one entry of theirs that waits for the owner. */
const fixture = async (
  db: GatedTestDb,
  settings: (typeof SETTINGS)[number] = "a row",
  role: LeaverRole = "member",
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const ownerId = brandPersistedUserId(mintAuthProviderId<"user">());
  const ownerMemberId = Bun.randomUUIDv7();
  const workspaceId = createSafeId<"workspace">();
  const entryId = createSafeId<"timeEntry">();
  await db.insert(user).values({
    id: ownerId,
    name: "Owner",
    email: `${ownerId.toLowerCase()}@timers.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    name: "Timers",
    slug: organizationId,
    createdAt: STARTED_AT,
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: STARTED_AT,
  });
  await db.insert(member).values({
    id: ownerMemberId,
    organizationId,
    userId: ownerId,
    role: "owner",
    createdAt: STARTED_AT,
  });
  if (settings !== "no row") {
    await db.insert(organizationSettings).values({
      id: createSafeId<"organizationSettings">(),
      organizationId,
    });
  }
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Timed matter",
    reference: workspaceId,
    leadUserId: ownerId,
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId: ownerId });
  const leaver = await addLeaver(db, { organizationId, workspaceId }, role);
  await db.insert(timeEntries).values({
    id: entryId,
    organizationId,
    workspaceId,
    userId: leaver.leaverId,
    approverUserId: ownerId,
    activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
    dateWorked: STARTED_AT.toISOString().slice(0, 10),
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(10_000),
    currency: "USD",
    narrative: "Submitted work",
    billable: true,
    status: BILLING_STATUS.SUBMITTED,
  });
  return {
    ...leaver,
    organizationId,
    ownerId,
    ownerMemberId,
    workspaceId,
    entryId,
    cleanUp: async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db
        .delete(entityDeletionCleanupRequests)
        .where(
          eq(entityDeletionCleanupRequests.organizationId, organizationId),
        );
      await db
        .delete(hostedCustomerErasures)
        .where(
          eq(
            hostedCustomerErasures.externalCustomerRef,
            hostedExternalAccountRef(organizationId),
          ),
        );
      await leaver.cleanUp();
      await db.delete(user).where(eq(user.id, ownerId));
    },
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

const auditAs = (
  userId: Fixture["ownerId"],
  { organizationId }: Pick<Fixture, "organizationId">,
) =>
  createBackgroundAuditRecorder({
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "system", source: "fixture" },
    },
    organizationId,
    userId,
    workspaceId: null,
  });

/**
 * Stops a departure with the member's timers locked: a removal waits for the
 * member's key, which it takes after them, and a deletion for its code.
 */
const HOLD_DEPARTURE = {
  removal: async (tx: GatedTestTransaction, data: Fixture) =>
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${data.leaverId}))`,
    ),
  "account deletion": async (tx: GatedTestTransaction, data: Fixture) =>
    await tx
      .select({ id: verification.id })
      .from(verification)
      .where(eq(verification.identifier, data.otpIdentifier))
      .for("update"),
} as const satisfies Record<(typeof DEPARTURES)[number], unknown>;

const DEPART = {
  removal: async (db: GatedTestDb, data: Fixture) =>
    await db.transaction(
      async (tx) =>
        await removeOrganizationMemberInTransaction(testTransaction(tx), {
          organizationId: data.organizationId,
          memberId: data.leaverMemberId,
          userId: data.leaverId,
          actor: { type: "user", userId: data.ownerId },
        }),
    ),
  "account deletion": async (_db: GatedTestDb, data: Fixture) => {
    const deleted = await verifyAndDeleteUser(
      data.leaverId,
      data.email,
      data.code,
    );
    if (Result.isError(deleted)) {
      throw deleted.error;
    }
  },
} as const satisfies Record<(typeof DEPARTURES)[number], unknown>;

const WRITE = {
  finalize: async (tx: GatedTestTransaction, data: Fixture) => {
    const owner = {
      organizationId: data.organizationId,
      userId: data.leaverId,
    };
    const finalized = await asMember(
      tx,
      { ...owner, workspaceId: data.workspaceId },
      async (scoped) =>
        await finalizeTimer({
          tx: scoped,
          owner,
          id: data.timerId,
          memberRole: sessionMemberRole("member"),
          recordAuditEvent: auditAs(data.leaverId, data),
          completion: { type: "owner", timezoneId: "UTC" },
        }),
    );
    // The departure recorded the timer first: this is its receipt.
    finalized.unwrap();
  },
  approval: async (tx: GatedTestTransaction, data: Fixture) => {
    const decided = await approveTimeEntryBatch({
      safeDb: safeDbFromScoped(
        async (fn) =>
          await asMember(
            tx,
            {
              organizationId: data.organizationId,
              userId: data.ownerId,
              workspaceId: data.workspaceId,
            },
            fn,
          ),
      ),
      organizationId: data.organizationId,
      ids: [data.entryId],
      recordAuditEvent: auditAs(data.ownerId, data),
      memberRole: sessionMemberRole("owner"),
      currentUserId: data.ownerId,
    });
    decided.unwrap();
  },
} as const satisfies Record<(typeof WRITERS)[number], unknown>;

describe.skipIf(!runPostgresTests)(
  "a departure and recorded time take their locks in one order (postgres)",
  () => {
    const withClients = async (
      run: (clients: {
        openClient: () => { db: GatedTestDb };
      }) => Promise<void>,
    ) => await withGatedTestClients(databaseUrl ?? panic("DATABASE_URL"), run);

    const cases = DEPARTURES.flatMap((departure) =>
      WRITERS.flatMap((writer) =>
        SETTINGS.map((settings) => ({ departure, writer, settings })),
      ),
    );
    test.each(cases)(
      "$departure and $writer both end, with $settings",
      async ({ departure, writer, settings }) => {
        await withClients(async ({ openClient }) => {
          const { db } = openClient();
          const { db: gateDb } = openClient();
          const { db: departureDb } = openClient();
          const { db: writerDb } = openClient();
          const { db: adminDb } = openClient();
          const data = await fixture(db, settings);
          const gate = openWork(
            gateDb,
            async (tx) => await HOLD_DEPARTURE[departure](tx, data),
          );
          const running: Promise<unknown>[] = [];
          try {
            await gate.worked;
            const departed = DEPART[departure](departureDb, data);
            running.push(departed);
            await waitUntilWaitingOrSettled(db, {
              waits: someoneWaitsFor(await gate.pid),
              settles: departed,
            });
            expect(Bun.peek.status(departed)).toBe("pending");

            // It holds the policy, and waits for the member's timers.
            const writing = openWork(
              writerDb,
              async (tx) => await WRITE[writer](tx, data),
            );
            running.push(writing.done);
            await waitUntilWaitingOrSettled(db, {
              waits: isWaiting(await writing.pid),
              settles: writing.worked,
            });
            expect(Bun.peek.status(writing.worked)).toBe("pending");

            if (settings === "a row an administrator changes") {
              const changing = openWork(
                adminDb,
                async (tx) =>
                  await tx
                    .update(organizationSettings)
                    .set({ timeEditWindowDays: 30 })
                    .where(
                      eq(
                        organizationSettings.organizationId,
                        data.organizationId,
                      ),
                    ),
              );
              running.push(changing.done);
              const adminPid = await changing.pid;
              await waitUntilWaitingOrSettled(db, {
                waits: isWaiting(adminPid),
                settles: changing.worked,
              });
              expect(Bun.peek.status(changing.worked)).toBe("pending");
              const ended = changing.finish();
              await Promise.all([gate.finish(), writing.finish(), ended]);
            } else {
              await Promise.all([gate.finish(), writing.finish()]);
            }

            const outcomes = await Promise.allSettled(running);
            expect(
              outcomes.filter(({ status }) => status === "rejected"),
            ).toEqual([]);
            expect(
              await db.$count(member, eq(member.userId, data.leaverId)),
            ).toBe(0);
            // Whoever came first recorded the timer, and once.
            expect(
              await db.transaction(
                async (tx) =>
                  await asMember(
                    tx,
                    {
                      organizationId: data.organizationId,
                      userId: data.leaverId,
                      workspaceId: data.workspaceId,
                    },
                    async (scoped) =>
                      await scoped.$count(
                        timeTimers,
                        eq(timeTimers.id, data.timerId),
                      ),
                  ),
              ),
            ).toBe(0);
            expect(
              await db.$count(
                timeEntries,
                eq(timeEntries.workspaceId, data.workspaceId),
              ),
            ).toBe(2);
            expect(
              await db.$count(
                timeEntries,
                and(
                  eq(timeEntries.id, data.entryId),
                  eq(
                    timeEntries.status,
                    writer === "approval"
                      ? BILLING_STATUS.APPROVED
                      : BILLING_STATUS.SUBMITTED,
                  ),
                ),
              ),
            ).toBe(1);
          } finally {
            await gate.finish();
            await Promise.allSettled(running);
            await data.cleanUp();
          }
        });
      },
    );

    test("an account deletion refuses while the settings change, and retries", async () => {
      await withClients(async ({ openClient }) => {
        const { db } = openClient();
        const { db: adminDb } = openClient();
        const data = await fixture(db);
        const changing = openWork(
          adminDb,
          async (tx) =>
            await tx
              .update(organizationSettings)
              .set({ timeEditWindowDays: 30 })
              .where(
                eq(organizationSettings.organizationId, data.organizationId),
              ),
        );
        try {
          await changing.worked;
          const refused = await verifyAndDeleteUser(
            data.leaverId,
            data.email,
            data.code,
          );
          expect(Result.isError(refused) ? refused.error : null).toMatchObject({
            status: 409,
            code: "member_removal_busy",
            retryable: true,
          });
          await changing.finish();
          const retried = await verifyAndDeleteUser(
            data.leaverId,
            data.email,
            data.code,
          );
          expect(Result.isOk(retried)).toBe(true);
        } finally {
          await changing.finish();
          await data.cleanUp();
        }
      });
    });

    test("an account deletion does not wait for a first settings row", async () => {
      await withClients(async ({ openClient }) => {
        const { db } = openClient();
        const { db: adminDb } = openClient();
        const data = await fixture(db, "no row");
        const creating = openWork(
          adminDb,
          async (tx) =>
            await tx.insert(organizationSettings).values({
              id: createSafeId<"organizationSettings">(),
              organizationId: data.organizationId,
            }),
        );
        try {
          await creating.worked;
          const deleted = verifyAndDeleteUser(
            data.leaverId,
            data.email,
            data.code,
          );
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await creating.pid),
            settles: deleted,
          });
          expect(Bun.peek.status(deleted)).toBe("fulfilled");
          expect(Result.isOk(await deleted)).toBe(true);
        } finally {
          await creating.finish();
          await data.cleanUp();
        }
      });
    });

    test("a key policy change waits for the settings before the membership", async () => {
      await withClients(async ({ openClient }) => {
        const { db } = openClient();
        const { db: holderDb } = openClient();
        const data = await fixture(db);
        const holder = openWork(
          holderDb,
          async (tx) =>
            await tx
              .select({ id: organizationSettings.id })
              .from(organizationSettings)
              .where(
                eq(organizationSettings.organizationId, data.organizationId),
              )
              .for("share"),
        );
        let changing: ReturnType<typeof updatePersonalApiKeyPolicy> | undefined;
        try {
          await holder.worked;
          changing = updatePersonalApiKeyPolicy({
            organizationId: data.organizationId,
            userId: data.ownerId,
            policy: "disabled",
            recordAuditEvent: auditAs(data.ownerId, data),
          });
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await holder.pid),
            settles: changing,
          });
          // A departure with the settings held can still take the membership.
          const membership = await db.transaction(
            async (tx) =>
              await tx
                .select({ id: member.id })
                .from(member)
                .where(eq(member.id, data.ownerMemberId))
                .for("update", { noWait: true }),
          );
          expect(membership).toHaveLength(1);
          await holder.finish();
          expect(Result.isOk(await changing)).toBe(true);
          expect(
            await db.$count(
              organizationSettings,
              and(
                eq(organizationSettings.organizationId, data.organizationId),
                eq(organizationSettings.personalApiKeyPolicy, "disabled"),
              ),
            ),
          ).toBe(1);
        } finally {
          await holder.finish();
          await Promise.allSettled([changing]);
          await data.cleanUp();
        }
      });
    });
  },
);

/** The deletion of the whole organization, by its owner. */
const deleteOrganization = async (tx: GatedTestTransaction, data: Fixture) =>
  await completeOrganizationDeletion({
    deletedBy: data.ownerId,
    organizationId: data.organizationId,
    tx: testTransaction(tx),
  });

/** Stops an organization's deletion with its row held, before the matters. */
const holdOrganizationDeletion = async (
  tx: GatedTestTransaction,
  { organizationId }: Fixture,
) =>
  await tx.insert(hostedCustomerErasures).values({
    externalCustomerRef: hostedExternalAccountRef(organizationId),
  });

const BUSY = {
  status: 409,
  code: "member_removal_busy",
  retryable: true,
} as const;

describe.skipIf(!runPostgresTests)(
  "departures and their organization's deletion take its row first (postgres)",
  () => {
    const withClients = async (
      run: (clients: {
        openClient: () => { db: GatedTestDb };
      }) => Promise<void>,
    ) => await withGatedTestClients(databaseUrl ?? panic("DATABASE_URL"), run);

    const cases = DEPARTURES.flatMap((departure) =>
      LEAVER_ROLES.flatMap((role) =>
        (["no row", "a row"] as const).map((settings) => ({
          departure,
          role,
          settings,
        })),
      ),
    );

    test.each(cases)(
      "$departure of the $role first, with $settings: the organization goes after it",
      async ({ departure, role, settings }) => {
        await withClients(async ({ openClient }) => {
          const { db } = openClient();
          const { db: gateDb } = openClient();
          const { db: departureDb } = openClient();
          const { db: organizationDb } = openClient();
          const data = await fixture(db, settings, role);
          const gate = openWork(
            gateDb,
            async (tx) => await HOLD_DEPARTURE[departure](tx, data),
          );
          const running: Promise<unknown>[] = [];
          try {
            await gate.worked;
            const departed = DEPART[departure](departureDb, data);
            running.push(departed);
            await waitUntilWaitingOrSettled(db, {
              waits: someoneWaitsFor(await gate.pid),
              settles: departed,
            });
            expect(Bun.peek.status(departed)).toBe("pending");

            const deleting = openWork(
              organizationDb,
              async (tx) => await deleteOrganization(tx, data),
            );
            running.push(deleting.done);
            await waitUntilWaitingOrSettled(db, {
              waits: isWaiting(await deleting.pid),
              settles: deleting.worked,
            });
            expect(Bun.peek.status(deleting.worked)).toBe("pending");

            await Promise.all([gate.finish(), deleting.finish()]);
            const outcomes = await Promise.allSettled(running);
            expect(
              outcomes.filter(({ status }) => status === "rejected"),
            ).toEqual([]);
            expect(
              await db.$count(
                organization,
                eq(organization.id, data.organizationId),
              ),
            ).toBe(0);
          } finally {
            await gate.finish();
            await Promise.allSettled(running);
            await data.cleanUp();
          }
        });
      },
    );

    test.each(cases)(
      "the organization first, with $settings: $departure of the $role refuses for a retry",
      async ({ departure, role, settings }) => {
        await withClients(async ({ openClient }) => {
          const { db } = openClient();
          const { db: gateDb } = openClient();
          const { db: departureDb } = openClient();
          const { db: organizationDb } = openClient();
          const data = await fixture(db, settings, role);
          const gate = openWork(
            gateDb,
            async (tx) => await holdOrganizationDeletion(tx, data),
          );
          const running: Promise<unknown>[] = [];
          try {
            await gate.worked;
            const deleting = openWork(
              organizationDb,
              async (tx) => await deleteOrganization(tx, data),
            );
            running.push(deleting.done);
            const deletingPid = await deleting.pid;
            await waitUntilWaitingOrSettled(db, {
              waits: isWaiting(deletingPid),
              settles: deleting.worked,
            });
            expect(Bun.peek.status(deleting.worked)).toBe("pending");

            const departed = DEPART[departure](departureDb, data);
            const refusal = rejectionOf(departed);
            running.push(refusal);
            await waitUntilWaitingOrSettled(db, {
              waits: someoneWaitsFor(deletingPid),
              settles: refusal,
            });

            await Promise.all([gate.finish(), deleting.finish()]);
            await deleting.done;
            expect(await refusal).toMatchObject(BUSY);
            expect(
              await db.$count(
                organization,
                eq(organization.id, data.organizationId),
              ),
            ).toBe(0);
          } finally {
            await gate.finish();
            await Promise.allSettled(running);
            await data.cleanUp();
          }
        });
      },
    );

    test.each(
      DEPARTURES.flatMap((first) =>
        DEPARTURES.flatMap((second) =>
          LEAVER_ROLES.map((role) => ({ first, second, role })),
        ),
      ),
    )(
      "$first of the $role and a member's $second at once both end",
      async ({ first, second, role }) => {
        await withClients(async ({ openClient }) => {
          const { db } = openClient();
          const { db: gateDb } = openClient();
          const { db: firstDb } = openClient();
          const { db: secondDb } = openClient();
          const data = await fixture(db, "a row", role);
          const other = { ...data, ...(await addLeaver(db, data, "member")) };
          const gate = openWork(
            gateDb,
            async (tx) => await HOLD_DEPARTURE[first](tx, data),
          );
          const running: Promise<unknown>[] = [];
          try {
            await gate.worked;
            const one = DEPART[first](firstDb, data);
            running.push(one);
            await waitUntilWaitingOrSettled(db, {
              waits: someoneWaitsFor(await gate.pid),
              settles: one,
            });
            expect(Bun.peek.status(one)).toBe("pending");
            const two = DEPART[second](secondDb, other);
            running.push(two);
            const both = Promise.allSettled([one, two]);
            // The gate holds the first; whoever else waits is the second.
            await waitUntilWaitingOrSettled(db, {
              waits: sql`EXISTS (SELECT 1 FROM pg_stat_activity waiting WHERE waiting.datname = current_database() AND cardinality(pg_blocking_pids(waiting.pid)) > 0 AND NOT ${await gate.pid} = ANY(pg_blocking_pids(waiting.pid)))`,
              settles: two,
            });
            await gate.finish();
            const [left, right] = await both;
            expect(left.status).toBe("fulfilled");
            // A deletion never waits for the other's rows: it asks again.
            if (right.status === "rejected") {
              expect(right.reason).toMatchObject(BUSY);
              await DEPART[second](secondDb, other);
            }
            expect(
              await db.$count(
                member,
                eq(member.organizationId, data.organizationId),
              ),
            ).toBe(1);
          } finally {
            await gate.finish();
            await Promise.allSettled(running);
            await other.cleanUp();
            await data.cleanUp();
          }
        });
      },
    );
  },
);
