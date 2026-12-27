import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, templates } from "@/api/db/schema";
import update from "@/api/handlers/templates/update";
import { createSafeId } from "@/api/lib/branded-types";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a template save made from an earlier reading",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ database: db, organizationId, userId, context }) => {
        const id = createSafeId<"template">();
        await db.insert(templates).values({
          id,
          organizationId,
          createdBy: userId,
          name: "Agreement",
          fileName: "Agreement.docx",
          s3Key: buildTemplateS3Key(organizationId, id),
          sizeBytes: 1,
        });
        const countWrites = async () =>
          await db.$count(auditLogs, eq(auditLogs.resourceId, id));
        const read = async () =>
          (await db.select().from(templates).where(eq(templates.id, id))).at(
            0,
          ) ?? panic("Missing template");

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
                  new Request(`https://example.test/v1/templates/${id}`, {
                    method: "POST",
                  }),
                  "/v1/templates/:templateId",
                ),
                params: { templateId: id },
                body: v.parse(update.config.body, {
                  expectedUpdatedAt,
                  name: value,
                }),
              }),
            ),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
