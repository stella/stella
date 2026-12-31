import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, playbookDefinitions } from "@/api/db/schema";
import update from "@/api/handlers/playbooks/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a playbookDefinition save made from an earlier reading",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, organizationId, context }) => {
        const id = createSafeId<"playbookDefinition">();
        await db.insert(playbookDefinitions).values({
          id,
          organizationId,
          name: "Review",
          positions: { version: 3, items: [] },
        });
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, id));
        const read = async () =>
          (
            await db
              .select()
              .from(playbookDefinitions)
              .where(eq(playbookDefinitions.id, id))
          ).at(0) ?? panic("Missing playbookDefinition");

        await verify({
          read: async () => ({
            row: await read(),
            writes: await countWrites(),
          }),
          open: async () => (await read()).updatedAt.toISOString(),
          countWrites,
          write: async (value, expectedUpdatedAt) =>
            await update.handler(
              createTestHandlerContext<Parameters<typeof update.handler>[0]>({
                ...context(
                  new Request(`https://example.test/v1/playbooks/${id}`, {
                    method: "PUT",
                  }),
                  "/v1/playbooks/:playbookId",
                ),
                params: { playbookId: id },
                body: v.parse(update.config.body, {
                  expectedUpdatedAt,
                  name: value,
                  positions: { version: 3, items: [] },
                }),
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
