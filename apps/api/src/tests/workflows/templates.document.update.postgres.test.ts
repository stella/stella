import { setSystemTime } from "bun:test";
import { asc, eq } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createDocx, createEmptyDocument } from "@stll/folio-core/server";

import { templates, templateVersions } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import save from "@/api/handlers/templates/document/update";
import { createSafeId } from "@/api/lib/branded-types";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  save,
  "a saved document becomes the next version and the earlier one stays",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ db, context, organizationId, actorUserId }) => {
        const templateId = createSafeId<"template">();
        const s3Key = buildTemplateS3Key(organizationId, templateId);
        const manifest = { version: 1 as const, fields: [] };
        const original = await createDocx(
          createEmptyDocument({ initialText: "Between the parties" }),
        );
        const edited = await createDocx(
          createEmptyDocument({
            initialText: "Between {{party}} and the firm",
          }),
        );
        const stamp = new Date("2026-01-02T09:00:00Z");
        const updatedAt = new Date("2026-01-02T10:00:00Z");
        await db.insert(templates).values({
          id: templateId,
          organizationId,
          createdBy: actorUserId,
          name: "Lease",
          fileName: "Lease.docx",
          s3Key,
          sizeBytes: original.byteLength,
          manifest,
          currentVersion: 1,
          updatedAt: stamp,
        });
        await db.insert(templateVersions).values({
          id: createSafeId<"templateVersion">(),
          organizationId,
          templateId,
          version: 1,
          s3Key,
          manifest,
          fieldCount: 0,
          createdBy: actorUserId,
        });
        const store = startFakeS3();
        const input = (id: typeof templateId) =>
          createTestHandlerContext<Parameters<typeof save.handler>[0]>({
            ...context(
              "owner",
              new Request(`https://example.test/v1/templates/${id}/document`, {
                method: "POST",
              }),
            ),
            params: { templateId: id },
            body: v.parse(save.config.body, {
              expectedUpdatedAt: stamp.toISOString(),
              file: new File([edited], "Lease.docx", { type: DOCX_MIME_TYPE }),
            }),
          });
        try {
          store.put(
            envBase.S3_BUCKET,
            s3Key,
            new Uint8Array(original),
            DOCX_MIME_TYPE,
          );
          setSystemTime(updatedAt);
          await verify({
            read: async () => ({
              template: await db
                .select({
                  currentVersion: templates.currentVersion,
                  fieldCount: templates.fieldCount,
                  updatedBy: templates.updatedBy,
                })
                .from(templates)
                .where(eq(templates.id, templateId)),
              versions: await db
                .select({
                  version: templateVersions.version,
                  fieldCount: templateVersions.fieldCount,
                })
                .from(templateVersions)
                .where(eq(templateVersions.templateId, templateId))
                .orderBy(asc(templateVersions.version)),
            }),
            before: {
              template: [{ currentVersion: 1, fieldCount: 0, updatedBy: null }],
              versions: [{ version: 1, fieldCount: 0 }],
            },
            refused: input(createSafeId<"template">()),
            refusal: {
              code: 404,
              response: {
                code: "template_not_found",
                message: "Template not found",
              },
            },
            retry: input(templateId),
            success: {
              id: templateId,
              name: "Lease",
              fieldCount: 1,
              updatedAt,
            },
            after: {
              template: [
                { currentVersion: 2, fieldCount: 1, updatedBy: actorUserId },
              ],
              versions: [
                { version: 1, fieldCount: 0 },
                { version: 2, fieldCount: 1 },
              ],
            },
          });
        } finally {
          setSystemTime();
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
