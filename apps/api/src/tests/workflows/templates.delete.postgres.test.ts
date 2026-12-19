import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  templateDeletionCleanupRequests,
  templates,
  templateVersions,
} from "@/api/db/schema";
import deleteTemplate from "@/api/handlers/templates/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteTemplate,
  "template removal preserves clauses and queues each current and historical file once",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({
        db,
        context,
        organizationId,
        actorUserId,
        link,
        read,
        before,
      }) => {
        const { templateId } = link;
        const current = `${organizationId}/templates/${templateId}.docx`;
        const historical = `${organizationId}/templates/${templateId}/write-${createSafeId<"templateVersion">()}.docx`;
        const versions = [historical, current].map((s3Key, index) => ({
          id: createSafeId<"templateVersion">(),
          templateId,
          organizationId,
          version: index + 1,
          s3Key,
          createdBy: actorUserId,
        }));
        await db.insert(templateVersions).values(versions);
        const input = (role: "owner" | "intern") =>
          createTestHandlerContext<
            Parameters<typeof deleteTemplate.handler>[0]
          >({
            ...context(role),
            params: v.parse(deleteTemplate.config.params, { templateId }),
          });
        const cleanupScope = eq(
          templateDeletionCleanupRequests.organizationId,
          organizationId,
        );
        try {
          const scenario = {
            read: async () => ({
              library: await read(),
              templates: await db
                .select({ id: templates.id, s3Key: templates.s3Key })
                .from(templates)
                .where(eq(templates.organizationId, organizationId)),
              versions: new Set(
                (
                  await db
                    .select({ key: templateVersions.s3Key })
                    .from(templateVersions)
                    .where(eq(templateVersions.organizationId, organizationId))
                ).map(({ key }) => key),
              ),
              cleanup: (
                await db
                  .select({
                    keys: templateDeletionCleanupRequests.s3Keys,
                    status: templateDeletionCleanupRequests.status,
                  })
                  .from(templateDeletionCleanupRequests)
                  .where(cleanupScope)
              ).map(({ keys, status }) => ({ keys: keys.toSorted(), status })),
              events: await db
                .select({
                  action: auditLogs.action,
                  resourceType: auditLogs.resourceType,
                  userId: auditLogs.userId,
                  resourceId: auditLogs.resourceId,
                })
                .from(auditLogs)
                .where(eq(auditLogs.resourceId, templateId)),
            }),
            before: {
              library: before,
              templates: [{ id: templateId, s3Key: current }],
              versions: new Set([historical, current]),
              cleanup: [],
              events: [],
            },
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input("owner"),
            success: {},
            after: {
              library: { ...before, links: [] },
              templates: [],
              versions: new Set(),
              cleanup: [
                { keys: [current, historical].toSorted(), status: "pending" },
              ],
              events: [
                {
                  action: AUDIT_ACTION.DELETE,
                  resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
                  userId: actorUserId,
                  resourceId: templateId,
                },
              ],
            },
          };
          await verify(scenario);
        } finally {
          await db.delete(templateDeletionCleanupRequests).where(cleanupScope);
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
