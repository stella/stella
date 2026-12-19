import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import updateBillingAccess from "@/api/handlers/organization-settings/members/billing-access/update";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  updateBillingAccess,
  "billing visibility requires current authority and records only the owner's grant",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const { organizationId, actorUserId, targetMemberId, cleanup } =
        await seedMemberBillingScaling(db, 3);
      try {
        const database = markRlsDatabase(db);
        const scope = createScopedDb(database, [], organizationId, actorUserId);
        const read = async () =>
          await scope(async (tx) => ({
            members: await tx
              .select({
                id: member.id,
                userId: member.userId,
                role: member.role,
                billingAccess: member.billingAccess,
              })
              .from(member)
              .where(eq(member.organizationId, organizationId))
              .orderBy(member.id),
            grants: await tx
              .select({
                actor: auditLogs.userId,
                action: auditLogs.action,
                memberId: sql<string>`${auditLogs.metadata} ->> 'memberId'`,
                changes: auditLogs.changes,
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
        const { members: initial, grants } = await read();
        expect(grants).toEqual([]);
        const target =
          initial.find(({ id }) => id === targetMemberId) ??
          panic("Missing billing access target");
        expect(target).toMatchObject({ role: "member", billingAccess: false });
        // Both requests passed admission as owners. A demotion before the
        // write must prevent the former owner from granting themselves access.
        const grant = (userId: typeof actorUserId) =>
          createTestHandlerContext<
            Parameters<typeof updateBillingAccess.handler>[0]
          >({
            safeDb: createSafeDb(database, [], organizationId, userId),
            scopedDb: NO_DB,
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request: new Request(
                "https://example.test/member-billing-access",
              ),
              server: null,
            }),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId,
              userId,
            }),
            params: { memberId: targetMemberId },
            body: { billingAccess: true },
          });

        await verify({
          refused: grant(brandPersistedUserId(target.userId)),
          refusal: { code: 403, response: { message: "Forbidden" } },
          retry: grant(actorUserId),
          success: { memberId: targetMemberId, billingAccess: true },
          read,
          after: {
            members: initial.map((row) =>
              row.id === targetMemberId ? { ...row, billingAccess: true } : row,
            ),
            grants: [
              {
                actor: actorUserId,
                action: AUDIT_ACTION.UPDATE,
                memberId: targetMemberId,
                changes: { billingAccess: { old: false, new: true } },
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
