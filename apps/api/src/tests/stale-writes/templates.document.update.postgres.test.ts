import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import { auditLogs, templates } from "@/api/db/schema";
import update from "@/api/handlers/templates/document/update";
import { createSafeId } from "@/api/lib/branded-types";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";

testRefusesStaleWrite(
  update,
  "a template document save made from an earlier reading",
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
        const storage = startFakeS3();
        try {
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
                      `https://example.test/v1/templates/${id}/document`,
                      { method: "POST" },
                    ),
                    "/v1/templates/:templateId/document",
                  ),
                  params: { templateId: id },
                  body: v.parse(update.config.body, {
                    expectedUpdatedAt,
                    file: new File(
                      [
                        await createDocx(
                          createEmptyDocument({
                            initialText: value,
                            preset: createStellaStyleDocumentPreset(),
                          }),
                        ),
                      ],
                      "Template.docx",
                      { type: DOCX_MIME_TYPE },
                    ),
                  }),
                }),
              ),
          });
        } finally {
          storage.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
