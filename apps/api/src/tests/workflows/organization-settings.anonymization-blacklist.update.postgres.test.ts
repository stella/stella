import { and, asc, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { anonymizationBlacklistEntries, auditLogs } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updateAnonymizationBlacklist from "@/api/handlers/organization-settings/anonymization-blacklist/update";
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
  updateAnonymizationBlacklist,
  "only an owner or admin changes the always-mask list, and a change leaves every term it does not name",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const current = await seedMemberBillingScaling(db, 2);
      try {
        const other = await seedMemberBillingScaling(db, 1);
        try {
          const {
            organizationId,
            actorUserId: owner,
            targetUserId: member,
          } = current;
          const term = (canonical: string) => ({
            organizationId,
            canonical,
            label: "person",
            variants: ["Alias"],
            enabled: true,
            createdBy: member,
            updatedBy: member,
          });
          const foreign = {
            ...term("Dropped"),
            organizationId: other.organizationId,
            createdBy: other.actorUserId,
            updatedBy: other.actorUserId,
          };
          await db.insert(anonymizationBlacklistEntries).values(
            [term("Dropped"), term("Unnamed"), foreign].map((entry) => ({
              ...entry,
              id: createSafeId<"anonymizationBlacklistEntry">(),
            })),
          );
          const organizationIds = [organizationId, other.organizationId];
          const read = async () => ({
            terms: new Set(
              await db
                .select({
                  organizationId: anonymizationBlacklistEntries.organizationId,
                  canonical: anonymizationBlacklistEntries.canonical,
                  label: anonymizationBlacklistEntries.label,
                  variants: anonymizationBlacklistEntries.variants,
                  enabled: anonymizationBlacklistEntries.enabled,
                  createdBy: anonymizationBlacklistEntries.createdBy,
                  updatedBy: anonymizationBlacklistEntries.updatedBy,
                })
                .from(anonymizationBlacklistEntries)
                .where(
                  inArray(
                    anonymizationBlacklistEntries.organizationId,
                    organizationIds,
                  ),
                )
                .orderBy(asc(anonymizationBlacklistEntries.canonical)),
            ),
            events: await db
              .select({
                organizationId: auditLogs.organizationId,
                userId: auditLogs.userId,
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
                metadata: auditLogs.metadata,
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
          const database = markRlsDatabase(db);
          const change = (userId: typeof owner) =>
            createTestHandlerContext<
              Parameters<typeof updateAnonymizationBlacklist.handler>[0]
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
                  "https://example.test/v1/organization-settings/anonymization-blacklist",
                  { method: "PATCH" },
                ),
                server: null,
              }),
              body: v.parse(updateAnonymizationBlacklist.config.body, {
                add: [
                  { canonical: "UNNAMED", label: "organization" },
                  { canonical: "Added", label: "organization" },
                ],
                remove: ["dropped", "Already gone"],
              }),
            });
          await verify({
            read,
            before: {
              terms: new Set([term("Dropped"), term("Unnamed"), foreign]),
              events: [],
            },
            refused: change(member),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: change(owner),
            success: { added: 1, removed: 1, skipped: 1, total: 2 },
            after: {
              terms: new Set([
                term("Unnamed"),
                foreign,
                {
                  organizationId,
                  canonical: "Added",
                  label: "organization",
                  variants: [],
                  enabled: true,
                  createdBy: owner,
                  updatedBy: owner,
                },
              ]),
              events: [
                {
                  organizationId,
                  userId: owner,
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: organizationId,
                  changes: null,
                  metadata: {
                    field: "anonymizationBlacklist",
                    addedCount: 1,
                    deletedCount: 1,
                    entryCount: 2,
                    forwardedFor: null,
                    ipAddress: null,
                    userAgent: null,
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
