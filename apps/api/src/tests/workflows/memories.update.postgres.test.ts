import { and, asc, eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  aiMemories,
  auditLogs,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updateMemory from "@/api/handlers/memories/update";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateMemory,
  "an archived memory refuses an edit, then returns to use unchanged",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const createdAt = new Date("2026-01-01T00:00:00Z");
      const archivedText = "Use numbered paragraphs";
      const neighbourText = "Draft in British English";
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const memoryId = createSafeId<"aiMemory">();
      const neighbourId = createSafeId<"aiMemory">();
      try {
        await db.insert(user).values({
          id: userId,
          name: "Memory owner",
          email: `${userId}@example.test`,
          emailVerified: true,
        });
        await db.insert(organization).values({
          id: organizationId,
          name: "Memory update",
          slug: organizationId,
          createdAt,
        });
        await db.insert(organizationAccessStates).values({
          organizationId,
          state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt,
        });
        await db.insert(aiMemories).values([
          {
            id: memoryId,
            organizationId,
            scope: "user",
            userId,
            kind: "preference",
            content: archivedText,
            source: "user",
            status: "archived",
            archivedAt: createdAt,
            dedupKey: sha256Hex(memoryId),
            createdBy: userId,
          },
          {
            id: neighbourId,
            organizationId,
            scope: "user",
            userId,
            kind: "preference",
            content: neighbourText,
            source: "user",
            status: "archived",
            archivedAt: createdAt,
            dedupKey: sha256Hex(neighbourId),
            createdBy: userId,
          },
        ]);

        const input = (body: { content: string } | { status: "active" }) =>
          createTestHandlerContext<Parameters<typeof updateMemory.handler>[0]>({
            scopedDb: NO_DB,
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request: new Request("https://example.test/memories", {
                method: "PATCH",
              }),
              server: null,
            }),
            featureAccessSnapshot: createFeatureAccessSnapshot({
              organizationId,
              userId,
              decisions: new Map([
                [
                  AI_MEMORY_FEATURE_ID,
                  decideFeatureAccess({
                    registry: FEATURE_REGISTRY,
                    featureId: AI_MEMORY_FEATURE_ID,
                    organizationId,
                    userId,
                    membership: true,
                    user: {
                      email: `${userId}@example.test`,
                      emailVerified: true,
                    },
                    grants: {},
                  }),
                ],
              ]),
            }),
            getAccessibleWorkspaces: async () => [],
            memberRole: sessionMemberRole("member"),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            params: { memoryId },
            safeDb: createSafeDb(
              markRlsDatabase(db),
              [],
              organizationId,
              userId,
            ),
            body,
          });

        const readMemory = async (id: typeof memoryId) =>
          (
            await db
              .select({
                content: aiMemories.content,
                status: aiMemories.status,
                archivedAt: aiMemories.archivedAt,
              })
              .from(aiMemories)
              .where(eq(aiMemories.id, id))
          ).at(0);

        const archived = {
          content: archivedText,
          status: "archived",
          archivedAt: createdAt,
        };
        const neighbour = { ...archived, content: neighbourText };
        await verify({
          before: { memory: archived, neighbour, events: [] },
          read: async () => ({
            memory: await readMemory(memoryId),
            neighbour: await readMemory(neighbourId),
            events: await db
              .select({
                actor: auditLogs.userId,
                action: auditLogs.action,
                target: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AI_MEMORY),
                ),
              )
              .orderBy(asc(auditLogs.createdAt)),
          }),
          refused: input({ content: "Use lettered paragraphs" }),
          refusal: {
            code: 409,
            response: {
              message: "Archived memories must be restored before editing",
            },
          },
          retry: input({ status: "active" }),
          success: { id: memoryId },
          after: {
            memory: {
              content: archivedText,
              status: "active",
              archivedAt: null,
            },
            neighbour,
            events: [
              {
                actor: userId,
                action: AUDIT_ACTION.UPDATE,
                target: memoryId,
              },
            ],
          },
        });
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
