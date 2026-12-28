import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { auditLogs, fields } from "@/api/db/schema";
import subject from "@/api/handlers/fields/upsert";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  subject,
  "replacing a cell checks the field read before editing",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, context, target, propertyIds }) => {
        const propertyId = propertyIds.at(0) ?? panic("Missing property");
        const read = async () =>
          (
            await db
              .select()
              .from(fields)
              .where(
                and(
                  eq(fields.entityVersionId, target.currentVersionId),
                  eq(fields.propertyId, propertyId),
                ),
              )
          ).at(0) ?? panic("Missing fields fixture");
        const countWrites = async () =>
          await db.$count(
            auditLogs,
            eq(
              auditLogs.resourceId,
              `${target.currentVersionId}:${propertyId}`,
            ),
          );
        await verify({
          read: async () => ({
            saved: await read(),
            writes: await countWrites(),
          }),
          countWrites,
          open: async () => {
            const row = await read();
            return row.id;
          },
          write: async (value, opened) =>
            await subject.handler(
              createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
                ...context(
                  new Request("https://example.test/v1/fields/:workspaceId", {
                    method: "POST",
                  }),
                  "/v1/fields/:workspaceId",
                ),

                body: {
                  expectedFieldId: opened,
                  entityId: target.id,
                  propertyId,
                  content: { version: 1, type: "text", value },
                },
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
