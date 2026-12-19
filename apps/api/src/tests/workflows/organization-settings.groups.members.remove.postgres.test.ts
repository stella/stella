import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  organizationGroupMembers,
  organizationGroups,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import removeGroupMember from "@/api/handlers/organization-settings/groups/members/remove";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  removeGroupMember,
  "only management can remove a group member and the removal affects one membership",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const {
        organizationId,
        actorUserId,
        targetUserId: target,
        cleanup,
      } = await seedMemberBillingScaling(db, 2);
      try {
        const database = markRlsDatabase(db);
        const scope = createScopedDb(database, [], organizationId, actorUserId);
        const groupId = createSafeId<"organizationGroup">();
        const otherGroupId = createSafeId<"organizationGroup">();
        // Exercise both dimensions of the delete predicate.
        const retained = [
          { groupId, userId: actorUserId },
          { groupId: otherGroupId, userId: target },
        ];
        const roster = [{ groupId, userId: target }, ...retained];
        await scope(async (tx) => {
          await tx.insert(organizationGroups).values([
            { organizationId, id: groupId, name: "Tax", nameKey: "tax" },
            {
              organizationId,
              id: otherGroupId,
              name: "Finance",
              nameKey: "finance",
            },
          ]);
          await tx
            .insert(organizationGroupMembers)
            .values(roster.map((row) => ({ ...row, organizationId })));
        });
        const remove = (userId: typeof actorUserId) =>
          createTestHandlerContext<
            Parameters<typeof removeGroupMember.handler>[0]
          >({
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
            memberRole: sessionMemberRole(
              userId === actorUserId ? "owner" : "member",
            ),
            params: v.parse(removeGroupMember.config.params, {
              groupId,
              userId: target,
            }),
          });
        const read = async () =>
          await scope(async (tx) => ({
            roster: new Set(
              await tx
                .select({
                  groupId: organizationGroupMembers.groupId,
                  userId: organizationGroupMembers.userId,
                })
                .from(organizationGroupMembers)
                .where(
                  eq(organizationGroupMembers.organizationId, organizationId),
                ),
            ),
            audits: await tx
              .select({
                actor: auditLogs.userId,
                action: auditLogs.action,
                groupId: sql<string>`${auditLogs.metadata} ->> 'groupId'`,
                userId: sql<string>`${auditLogs.metadata} ->> 'userId'`,
                change: sql<string>`${auditLogs.metadata} ->> 'change'`,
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
        await verify({
          read,
          before: { roster: new Set(roster), audits: [] },
          refused: remove(target),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: remove(actorUserId),
          success: { success: true },
          after: {
            roster: new Set(retained),
            audits: [
              {
                actor: actorUserId,
                action: AUDIT_ACTION.UPDATE,
                groupId,
                userId: target,
                change: "memberRemoved",
              },
            ],
          },
        });
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
