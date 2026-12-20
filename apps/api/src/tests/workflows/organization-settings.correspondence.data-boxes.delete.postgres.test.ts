import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  correspondence,
  correspondenceSources,
  organizationSettings,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import removeOrganizationDataBox from "@/api/handlers/organization-settings/correspondence/data-boxes/delete";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { readCorrespondenceChannel } from "@/api/lib/email/correspondence/provenance";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  envelope,
  fileMessage,
  FIRM_BOX,
} from "@/api/tests/helpers/data-box-message";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  removeOrganizationDataBox,
  "removing a data box reclassifies filed messages without rewriting the envelope or source",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const {
        organizationId,
        actorUserId: owner,
        targetUserId: member,
        cleanup,
      } = await seedMemberBillingScaling(db, 2);
      try {
        const workspaceId = createSafeId<"workspace">();
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Review",
          reference: workspaceId,
        });
        const database = markRlsDatabase(db);
        const scope = createScopedDb(
          database,
          [workspaceId],
          organizationId,
          owner,
        );
        const settingsId = createSafeId<"organizationSettings">();
        const boxIds = ["box0001", FIRM_BOX, "box0002"];
        const retained = ["box0001", "box0002"];
        const { id, sourceEntityId } = await scope(async (tx) => {
          await tx
            .insert(organizationSettings)
            .values({ id: settingsId, organizationId, dataBoxIds: boxIds });
          return await fileMessage({
            tx,
            organizationId,
            workspaceId,
            createdBy: owner,
          });
        });
        const remove = (userId: typeof owner) =>
          createTestHandlerContext<
            Parameters<typeof removeOrganizationDataBox.handler>[0]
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
              request: new Request("https://example.test/data-boxes", {
                method: "DELETE",
              }),
              server: null,
            }),
            params: v.parse(removeOrganizationDataBox.config.params, {
              boxId: FIRM_BOX.toUpperCase(),
            }),
          });
        const read = async () =>
          await scope(async (tx) => {
            const [settings] = await tx
              .select({
                id: organizationSettings.id,
                boxIds: organizationSettings.dataBoxIds,
              })
              .from(organizationSettings)
              .where(eq(organizationSettings.organizationId, organizationId));
            const [filed] = await tx
              .select({
                id: correspondence.id,
                sourceEntityId: correspondence.sourceEntityId,
                channel: correspondence.channel,
                certifiedEmail: correspondence.certifiedEmail,
                direction: correspondence.direction,
                dataBox: correspondence.dataBox,
              })
              .from(correspondence)
              .where(
                and(
                  eq(correspondence.workspaceId, workspaceId),
                  eq(correspondence.id, id),
                ),
              );
            if (!settings || !filed) {
              return panic("Expected inventory and filed message");
            }
            const projected = readCorrespondenceChannel(filed, settings.boxIds);
            return {
              settings,
              filed,
              direction: projected.direction,
              basis: projected.dataBox?.directionBasis,
              sources: await tx
                .select({
                  id: correspondenceSources.correspondenceId,
                  entityId: correspondenceSources.entityId,
                })
                .from(correspondenceSources)
                .where(eq(correspondenceSources.workspaceId, workspaceId)),
              events: await tx
                .select({
                  userId: auditLogs.userId,
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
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
            };
          });
        type Inventory = Awaited<ReturnType<typeof read>>;
        const before = {
          settings: { id: settingsId, boxIds },
          filed: {
            id,
            sourceEntityId,
            channel: "data_box",
            certifiedEmail: null,
            direction: null,
            dataBox: envelope,
          },
          sources: [{ id, entityId: sourceEntityId }],
          direction: "out",
          basis: "organization_sender",
          events: [],
        } satisfies Inventory;
        const success = { boxIds: retained };
        const after = {
          ...before,
          settings: { id: settingsId, boxIds: retained },
          direction: "in",
          basis: "unknown",
          events: [
            {
              userId: owner,
              action: AUDIT_ACTION.UPDATE,
              resourceId: organizationId,
              changes: { dataBoxIds: { old: boxIds, new: retained } },
            },
          ],
        } satisfies Inventory;
        await verify({
          read,
          before,
          refused: remove(member),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: remove(owner),
          success,
          after,
        });
        expect(await removeOrganizationDataBox.handler(remove(owner))).toEqual(
          success,
        );
        expect(await read()).toEqual(after);
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
