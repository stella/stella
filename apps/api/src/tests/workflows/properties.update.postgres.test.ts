import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { auditLogs, properties, propertyDependencies } from "@/api/db/schema";
import list from "@/api/handlers/properties/list";
import update from "@/api/handlers/properties/update";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  getExecutionPlanData,
  getPropertyExecutionPlan,
} from "@/api/lib/workflow/get-execution-plan";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "editing, replaying and renaming an extraction column keeps it scheduled before its dependent until recomputation",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        propertyIds,
        scopedDb,
        userId,
        context,
        read: readDocuments,
        before: documents,
      }) => {
        const source = propertyIds.at(0) ?? panic("Missing source");
        const propertyId = propertyIds.at(1) ?? panic("Missing summary");
        const downstream = createSafeId<"property">();
        const content = { type: "text", version: 1 } as const;
        const tool = { type: "ai-model", version: 1 } as const;
        const name = "Summary";
        const prompt = "Describe the parties";
        const dependency = (dependsOnPropertyId: typeof source) => ({
          dependsOnPropertyId,
          condition: null,
        });
        await scopedDb(async (tx) => {
          await tx
            .update(properties)
            .set({
              name,
              kinds: ["document"],
              tool: { ...tool, prompt: "Summarize\n" },
            })
            .where(eq(properties.id, propertyId));
          await tx.insert(properties).values({
            id: downstream,
            workspaceId,
            name: "Review",
            kinds: ["document"],
            content,
            status: "fresh",
            tool: { ...tool, prompt: "Review the summary\n" },
          });
          await tx.insert(propertyDependencies).values([
            { propertyId, workspaceId, ...dependency(source) },
            { propertyId: downstream, workspaceId, ...dependency(propertyId) },
          ]);
        });
        const url = `https://example.test/v1/properties/${workspaceId}`;
        const open = async () =>
          await scopedDb(async (tx) => {
            const row = await tx.query.properties.findFirst({
              columns: { updatedAt: true },
              where: { id: { eq: propertyId } },
            });
            return row?.updatedAt.toISOString() ?? panic("Missing column");
          });
        const opened = await open();
        const input = (
          dependsOn: typeof source,
          columnName = name,
          expectedUpdatedAt = opened,
        ) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context(
              new Request(`${url}/property/${propertyId}`, { method: "POST" }),
              "/v1/properties/:workspaceId/property/:propertyId",
            ),
            params: { workspaceId, propertyId },
            body: v.parse(update.config.body, {
              name: columnName,
              expectedUpdatedAt,
              content,
              tool: { ...tool, prompt, dependencies: [dependency(dependsOn)] },
            }),
          });
        const read = async () => {
          const rows = await list.handler(
            createTestHandlerContext<Parameters<typeof list.handler>[0]>({
              ...context(new Request(url), "/v1/properties/:workspaceId"),
              params: { workspaceId },
            }),
          );
          ok(!isHttpStatusResponse(rows));
          const plan = getPropertyExecutionPlan(
            await getExecutionPlanData(workspaceId, scopedDb),
          );
          ok(plan.isOk());
          return {
            documents: await readDocuments(),
            columns: new Set(
              rows.map((row) => ({
                id: row.id,
                name: row.name,
                status: row.status,
                prompt: row.tool.type === "ai-model" ? row.tool.prompt : null,
                dependencies: row.tool.dependencies,
              })),
            ),
            scheduled: plan.value
              .filter((level) => level.length > 0)
              .map((level) =>
                level.flatMap((batch) =>
                  batch.properties.map((property) => property.id),
                ),
              ),
            events: await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    resourceId: auditLogs.resourceId,
                    resourceType: auditLogs.resourceType,
                    userId: auditLogs.userId,
                    action: auditLogs.action,
                  })
                  .from(auditLogs)
                  .where(eq(auditLogs.workspaceId, workspaceId)),
            ),
          };
        };
        const manual = {
          id: source,
          name: source,
          status: "fresh",
          prompt: null,
          dependencies: [],
        };
        const summary = {
          id: propertyId,
          name,
          status: "fresh",
          prompt: "<p>Summarize</p>",
          dependencies: [dependency(source)],
        };
        const review = {
          id: downstream,
          name: "Review",
          status: "fresh",
          prompt: "<p>Review the summary</p>",
          dependencies: [dependency(propertyId)],
        };
        const event = {
          resourceId: propertyId,
          userId,
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PROPERTY,
        };
        const pending = (columnName: string) =>
          new Set([
            manual,
            {
              ...summary,
              name: columnName,
              status: "stale",
              prompt: `<p>${prompt}</p>`,
            },
            { ...review, status: "stale" },
          ]);
        const after = {
          documents,
          columns: pending(name),
          scheduled: [[propertyId], [downstream]],
          events: [event],
        };
        await verify({
          read,
          before: {
            documents,
            columns: new Set([manual, summary, review]),
            scheduled: [],
            events: [],
          },
          refused: input(downstream),
          refusal: {
            code: 422,
            response: { message: "Circular dependency detected" },
          },
          retry: () => input(source),
          replay: {
            code: 409,
            response: {
              code: "version_conflict",
              message:
                "Property changed while it was being edited; reload and try again",
            },
          },
          success: {},
          after,
        });
        const renamed = "Parties";
        deepStrictEqual(
          await update.handler(input(source, renamed, await open())),
          {},
        );
        deepStrictEqual(await read(), {
          ...after,
          columns: pending(renamed),
          events: [event, event],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
