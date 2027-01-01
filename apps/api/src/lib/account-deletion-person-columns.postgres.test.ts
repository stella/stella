import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { asc, count, eq, getColumnTable, inArray, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import { createTestClock } from "@stll/test-kit";

import { ACCOUNT_ERASURE_USER_SETTING } from "@/api/db/account-erasure-policies";
import {
  member,
  organization,
  organizationSsoPendingMember,
  user,
} from "@/api/db/auth-schema";
import { SETTING_ORGANIZATION_ID } from "@/api/db/rls";
import { rootDb } from "@/api/db/root";
import {
  accountDeletionRequests,
  agentSkills,
  aiMemories,
  contacts,
  correspondenceAllowedSenders,
  desktopEditSessions,
  entities,
  entityVersions,
  inboxItemMarks,
  properties,
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { ACCOUNT_DELETION_PERSON_COLUMNS } from "@/api/tests/helpers/account-deletion-person-columns";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// timeout: Account deletion runs every erasure step against real PostgreSQL.
setDefaultTimeout(120_000);

const clock = createTestClock();
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const columnKey = ({
  column,
}: (typeof ACCOUNT_DELETION_PERSON_COLUMNS)[number]) =>
  `${getTableConfig(getColumnTable(column)).name}.${column.name}`;

type PersonInOrganization = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** How many rows name the person, by column. */
const rowsNaming = async ({ organizationId, userId }: PersonInOrganization) =>
  await rootDb.transaction(async (tx) => {
    // The owner reads contacts by organization, and a person's marks by the
    // setting of their erasure.
    await tx.execute(
      sql`SELECT set_config(${SETTING_ORGANIZATION_ID}, ${organizationId}, true), set_config(${ACCOUNT_ERASURE_USER_SETTING}, ${userId}, true)`,
    );
    const counts = new Map<string, number>();
    for (const entry of ACCOUNT_DELETION_PERSON_COLUMNS) {
      const [row] = await tx
        .select({ rows: count() })
        .from(getColumnTable(entry.column))
        .where(eq(entry.column, userId));
      counts.set(columnKey(entry), row?.rows ?? 0);
    }
    return counts;
  });

type Seed = {
  organizationId: SafeId<"organization">;
  leaverId: SafeId<"user">;
  colleagueId: SafeId<"user">;
};

/** Rows that name the leaver in every listed column product code writes. */
const seedPersonColumns = async ({
  organizationId,
  leaverId,
  colleagueId,
}: Seed) => {
  const now = new Date(clock.now());
  const workspaceId = createSafeId<"workspace">();
  const documentId = createSafeId<"entity">();
  const baseVersionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const openTaskId = createSafeId<"entity">();
  const finishedTaskId = createSafeId<"entity">();

  await rootDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
  });
  await rootDb.insert(entities).values([
    { id: documentId, workspaceId, kind: "document", name: "Lease" },
    { id: openTaskId, workspaceId, kind: "task", name: "Answer" },
    { id: finishedTaskId, workspaceId, kind: "task", name: "File" },
  ]);
  await rootDb
    .insert(entityVersions)
    .values({ id: baseVersionId, workspaceId, entityId: documentId });
  await rootDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  await rootDb.insert(desktopEditSessions).values(
    (["open", "finalized"] as const)
      .flatMap((status) => [
        { status, createdBy: leaverId, takeoverRequestedBy: colleagueId },
        { status, createdBy: colleagueId, takeoverRequestedBy: leaverId },
      ])
      .map((session) => ({
        ...session,
        closedAt: session.status === "open" ? null : now,
        id: createSafeId<"desktopEditSession">(),
        workspaceId,
        entityId: documentId,
        propertyId,
        baseVersionId,
        fileType: "docx" as const,
        fileName: "Lease.docx",
        checkpointFileId: createSafeId<"userFile">(),
        sessionTokenHash: Bun.randomUUIDv7(),
        tokenExpiresAt: sql`now() + interval '1 hour'`,
        takeoverRequestedAt: now,
      })),
  );
  await rootDb.insert(workObligations).values([
    {
      entityId: openTaskId,
      workspaceId,
      ownerUserId: leaverId,
      createdByUserId: leaverId,
      status: WORK_OBLIGATION_STATUS.ACTIVE,
      acknowledgedAt: now,
      acknowledgedByUserId: leaverId,
    },
    {
      entityId: finishedTaskId,
      workspaceId,
      ownerUserId: leaverId,
      createdByUserId: leaverId,
      status: WORK_OBLIGATION_STATUS.COMPLETED,
      acknowledgedAt: now,
      acknowledgedByUserId: leaverId,
    },
  ]);
  await rootDb.insert(organizationSsoPendingMember).values([
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: leaverId,
      email: `${leaverId.toLowerCase()}@person-columns.test`,
      reason: "admin_approval",
      status: "pending",
    },
    {
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: colleagueId,
      email: `${colleagueId.toLowerCase()}@person-columns.test`,
      reason: "admin_approval",
      status: "approved",
      reviewedBy: leaverId,
      reviewedAt: now,
    },
  ]);
  await rootDb.insert(agentSkills).values(
    (["private", "team"] as const).map((scope) => ({
      id: createSafeId<"agentSkill">(),
      organizationId,
      userId: leaverId,
      updatedBy: leaverId,
      scope,
      origin: "authored" as const,
      slug: `notice-${scope}`,
      name: `Notice ${scope}`,
      description: "Review the notice period.",
      body: "The notice period is six months.",
      contentHash: "1".repeat(64),
    })),
  );
  await rootDb.insert(aiMemories).values([
    {
      id: createSafeId<"aiMemory">(),
      organizationId,
      scope: "user",
      userId: leaverId,
      kind: "preference",
      content: "Short answers",
      dedupKey: "2".repeat(64),
      source: "user",
      createdBy: leaverId,
    },
    {
      id: createSafeId<"aiMemory">(),
      organizationId,
      scope: "organization",
      kind: "preference",
      content: "Dates day first",
      dedupKey: "3".repeat(64),
      source: "user",
      createdBy: leaverId,
    },
  ]);

  // These three tables keep their rules for their owner as well.
  const scopedDbOf = (userId: SafeId<"user">) =>
    createScopedDb(
      markRlsDatabase(rootDb),
      [workspaceId],
      organizationId,
      userId,
    );
  await scopedDbOf(leaverId)(async (tx) => {
    await tx.insert(contacts).values({
      id: createSafeId<"contact">(),
      organizationId,
      type: "person",
      displayName: "Client",
      originatingAttorneyId: leaverId,
      responsibleAttorneyId: leaverId,
      createdBy: leaverId,
    });
    await tx.insert(correspondenceAllowedSenders).values({
      organizationId,
      address: "office@person-columns.test",
      kind: "shared_mailbox",
      scope: "organization",
      approvedBy: leaverId,
      approvedByDisplay: {
        status: "active",
        name: "Leaver",
        email: "leaver@person-columns.test",
      },
    });
  });
  for (const [userId, passedOnTo] of [
    [leaverId, colleagueId],
    [colleagueId, leaverId],
  ] as const) {
    await scopedDbOf(userId)(async (tx) => {
      await tx.insert(inboxItemMarks).values({
        id: createSafeId<"inboxItemMark">(),
        organizationId,
        workspaceId,
        userId,
        entityId: openTaskId,
        passedOnAt: now,
        passedOnTo,
      });
    });
  }
};

describe.skipIf(!enabled)("a deleted account's references (postgres)", () => {
  test("each column that names the person is cleared or kept as listed, and what is kept shows no name", async () => {
    const organizationId = mintAuthProviderId<"organization">();
    const leaverId = mintAuthProviderId<"user">();
    const colleagueId = mintAuthProviderId<"user">();
    const email = `${leaverId.toLowerCase()}@person-columns.test`;
    await rootDb.insert(user).values([
      { id: leaverId, name: "Leaver", email, emailVerified: true },
      {
        id: colleagueId,
        name: "Colleague",
        email: `${colleagueId.toLowerCase()}@person-columns.test`,
        emailVerified: true,
      },
    ]);
    try {
      const createdAt = new Date(clock.now());
      await rootDb.insert(organization).values({
        id: organizationId,
        name: "Person columns",
        slug: organizationId,
        createdAt,
      });
      await recordNewOrganizationAccessState(rootDb, {
        organizationId,
        now: createdAt,
      });
      await rootDb.insert(member).values(
        [leaverId, colleagueId].map((userId) => ({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "owner",
          createdAt,
        })),
      );
      await seedPersonColumns({ organizationId, leaverId, colleagueId });

      const leaver = { organizationId, userId: leaverId };
      const before = await rowsNaming(leaver);
      // A listed column without a row would prove nothing below.
      expect(
        ACCOUNT_DELETION_PERSON_COLUMNS.filter(
          (entry) =>
            (before.get(columnKey(entry)) ?? 0) === 0 &&
            entry.fate !== "never_written",
        ).map(columnKey),
      ).toEqual([]);

      const otp = await createConfirmationOtp({
        purpose: "delete-account",
        email,
      });
      if (Result.isError(otp)) {
        panic(otp.error.message);
      }
      const deletion = await verifyAndDeleteUser(leaverId, email, otp.value);
      if (Result.isError(deletion)) {
        panic(deletion.error.message);
      }

      const after = await rowsNaming(leaver);
      expect(
        Object.fromEntries(
          ACCOUNT_DELETION_PERSON_COLUMNS.map((entry) => [
            columnKey(entry),
            (after.get(columnKey(entry)) ?? 0) > 0,
          ]),
        ),
      ).toEqual(
        Object.fromEntries(
          ACCOUNT_DELETION_PERSON_COLUMNS.map((entry) => [
            columnKey(entry),
            entry.fate === "kept" ||
              (entry.fate === "cleared" && entry.except !== undefined),
          ]),
        ),
      );
      // The person's own sessions are gone, closed ones too; of a colleague's,
      // only the closed one still says who had asked to take it over.
      expect(
        await rootDb
          .select({
            status: desktopEditSessions.status,
            createdBy: desktopEditSessions.createdBy,
            takeoverRequestedBy: desktopEditSessions.takeoverRequestedBy,
          })
          .from(desktopEditSessions)
          .where(
            inArray(desktopEditSessions.createdBy, [leaverId, colleagueId]),
          )
          .orderBy(asc(desktopEditSessions.status)),
      ).toEqual([
        {
          status: "finalized",
          createdBy: colleagueId,
          takeoverRequestedBy: leaverId,
        },
        { status: "open", createdBy: colleagueId, takeoverRequestedBy: null },
      ]);

      // What is kept leads to the emptied account, which names nobody.
      const shown = await rootDb
        .select({
          name: user.name,
          email: user.email,
          status: workObligations.status,
        })
        .from(workObligations)
        .innerJoin(user, eq(user.id, workObligations.acknowledgedByUserId))
        .where(eq(workObligations.acknowledgedByUserId, leaverId));
      expect(shown).toEqual([
        {
          name: "Deleted account",
          email: `deleted-${leaverId}@stella.placeholder`,
          status: WORK_OBLIGATION_STATUS.COMPLETED,
        },
      ]);
      expect(
        await rootDb
          .select({ display: correspondenceAllowedSenders.approvedByDisplay })
          .from(correspondenceAllowedSenders)
          .where(eq(correspondenceAllowedSenders.approvedBy, leaverId)),
      ).toEqual([{ display: { status: "deleted" } }]);
    } finally {
      const userIds = [leaverId, colleagueId];
      await deleteOrganizationsForTest(rootDb, [organizationId]);
      await rootDb
        .delete(accountDeletionRequests)
        .where(inArray(accountDeletionRequests.userId, userIds));
      await rootDb.delete(user).where(inArray(user.id, userIds));
    }
  });
});
