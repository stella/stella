import { and, eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  BILLING_STATUS,
  featureEnrolments,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  organizationSettings,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteMatterBillingRecords } from "@/api/tests/helpers/matter-billing-cleanup";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

const draft = {
  status: BILLING_STATUS.DRAFT,
  durationMinutes: 60,
  billedMinutes: 60,
  narrative: "Review draft",
  rateAtEntry: cents(12_000),
  currency: "USD",
  workItemId: null,
};

const makeScope = () => ({
  organizationId: mintAuthProviderId<"organization">(),
  workspaceId: createSafeId<"workspace">(),
  entryId: createSafeId<"timeEntry">(),
  neighborId: createSafeId<"timeEntry">(),
  actors: {
    owner: mintAuthProviderId<"user">(),
    member: mintAuthProviderId<"user">(),
  },
});

type Scope = ReturnType<typeof makeScope>;

const seed = async (
  db: GatedTestDb,
  { organizationId, workspaceId, actors, entryId, neighborId }: Scope,
) => {
  const createdAt = new Date("2026-01-01T00:00:00Z");
  const userIds = Object.values(actors);
  await db.insert(user).values(
    userIds.map((id) => ({
      id,
      name: "Timekeeper",
      email: `${id}@example.test`,
      emailVerified: true,
    })),
  );
  await db.insert(organization).values({
    id: organizationId,
    name: "Time billing",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values(
    Object.entries(actors).map(([role, userId]) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role,
      createdAt,
    })),
  );
  await db.insert(featureEnrolments).values(
    userIds.map((userId) => ({
      organizationId,
      userId,
      featureId: "time-billing" as const,
    })),
  );
  await db.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    timeMinimumUnitMinutes: 6,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
  });
  await db
    .insert(workspaceMembers)
    .values(userIds.map((userId) => ({ workspaceId, userId })));
  await db.insert(timeEntries).values(
    [entryId, neighborId].map((id) => ({
      ...draft,
      id,
      organizationId,
      workspaceId,
      userId: actors.owner,
      dateWorked: "2026-01-02",
      timezoneId: "UTC",
      billable: true,
    })),
  );
};

const workflow = (
  db: GatedTestDb,
  { organizationId, workspaceId, actors, entryId, neighborId }: Scope,
) => {
  const database = markRlsDatabase(db);
  const scope = [workspaceId];
  const context = (method: "PATCH" | "DELETE", role: keyof typeof actors) => {
    const userId = actors[role];
    const request = new Request(
      `https://example.test/v1/time-entries/${workspaceId}`,
      { method },
    );
    return {
      workspaceId,
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      featureAccessSnapshot: enrolledTimeBillingSnapshot({
        organizationId,
        userId,
      }),
      request,
      route: "/v1/time-entries/:workspaceId",
      safeDb: createSafeDb(database, scope, organizationId, userId),
      scopedDb: createScopedDb(database, scope, organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId,
        userId,
        request,
        server: null,
      }),
    };
  };

  // Read as the owner in a fresh application-role transaction. The audit
  // policy isolates organizations, so also restrict these events to this matter.
  const scopedRead = createScopedDb(
    database,
    scope,
    organizationId,
    actors.owner,
  );
  const read = async () =>
    await scopedRead(async (tx) => {
      const rows = await tx
        .select({
          id: timeEntries.id,
          status: timeEntries.status,
          durationMinutes: timeEntries.durationMinutes,
          billedMinutes: timeEntries.billedMinutes,
          narrative: timeEntries.narrative,
          rateAtEntry: timeEntries.rateAtEntry,
          currency: timeEntries.currency,
          workItemId: timeEntries.workItemId,
        })
        .from(timeEntries)
        .where(
          and(
            eq(timeEntries.organizationId, organizationId),
            eq(timeEntries.workspaceId, workspaceId),
          ),
        );
      const events = await tx
        .select({
          action: auditLogs.action,
          resourceId: auditLogs.resourceId,
          userId: auditLogs.userId,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.workspaceId, workspaceId),
            eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.TIME_ENTRY),
          ),
        );
      return {
        entries: Object.fromEntries(
          rows.map(({ id, ...entry }) => [id, entry]),
        ),
        events,
      };
    });
  return { context, read, entryId, neighborId, userId: actors.owner, draft };
};

export const withTimeEntryWorkflow = async (
  databaseUrl: string,
  run: (fixture: ReturnType<typeof workflow>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const scope = makeScope();
    try {
      await seed(db, scope);
      await run(workflow(db, scope));
    } finally {
      await deleteMatterBillingRecords(db, {
        workspaceIds: [scope.workspaceId],
      });
      await deleteOrganizationsForTest(db, [scope.organizationId]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(scope.actors)));
    }
  });
