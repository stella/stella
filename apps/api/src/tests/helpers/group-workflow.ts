import { and, eq, sql } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  organizationGroupMembers,
  organizationGroups,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { NO_DB } from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedGroups = async (
  {
    db,
    organizationId,
    actorUserId,
    targetUserId: target,
    members,
  }: Awaited<ReturnType<typeof seedMemberBillingScaling>>,
  initial: "joined" | "absent",
) => {
  const database = markRlsDatabase(db);
  const scope = createScopedDb(database, [], organizationId, actorUserId);
  const groupId = createSafeId<"organizationGroup">();
  const otherGroupId = createSafeId<"organizationGroup">();

  const group = {
    id: groupId,
    name: "Tax",
    nameKey: "tax",
    description: "Indirect taxes",
  };
  const other = {
    id: otherGroupId,
    name: "Finance",
    nameKey: "finance",
    description: null,
  };
  const retained = [
    { groupId, userId: actorUserId },
    { groupId: otherGroupId, userId: target },
  ];
  const membership = { groupId, userId: target };
  const joined = [...retained, membership];
  const roster = initial === "joined" ? joined : retained;
  await scope(async (tx) => {
    await tx
      .insert(organizationGroups)
      .values([group, other].map((row) => ({ ...row, organizationId })));
    await tx
      .insert(organizationGroupMembers)
      .values(roster.map((row) => ({ ...row, organizationId })));
  });

  const context = (userId: typeof actorUserId) => ({
    safeDb: createSafeDb(database, [], organizationId, userId),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request: new Request("https://example.test/group-member"),
      server: null,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole(userId === actorUserId ? "owner" : "member"),
  });
  const read = async () =>
    await scope(async (tx) => ({
      groups: new Set(
        await tx
          .select({
            id: organizationGroups.id,
            name: organizationGroups.name,
            nameKey: organizationGroups.nameKey,
            description: organizationGroups.description,
          })
          .from(organizationGroups)
          .where(eq(organizationGroups.organizationId, organizationId)),
      ),
      members: new Set(
        await tx
          .select({ id: member.id, userId: member.userId, role: member.role })
          .from(member)
          .where(eq(member.organizationId, organizationId)),
      ),
      roster: new Set(
        await tx
          .select({
            groupId: organizationGroupMembers.groupId,
            userId: organizationGroupMembers.userId,
          })
          .from(organizationGroupMembers)
          .where(eq(organizationGroupMembers.organizationId, organizationId)),
      ),
      audits: await tx
        .select({
          actor: auditLogs.userId,
          resourceId: auditLogs.resourceId,
          field: sql<string>`${auditLogs.metadata} ->> 'field'`,
          action: auditLogs.action,
          groupId: sql<string>`${auditLogs.metadata} ->> 'groupId'`,
          userId: sql<string | null>`${auditLogs.metadata} ->> 'userId'`,
          change: sql<string | null>`${auditLogs.metadata} ->> 'change'`,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(
              auditLogs.resourceType,
              AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            ),
          ),
        ),
    }));

  const before = {
    groups: new Set([group, other]),
    members: new Set(members),
    roster: new Set(roster),
    audits: [],
  };
  const event = {
    actor: actorUserId,
    resourceId: organizationId,
    field: "organizationGroup",
    groupId,
    userId: null,
    change: null,
  };
  return {
    read,
    before,
    context,
    event,
    actorUserId,
    target,
    groupId,
    group,
    other,
    joined,
    retained,
  };
};

export const withGroupWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedGroups>>) => Promise<void>,
  initial: "joined" | "absent",
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const fixture = await seedMemberBillingScaling(openClient().db, 2);
    try {
      await run(await seedGroups(fixture, initial));
    } finally {
      await fixture.cleanup();
    }
  });
