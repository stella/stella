import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, templateClauses } from "@/api/db/schema";
import updateSlot from "@/api/handlers/templates/clause-slots/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSlot,
  "after an occupied slot is refused, renaming a template slot preserves its order, variant, pin and neighboring assignment",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({
        context,
        actorUserId,
        organizationId,
        read,
        before,
        link,
        sibling,
      }) => {
        const { templateId, id: linkId } = link;
        const neighbor = {
          id: createSafeId<"templateClause">(),
          templateId,
          clauseId: sibling.id,
          slotName: "notice",
          sortOrder: 1,
          clauseVariantId: null,
          clauseVariantLabel: null,
          clauseVersionId: null,
        };
        const { scopedDb } = context("owner");
        await scopedDb(async (tx) => {
          await tx
            .insert(templateClauses)
            .values({ ...neighbor, organizationId });
        });
        const input = (slotName: string) =>
          createTestHandlerContext<Parameters<typeof updateSlot.handler>[0]>({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/templates/${templateId}/clauses/${linkId}`,
                { method: "PATCH" },
              ),
            ),
            params: { templateId, linkId },
            body: v.parse(updateSlot.config.body, { slotName }),
          });
        const slotName = "duration";
        const resourceType = AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK;
        await verify({
          read: async () => {
            const saved = await read();
            const edits = await scopedDb(
              async (tx) =>
                await tx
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
                      eq(auditLogs.resourceType, resourceType),
                    ),
                  ),
            );
            return { ...saved, links: new Set(saved.links), edits };
          },
          before: { ...before, links: new Set([link, neighbor]), edits: [] },
          refused: input(neighbor.slotName),
          refusal: {
            code: 409,
            response: { message: "Slot name already in use" },
          },
          retry: input(slotName),
          success: { id: linkId, slotName },
          after: {
            ...before,
            links: new Set([{ ...link, slotName }, neighbor]),
            edits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: linkId,
                changes: { slotName: { old: link.slotName, new: slotName } },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
