import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, clauses } from "@/api/db/schema";
import update from "@/api/handlers/clauses/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a clause save made from an earlier reading",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, organizationId, userId, context }) => {
        const id = createSafeId<"clause">();
        const clauseId = id;
        await db.insert(clauses).values({
          id: clauseId,
          organizationId,
          createdBy: userId,
          title: "Terms",
          body: [{ text: "Original" }],
        });
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, id));
        const read = async () =>
          (await db.select().from(clauses).where(eq(clauses.id, id))).at(0) ??
          panic("Missing clause");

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
                  new Request(`https://example.test/v1/clauses/${clauseId}`, {
                    method: "POST",
                  }),
                  "/v1/clauses/:clauseId",
                ),
                params: { clauseId: id },
                body: v.parse(update.config.body, {
                  expectedUpdatedAt,
                  body: [{ text: value }],
                  snapshotVersion: true,
                }),
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
