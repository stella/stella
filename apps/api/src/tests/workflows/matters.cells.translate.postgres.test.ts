import { spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";

import { auditLogs, fields, properties } from "@/api/db/schema";
import cellsTranslate from "@/api/handlers/workspaces/cells/translate";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as translationAi from "@/api/lib/document-translation/ai";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  cellsTranslate,
  "translating an AI column writes the writable row's answer and leaves the read-only row as it was",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        workspaceId,
        scopedDb,
        target,
        sibling,
      }) => {
        const SOURCE = "Lhůta k odvolání je 15 dnů.";
        const TRANSLATED = "The time limit for an appeal is 15 days.";
        const propertyId = createSafeId<"property">();
        const answer = (
          entityVersionId: typeof target.currentVersionId,
          value: string,
        ) => ({
          entityVersionId,
          content: { version: 1 as const, type: "text" as const, value },
        });
        await scopedDb(async (tx) => {
          await tx.insert(properties).values({
            id: propertyId,
            workspaceId,
            name: "Appeal deadline",
            status: "fresh",
            content: { version: 1, type: "text" },
            tool: {
              version: 1,
              type: "ai-model",
              prompt: "When does the appeal period end?",
            },
          });
          await tx.insert(fields).values(
            [target, sibling].map(({ currentVersionId }) => ({
              ...answer(currentVersionId, SOURCE),
              workspaceId,
              propertyId,
            })),
          );
        });
        const read = async () =>
          await scopedDb(async (tx) => ({
            answers: new Set(
              await tx
                .select({
                  entityVersionId: fields.entityVersionId,
                  content: fields.content,
                })
                .from(fields)
                .where(eq(fields.propertyId, propertyId)),
            ),
            events: await tx
              .select({
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.workspaceId, workspaceId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.FIELD),
                ),
              ),
          }));
        const input = (role: "owner" | "external") =>
          createTestHandlerContext<
            Parameters<typeof cellsTranslate.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/cells/translate`,
                { method: "POST" },
              ),
              "/v1/workspaces/:workspaceId/cells/translate",
            ),
            memberRole: sessionMemberRole(role),
            modelAdmission: testModelAdmission(organizationId),
            body: { targetLang: "en", propertyIds: [propertyId] },
          });
        // The model is the one boundary replaced: it answers each tagged
        // segment with the source swapped for its translation.
        const translator = spyOn(
          translationAi,
          "translateTaggedSegments",
        ).mockImplementation(
          async ({ segments }) =>
            await Promise.resolve(
              new Map(
                segments.map(({ id, taggedText }) => [
                  id,
                  taggedText.replace(SOURCE, () => TRANSLATED),
                ]),
              ),
            ),
        );
        try {
          await verify({
            read,
            before: {
              answers: new Set([
                answer(target.currentVersionId, SOURCE),
                answer(sibling.currentVersionId, SOURCE),
              ]),
              events: [],
            },
            refused: input("external"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input("owner"),
            success: {
              translated: 1,
              unchanged: 0,
              failed: 0,
              // The written row alone: its read-only sibling is not named.
              changedEntityIds: [target.id],
              nextCursor: null,
            },
            after: {
              answers: new Set([
                answer(target.currentVersionId, TRANSLATED),
                answer(sibling.currentVersionId, SOURCE),
              ]),
              events: [
                {
                  action: AUDIT_ACTION.UPDATE,
                  resourceId: `${target.currentVersionId}:${propertyId}`,
                },
              ],
            },
          });
        } finally {
          translator.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
