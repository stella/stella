import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, clauses, clauseVariants } from "@/api/db/schema";
import update from "@/api/handlers/clauses/variants/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a clauseVariant save made from an earlier reading",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, organizationId, userId, context }) => {
        const id = createSafeId<"clauseVariant">();
        const clauseId = createSafeId<"clause">();
        await db.insert(clauses).values({
          id: clauseId,
          organizationId,
          createdBy: userId,
          title: "Terms",
          body: [{ text: "Original" }],
        });
        await db.insert(clauseVariants).values({
          id,
          organizationId,
          clauseId,
          label: "Alternative",
          body: [{ text: "Original" }],
        });
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, id));
        const read = async () =>
          (
            await db
              .select()
              .from(clauseVariants)
              .where(eq(clauseVariants.id, id))
          ).at(0) ?? panic("Missing clauseVariant");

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
                  new Request(
                    `https://example.test/v1/clauses/${clauseId}/variants/${id}`,
                    { method: "POST" },
                  ),
                  "/v1/clauses/:clauseId/variants/:variantId",
                ),
                params: { clauseId, variantId: id },
                body: v.parse(update.config.body, {
                  expectedUpdatedAt,
                  label: value,
                }),
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
