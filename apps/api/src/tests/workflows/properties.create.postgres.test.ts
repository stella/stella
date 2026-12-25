import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { properties } from "@/api/db/schema";
import addColumn from "@/api/handlers/properties/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  addColumn,
  "a file column sent twice is added once, and a column that reads an unknown one is refused",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const { testDb } = fixture;
      const { context, trailOf, workspaceId } = matterActor(fixture);
      const name = "Documents";
      const input = (body: v.InferInput<typeof addColumn.config.body>) =>
        createTestHandlerContext<Parameters<typeof addColumn.handler>[0]>({
          ...context({ method: "PUT", route: "/v1/properties/:workspaceId" }),
          params: { workspaceId },
          body: v.parse(addColumn.config.body, body),
        });
      await verify({
        read: async () => {
          const saved = await testDb
            .select({ id: properties.id, status: properties.status })
            .from(properties)
            .where(
              and(
                eq(properties.workspaceId, workspaceId),
                eq(properties.name, name),
              ),
            );
          const { events } = await trailOf(saved.map(({ id }) => id));
          return { saved, events };
        },
        before: { saved: [], events: [] },
        refused: input({
          name,
          contentType: "text",
          toolType: "ai-model",
          prompt: "Which law governs it?",
          dependencies: [
            {
              dependsOnPropertyId: createSafeId<"property">(),
              condition: null,
            },
          ],
        }),
        refusal: {
          code: 422,
          response: { message: "Dependency property not found" },
        },
        retry: () => input({ name, contentType: "file" }),
        replay: "stored-response",
        seededIds: [],
        created: (id) => ({
          saved: [{ id, status: "fresh" }],
          events: [
            {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.PROPERTY,
              resourceId: id,
            },
          ],
        }),
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
