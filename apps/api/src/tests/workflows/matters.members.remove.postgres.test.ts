import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { DAY_IN_MS } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import removeMember from "@/api/handlers/workspaces/members/remove";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { ASSIGNEE_WITHOUT_ACCESS_MESSAGE } from "@/api/lib/tasks/assignment-membership";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  seedMemberRemovalMatter,
  seedMemberRemovalOrganization,
} from "@/api/tests/helpers/member-removal-matter";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeMember,
  "removal transfers active work and revokes only this matter's session while retaining its checkpoint",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const owner = mintAuthProviderId<"user">();
      const editor = mintAuthProviderId<"user">();
      try {
        await db.insert(user).values(
          [owner, editor].map((id) => ({
            id,
            name: "Reviewer",
            email: `${id}@review.test`,
          })),
        );
        const now = await seedMemberRemovalOrganization(db, organizationId);
        await recordNewOrganizationAccessState(db, { organizationId, now });
        await db.insert(member).values([
          {
            id: mintAuthProviderIdValue(),
            userId: owner,
            organizationId,
            role: "owner",
            createdAt: now,
          },
          {
            id: mintAuthProviderIdValue(),
            userId: editor,
            organizationId,
            role: "member",
            createdAt: now,
          },
        ]);
        const actors = { organizationId, owner, editor, now };
        const target = await seedMemberRemovalMatter(db, actors);
        const sibling = await seedMemberRemovalMatter(db, actors);
        const { workspaceId } = target;
        const scope = [workspaceId, sibling.workspaceId];
        const database = markRlsDatabase(db);
        const scopedDb = createScopedDb(database, scope, organizationId, owner);
        const input = (reassignTo: SafeId<"user">) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}/members/${editor}`,
            { method: "DELETE" },
          );
          return createTestHandlerContext<
            Parameters<typeof removeMember.handler>[0]
          >({
            request,
            route: "/v1/workspaces/:workspaceId/members/:userId",
            workspaceId,
            memberRole: sessionMemberRole("owner"),
            session: { activeOrganizationId: organizationId },
            user: { id: owner },
            safeDb: createSafeDb(database, scope, organizationId, owner),
            scopedDb,
            audit: createAuditRecorder({
              organizationId,
              workspaceId,
              userId: owner,
              request,
              server: null,
            }),
            params: { workspaceId, userId: editor },
            body: { reassign_to: reassignTo },
          });
        };
        const retained = [target.steward, sibling.steward, sibling.membership];
        // Cleanup keys and timestamps are intentionally hidden from the application role.
        const readIntents = async () => {
          const rows = await db
            .select({
              objectKey: bufferObjectCleanupIntents.objectKey,
              status: bufferObjectCleanupIntents.status,
              nextAttemptAt: bufferObjectCleanupIntents.nextAttemptAt,
              closedAt: desktopEditSessions.closedAt,
            })
            .from(bufferObjectCleanupIntents)
            .leftJoin(
              desktopEditSessions,
              eq(
                desktopEditSessions.workspaceId,
                bufferObjectCleanupIntents.workspaceId,
              ),
            )
            .where(
              eq(bufferObjectCleanupIntents.organizationId, organizationId),
            );
          return rows.map(({ nextAttemptAt, closedAt, ...intent }) => ({
            ...intent,
            retention: closedAt && nextAttemptAt.getTime() - closedAt.getTime(),
          }));
        };
        const scenario = {
          read: async () => ({
            intents: await readIntents(),
            ...(await scopedDb(async (tx) => ({
              memberships: new Set(
                await tx
                  .select({
                    id: workspaceMembers.id,
                    workspaceId: workspaceMembers.workspaceId,
                    userId: workspaceMembers.userId,
                  })
                  .from(workspaceMembers)
                  .where(inArray(workspaceMembers.workspaceId, scope)),
              ),
              sessions: new Set(
                await tx
                  .select({
                    id: desktopEditSessions.id,
                    workspaceId: desktopEditSessions.workspaceId,
                    entityId: desktopEditSessions.entityId,
                    propertyId: desktopEditSessions.propertyId,
                    baseVersionId: desktopEditSessions.baseVersionId,
                    createdBy: desktopEditSessions.createdBy,
                    status: desktopEditSessions.status,
                    checkpointFileId: desktopEditSessions.checkpointFileId,
                    checkpointSha256Hex:
                      desktopEditSessions.checkpointSha256Hex,
                    checkpointSizeBytes:
                      desktopEditSessions.checkpointSizeBytes,
                    checkpointUpdatedAt:
                      desktopEditSessions.checkpointUpdatedAt,
                    finalizedVersionId: desktopEditSessions.finalizedVersionId,
                    closed: isNotNull(desktopEditSessions.closedAt),
                  })
                  .from(desktopEditSessions)
                  .where(inArray(desktopEditSessions.workspaceId, scope)),
              ),
              work: new Set(
                await tx
                  .select({
                    workspaceId: workObligations.workspaceId,
                    entityId: workObligations.entityId,
                    status: workObligations.status,
                    ownerUserId: workObligations.ownerUserId,
                    acknowledgedByUserId: workObligations.acknowledgedByUserId,
                    acknowledgedAt: workObligations.acknowledgedAt,
                  })
                  .from(workObligations)
                  .where(inArray(workObligations.workspaceId, scope)),
              ),
              events: new Set(
                await tx
                  .select({
                    workspaceId: auditLogs.workspaceId,
                    action: auditLogs.action,
                    resourceId: auditLogs.resourceId,
                    resourceType: auditLogs.resourceType,
                    userId: auditLogs.userId,
                  })
                  .from(auditLogs)
                  .where(
                    and(
                      eq(auditLogs.organizationId, organizationId),
                      inArray(auditLogs.workspaceId, scope),
                    ),
                  ),
              ),
            }))),
          }),
          before: {
            intents: [],
            memberships: new Set([...retained, target.membership]),
            sessions: new Set([target.session, sibling.session]),
            work: new Set([target.work, sibling.work]),
            events: new Set(),
          },
          refused: input(editor),
          refusal: {
            code: 400,
            response: { message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE },
          },
          retry: input(owner),
          success: { id: target.membership.id },
          after: {
            intents: [
              {
                objectKey: createFileKey({
                  fileId: target.session.checkpointFileId,
                  mimeType: DOCX_MIME_TYPE,
                  workspaceId,
                  organizationId,
                }),
                status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
                retention: 30 * DAY_IN_MS,
              },
            ],
            memberships: new Set(retained),
            sessions: new Set([
              sibling.session,
              { ...target.session, status: "revoked", closed: true },
            ]),
            work: new Set([
              sibling.work,
              {
                workspaceId,
                entityId: target.work.entityId,
                status: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
                ownerUserId: owner,
                acknowledgedByUserId: null,
                acknowledgedAt: null,
              },
            ]),
            events: new Set([
              {
                workspaceId,
                userId: owner,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER,
                resourceId: target.membership.id,
              },
              {
                workspaceId,
                userId: owner,
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
                resourceId: target.work.entityId,
              },
            ]),
          },
        };
        await verify(scenario);
      } finally {
        await db
          .delete(bufferObjectCleanupIntents)
          .where(eq(bufferObjectCleanupIntents.organizationId, organizationId));
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(inArray(user.id, [owner, editor]));
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
