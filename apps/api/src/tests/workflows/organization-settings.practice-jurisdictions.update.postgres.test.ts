import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, organizationSettings } from "@/api/db/schema";
import type { PracticeJurisdiction } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updatePracticeJurisdictions from "@/api/handlers/organization-settings/practice-jurisdictions/update";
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
  updatePracticeJurisdictions,
  "only an owner or admin changes the practice jurisdictions, and a change leaves every country it does not name",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const listed: PracticeJurisdiction[] = [
        { countryCode: "CZ", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
      ];
      const changed: PracticeJurisdiction[] = [
        { countryCode: "SK", isPrimary: true },
        { countryCode: "DE", isPrimary: false },
      ];
      const current = await seedMemberBillingScaling(db, 2);
      try {
        const other = await seedMemberBillingScaling(db, 1);
        try {
          const {
            organizationId,
            actorUserId: owner,
            targetUserId: member,
          } = current;
          const organizationIds = [organizationId, other.organizationId];
          for (const id of organizationIds) {
            await db
              .insert(organizationSettings)
              .values({
                id: createSafeId<"organizationSettings">(),
                organizationId: id,
                practiceJurisdictions: listed,
              })
              .onConflictDoUpdate({
                target: organizationSettings.organizationId,
                set: { practiceJurisdictions: listed },
              });
          }
          const read = async () => ({
            settings: new Set(
              await db
                .select({
                  organizationId: organizationSettings.organizationId,
                  practiceJurisdictions:
                    organizationSettings.practiceJurisdictions,
                })
                .from(organizationSettings)
                .where(
                  inArray(organizationSettings.organizationId, organizationIds),
                ),
            ),
            events: await db
              .select({
                organizationId: auditLogs.organizationId,
                userId: auditLogs.userId,
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
                changes: auditLogs.changes,
              })
              .from(auditLogs)
              .where(
                and(
                  inArray(auditLogs.organizationId, organizationIds),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                  ),
                ),
              ),
          });
          const foreign = {
            organizationId: other.organizationId,
            practiceJurisdictions: listed,
          };
          const database = markRlsDatabase(db);
          const change = (userId: typeof owner) =>
            createTestHandlerContext<
              Parameters<typeof updatePracticeJurisdictions.handler>[0]
            >({
              safeDb: createSafeDb(database, [], organizationId, userId),
              scopedDb: NO_DB,
              session: { activeOrganizationId: organizationId },
              memberRole: sessionMemberRole(
                userId === owner ? "owner" : "member",
              ),
              user: { id: userId },
              audit: createAuditRecorder({
                organizationId,
                workspaceId: null,
                userId,
                request: new Request(
                  "https://example.test/v1/organization-settings/practice-jurisdictions",
                  { method: "POST" },
                ),
                server: null,
              }),
              body: v.parse(updatePracticeJurisdictions.config.body, {
                add: ["DE", "SK"],
                remove: ["CZ", "PL"],
              }),
            });
          await verify({
            read,
            before: {
              settings: new Set([
                { organizationId, practiceJurisdictions: listed },
                foreign,
              ]),
              events: [],
            },
            refused: change(member),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: change(owner),
            success: { practiceJurisdictions: changed },
            after: {
              settings: new Set([
                { organizationId, practiceJurisdictions: changed },
                foreign,
              ]),
              events: [
                {
                  organizationId,
                  userId: owner,
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: organizationId,
                  changes: {
                    practiceJurisdictions: { old: listed, new: changed },
                  },
                },
              ],
            },
          });
        } finally {
          await other.cleanup();
        }
      } finally {
        await current.cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
