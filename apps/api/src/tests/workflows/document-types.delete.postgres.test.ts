import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { auditLogs, documentTypes, playbookDefinitions } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import deleteDocumentType from "@/api/handlers/document-types/delete";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteDocumentType,
  "a playbook protects its document type and the retry removes only the unused type",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const now = new Date("2026-01-01T00:00:00Z");
      const referenced = {
        id: createSafeId<"documentType">(),
        key: "distribution",
        label: "Distribution agreement",
      };
      const target = {
        id: createSafeId<"documentType">(),
        key: "supplier",
        label: "Supplier agreement",
      };
      const playbook = {
        id: createSafeId<"playbookDefinition">(),
        name: "Distribution review",
        scope: { documentTypeKey: referenced.key },
      };
      try {
        await db.insert(user).values({
          id: userId,
          name: "Reviewer",
          email: `${userId}@review.test`,
        });
        await db.insert(organization).values({
          id: organizationId,
          slug: organizationId,
          name: "Review",
          createdAt: now,
        });
        await recordNewOrganizationAccessState(db, { organizationId, now });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          userId,
          organizationId,
          role: "owner",
          createdAt: now,
        });
        await db.insert(documentTypes).values([
          { ...target, organizationId },
          { ...referenced, organizationId },
        ]);
        await db.insert(playbookDefinitions).values({
          ...playbook,
          organizationId,
          positions: { version: 3, items: [] },
        });
        const database = markRlsDatabase(db);
        const scopedDb = createScopedDb(database, [], organizationId, userId);
        const input = (documentTypeId: SafeId<"documentType">) => {
          const request = new Request(
            `https://example.test/v1/document-types/${documentTypeId}`,
            { method: "DELETE" },
          );
          return createTestHandlerContext<
            Parameters<typeof deleteDocumentType.handler>[0]
          >({
            request,
            route: "/v1/document-types/:documentTypeId",
            user: { id: userId },
            session: { activeOrganizationId: organizationId },
            memberRole: sessionMemberRole("owner"),
            params: { documentTypeId },
            safeDb: createSafeDb(database, [], organizationId, userId),
            scopedDb,
            audit: createAuditRecorder({
              userId,
              organizationId,
              workspaceId: null,
              request,
              server: null,
            }),
          });
        };
        const scenario = {
          read: async () =>
            await scopedDb(async (tx) => ({
              types: new Set(
                await tx
                  .select({
                    id: documentTypes.id,
                    key: documentTypes.key,
                    label: documentTypes.label,
                  })
                  .from(documentTypes)
                  .where(eq(documentTypes.organizationId, organizationId)),
              ),
              playbooks: await tx
                .select({
                  id: playbookDefinitions.id,
                  name: playbookDefinitions.name,
                  scope: playbookDefinitions.scope,
                })
                .from(playbookDefinitions)
                .where(eq(playbookDefinitions.organizationId, organizationId)),
              events: await tx
                .select({
                  action: auditLogs.action,
                  resourceType: auditLogs.resourceType,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                  changes: auditLogs.changes,
                })
                .from(auditLogs)
                .where(eq(auditLogs.organizationId, organizationId)),
            })),
          before: {
            types: new Set([referenced, target]),
            playbooks: [playbook],
            events: [],
          },
          refused: input(referenced.id),
          refusal: {
            code: 409,
            response: {
              message:
                "In use by 1 playbook(s): Distribution review. Reassign them first.",
              retryable: false,
            },
          },
          retry: input(target.id),
          success: {},
          after: {
            types: new Set([referenced]),
            playbooks: [playbook],
            events: [
              {
                userId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
                resourceId: target.id,
                changes: {
                  deleted: {
                    old: { key: target.key, label: target.label },
                    new: null,
                  },
                },
              },
            ],
          },
        };
        await verify(scenario);
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
