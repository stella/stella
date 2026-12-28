import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { auditLogs, entities } from "@/api/db/schema";
import subject from "@/api/handlers/tasks/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";

testRefusesStaleWrite(
  subject,
  "changing a task checks the opened version before recording an edit",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({ database: db, context, writable }) => {
        const taskId = writable.task.id;
        const read = async () =>
          (await db.select().from(entities).where(eq(entities.id, taskId))).at(
            0,
          ) ?? panic("Missing entities fixture");
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, taskId));
        await verify({
          read: async () => ({
            saved: await read(),
            writes: await countWrites(),
          }),
          countWrites,
          open: async () => {
            const row = await read();
            return (row.updatedAt ?? row.createdAt).toISOString();
          },
          write: async (value, opened) =>
            await subject.handler(
              createTestHandlerContext<Parameters<typeof subject.handler>[0]>({
                ...context(
                  new Request("https://example.test/v1/tasks/:workspaceId", {
                    method: "PATCH",
                  }),
                  "/v1/tasks/:workspaceId",
                ),

                body: { expectedUpdatedAt: opened, taskId, name: value },
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
