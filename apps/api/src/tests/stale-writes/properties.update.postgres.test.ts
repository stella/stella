import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { auditLogs, properties } from "@/api/db/schema";
import subject from "@/api/handlers/properties/update";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  subject,
  "changing a column checks its opened definition",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, context, workspaceId, propertyIds }) => {
        const propertyId = propertyIds.at(0) ?? panic("Missing property");
        const read = async () =>
          (
            await db
              .select()
              .from(properties)
              .where(eq(properties.id, propertyId))
          ).at(0) ?? panic("Missing properties fixture");
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, propertyId));
        await verify({
          read: async () => ({
            saved: await read(),
            writes: await countWrites(),
          }),
          countWrites,
          open: async () => {
            const row = await read();
            return row.updatedAt.toISOString();
          },
          write: async (value, opened) =>
            await subject.handler(
              createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
                ...context(
                  new Request(
                    "https://example.test/v1/properties/:workspaceId/property/:propertyId",
                    { method: "POST" },
                  ),
                  "/v1/properties/:workspaceId/property/:propertyId",
                ),
                params: { workspaceId, propertyId },
                body: {
                  expectedUpdatedAt: opened,
                  name: value,
                  content: { version: 1, type: "text" },
                  tool: { version: 1, type: "manual-input" },
                },
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
