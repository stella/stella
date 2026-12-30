/**
 * What a person leaves behind in a matter ends or is handed back with their
 * membership, whoever removes them and through whichever handle: a request
 * pins the matter of its address, a chat turn's tools pin none.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  correspondence,
  desktopEditHandoffs,
  desktopEditSessions,
  entities,
  entityVersions,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pdfSigningSessions,
  properties,
  taskAssignees,
  timeEntries,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createScopedDb,
  markRlsDatabase,
  onLiveMembership,
} from "@/api/db/scoped";
import {
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import { removeWorkspaceMemberHandler } from "./remove";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const REMOVALS = [
  { handle: "request", by: "somebody else" },
  { handle: "request", by: "themselves" },
  { handle: "chat turn", by: "somebody else" },
  { handle: "chat turn", by: "themselves" },
] as const;
type Removal = (typeof REMOVALS)[number];

const seedPeople = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const colleagueId = mintAuthProviderId<"user">();
  const leaverId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Removal",
    slug: organizationId,
    createdAt: sql`now()`,
  });
  await db.insert(user).values(
    [colleagueId, leaverId].map((id) => ({
      id,
      name: "Removal",
      email: `${id}@example.test`,
    })),
  );
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values(
    [colleagueId, leaverId].map((userId) => ({
      id: Bun.randomUUIDv7(),
      organizationId,
      userId,
      role: "member",
      createdAt: sql`now()`,
    })),
  );
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
    leadUserId: leaverId,
    visibility: MATTER_VISIBILITY.adminsAndAssigned,
  });
  await db
    .insert(workspaceMembers)
    .values([colleagueId, leaverId].map((userId) => ({ workspaceId, userId })));
  // Only a matter that has members can be kept to them.
  await db
    .update(workspaces)
    .set({ visibility: MATTER_VISIBILITY.assignedOnly })
    .where(eq(workspaces.id, workspaceId));
  return { organizationId, colleagueId, leaverId, workspaceId };
};

type People = Awaited<ReturnType<typeof seedPeople>>;

/**
 * The colleague's own handle on the matter: the policies of signings and
 * e-mails hold the owner login too.
 */
const colleagueDb = (
  db: GatedTestDb,
  { workspaceId, organizationId, colleagueId }: People,
) =>
  createScopedDb(
    markRlsDatabase(db),
    [workspaceId],
    organizationId,
    colleagueId,
  );

const seedDocument = async (db: GatedTestDb, people: People) => {
  const { workspaceId, leaverId } = people;
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const baseVersionId = createSafeId<"entityVersion">();
  const editId = createSafeId<"desktopEditSession">();
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: "Lease" });
  await db
    .insert(entityVersions)
    .values({ id: baseVersionId, workspaceId, entityId });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  const inAnHour = sql`now() + interval '1 hour'`;
  await db.insert(desktopEditSessions).values({
    id: editId,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId,
    createdBy: leaverId,
    fileType: "docx",
    fileName: "Lease.docx",
    onExpiry: "finalize",
    status: "open",
    checkpointFileId: createSafeId<"userFile">(),
    checkpointSizeBytes: 29,
    checkpointSha256Hex: "2".repeat(64),
    checkpointUpdatedAt: sql`now()`,
    sessionTokenHash: Bun.randomUUIDv7(),
    tokenExpiresAt: inAnHour,
  });
  await db.insert(desktopEditHandoffs).values({
    id: createSafeId<"desktopEditHandoff">(),
    workspaceId,
    entityId,
    propertyId,
    createdBy: leaverId,
    tokenHash: Bun.randomUUIDv7(),
    apiBaseUrl: "https://example.test",
    expiresAt: inAnHour,
  });
  await colleagueDb(
    db,
    people,
  )(
    async (tx) =>
      await tx.insert(pdfSigningSessions).values({
        id: createSafeId<"pdfSigningSession">(),
        workspaceId,
        entityId,
        propertyId,
        baseVersionId,
        createdBy: leaverId,
        handoffTokenHash: Bun.randomUUIDv7(),
        handoffExpiresAt: inAnHour,
        tokenExpiresAt: inAnHour,
      }),
  );
  return editId;
};

const seedWork = async (db: GatedTestDb, people: People) => {
  const { workspaceId, organizationId, leaverId } = people;
  const taskId = createSafeId<"entity">();
  await db
    .insert(entities)
    .values({ id: taskId, workspaceId, kind: "task", name: "Answer" });
  await db.insert(taskAssignees).values({
    workspaceId,
    entityId: taskId,
    userId: leaverId,
    role: "assignee",
  });
  await db.insert(workObligations).values({
    entityId: taskId,
    workspaceId,
    ownerUserId: leaverId,
    status: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
  });
  const received = {
    id: createSafeId<"correspondence">(),
    organizationId,
    workspaceId,
    assigneeId: leaverId,
    channel: "email",
    direction: "in",
    intake: "direct",
    authenticatedSenderAddress: "sender@example.test",
    originalSignature: null,
    contentHash: "a".repeat(64),
    dedupKey: Bun.randomUUIDv7().replaceAll("-", "").repeat(2),
    from: { address: "sender@example.test", name: null },
    to: [],
    cc: [],
    subject: "Lease",
    receivedAt: new Date("2026-09-26T12:00:00.000Z"),
    references: [],
    bodyText: "Please answer",
    spf: "pass",
    dkim: "pass",
    dmarc: "pass",
    handlingState: "new",
  } as const satisfies typeof correspondence.$inferInsert;
  await colleagueDb(
    db,
    people,
  )(async (tx) => await tx.insert(correspondence).values(received));
};

describe.skipIf(!enabled)("a person leaves a matter", () => {
  const databaseUrl = process.env["DATABASE_URL"] ?? "";
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 2 });
  const seeded: People[] = [];
  /** What ends outside the database once the removal is committed. */
  const ended: string[] = [];
  let f: People;
  let editId: SafeId<"desktopEditSession">;

  beforeEach(async () => {
    f = await seedPeople(db);
    seeded.push(f);
    editId = await seedDocument(db, f);
    await seedWork(db, f);
  });
  afterEach(() => {
    ended.length = 0;
  });
  cleanUp(async () => {
    for (const { organizationId } of seeded) {
      await db
        .delete(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.organizationId, organizationId));
    }
    await deleteOrganizationsForTest(
      db,
      seeded.map(({ organizationId }) => organizationId),
    );
    for (const { colleagueId, leaverId } of seeded) {
      await db.delete(user).where(eq(user.id, colleagueId));
      await db.delete(user).where(eq(user.id, leaverId));
    }
  });

  const auditRecorder = (actorUserId: SafeId<"user">) =>
    createBackgroundAuditRecorder({
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      userId: actorUserId,
      execution: {
        performer: { type: "user", id: actorUserId },
        trigger: { type: "system", source: "fixture" },
      },
    });

  const remove = async (
    { handle, by }: Removal,
    wrap: (record: AuditRecorder) => AuditRecorder = (record) => record,
  ) => {
    const actorUserId = by === "themselves" ? f.leaverId : f.colleagueId;
    const request = createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [f.workspaceId],
      userId: actorUserId,
    });
    return await Result.gen(() =>
      removeWorkspaceMemberHandler({
        safeDb: handle === "request" ? request : onLiveMembership(request),
        workspaceId: f.workspaceId,
        userId: f.leaverId,
        actorUserId,
        recordAuditEvent: wrap(auditRecorder(actorUserId)),
        dependencies: {
          broadcastSessionEvent: (id) => {
            ended.push(`told ${id}`);
          },
          broadcastWorkspaceResourceSetUpdated: (_id, type) => {
            ended.push(`refresh ${type}`);
          },
          closeSessionConnections: (id) => {
            ended.push(`closed ${id}`);
          },
          endRunsWithoutAccessSoon: ({ userId }) => {
            ended.push(`runs ${userId}`);
          },
          revokeWorkspaceSseAccess: async (_id, userId) => {
            ended.push(`live ${userId}`);
            await Promise.resolve();
          },
        },
      }),
    );
  };

  /** Everything the person still holds in the matter. */
  const holds = async () => {
    const { workspaceId, leaverId } = f;
    const counts = {
      membership: await db.$count(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, leaverId),
        ),
      ),
      lead: await db.$count(
        workspaces,
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.leadUserId, leaverId),
        ),
      ),
      edit: await db.$count(
        desktopEditSessions,
        and(
          eq(desktopEditSessions.workspaceId, workspaceId),
          eq(desktopEditSessions.status, "open"),
        ),
      ),
      handoff: await db.$count(
        desktopEditHandoffs,
        and(
          eq(desktopEditHandoffs.workspaceId, workspaceId),
          sql`${desktopEditHandoffs.expiresAt} > now()`,
        ),
      ),
      signing: await db.$count(
        pdfSigningSessions,
        and(
          eq(pdfSigningSessions.workspaceId, workspaceId),
          eq(pdfSigningSessions.status, "open"),
        ),
      ),
      email: await colleagueDb(
        db,
        f,
      )(
        async (tx) =>
          await tx.$count(
            correspondence,
            and(
              eq(correspondence.workspaceId, workspaceId),
              eq(correspondence.assigneeId, leaverId),
            ),
          ),
      ),
      work: await db.$count(
        workObligations,
        and(
          eq(workObligations.workspaceId, workspaceId),
          eq(workObligations.ownerUserId, leaverId),
        ),
      ),
      task: await db.$count(
        taskAssignees,
        and(
          eq(taskAssignees.workspaceId, workspaceId),
          eq(taskAssignees.userId, leaverId),
        ),
      ),
    };
    return Object.entries(counts)
      .filter(([, count]) => count > 0)
      .map(([name]) => name);
  };
  const EVERYTHING = [
    "membership",
    "lead",
    "edit",
    "handoff",
    "signing",
    "email",
    "work",
    "task",
  ];

  /** The record the removal leaves. */
  const written = async () => {
    const rows = await db
      .select({ type: auditLogs.resourceType, actedBy: auditLogs.userId })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, f.organizationId));
    return {
      audit: rows.map(({ type }) => type).toSorted(),
      actedBy: [...new Set(rows.map(({ actedBy }) => actedBy))],
      handedBack: await db.$count(
        workObligationEvents,
        eq(workObligationEvents.workspaceId, f.workspaceId),
      ),
      unowned: await db.$count(
        workObligations,
        and(
          eq(workObligations.workspaceId, f.workspaceId),
          isNull(workObligations.ownerUserId),
          eq(workObligations.status, WORK_OBLIGATION_STATUS.UNASSIGNED),
        ),
      ),
      filesToDelete: await db.$count(
        bufferObjectCleanupIntents,
        eq(bufferObjectCleanupIntents.organizationId, f.organizationId),
      ),
    };
  };
  const NOTHING_WRITTEN = {
    audit: [],
    actedBy: [],
    handedBack: 0,
    unowned: 0,
    filesToDelete: 0,
  };

  test.each(REMOVALS)(
    "$handle, by $by: nothing stays with them and each change is recorded once",
    async (removal) => {
      expect(await holds()).toEqual(EVERYTHING);

      expect(Result.isOk(await remove(removal))).toBe(true);

      expect(await holds()).toEqual([]);
      const record = await written();
      expect(record).toEqual({
        audit: [
          AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
          AUDIT_RESOURCE_TYPE.ENTITY,
          AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
          AUDIT_RESOURCE_TYPE.WORKSPACE,
          AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER,
        ].toSorted(),
        actedBy: [removal.by === "themselves" ? f.leaverId : f.colleagueId],
        handedBack: 1,
        unowned: 1,
        filesToDelete: 1,
      });
      expect(ended).toEqual([
        `runs ${f.leaverId}`,
        `live ${f.leaverId}`,
        `told ${editId}`,
        `closed ${editId}`,
        "refresh entity",
        "refresh correspondence",
      ]);

      const again = await remove(removal);
      expect(Result.isError(again) ? again.error : again).toMatchObject({
        status: 404,
        message: "Member not found",
      });
      expect(await written()).toEqual(record);
    },
  );

  test.each(REMOVALS)(
    "$handle, by $by: a last step that fails leaves everything as it was",
    async (removal) => {
      let refusals = 0;
      const removed = await remove(removal, (record) => async (tx, events) => {
        const last = [events]
          .flat()
          .some(
            ({ resourceType }) =>
              resourceType === AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER,
          );
        if (last) {
          refusals += 1;
          panic("The removal's record is refused");
        }
        await record(tx, events);
      });

      expect(refusals).toBe(1);
      expect(Result.isError(removed)).toBe(true);
      expect(await holds()).toEqual(EVERYTHING);
      expect(await written()).toEqual(NOTHING_WRITTEN);
      expect(ended).toEqual([]);
    },
  );

  test.each(REMOVALS)(
    "$handle, by $by: a running timer keeps the person in the matter",
    async (removal) => {
      await db.insert(timeEntries).values({
        id: createSafeId<"timeEntry">(),
        userId: f.leaverId,
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
        dateWorked: "2026-10-15",
        timezoneId: "UTC",
        durationMinutes: 0,
        billedMinutes: 0,
        rateAtEntry: cents(0),
        currency: "EUR",
        billable: true,
        narrative: "",
        source: "timer",
        timerStartedAt: new Date("2026-10-15T09:00:00Z"),
      });

      const removed = await remove(removal);

      expect(Result.isError(removed) ? removed.error : removed).toMatchObject({
        status: 409,
        message: "Stop the member's active timer before removing them",
      });
      expect(await holds()).toEqual(EVERYTHING);
      expect(await written()).toEqual(NOTHING_WRITTEN);
    },
  );
});
