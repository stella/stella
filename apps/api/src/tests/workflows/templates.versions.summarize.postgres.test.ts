import { templates, templateVersions } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import summarize from "@/api/handlers/templates/versions/summarize";
import { createSafeId } from "@/api/lib/branded-types";
import { buildTemplateWriteS3Key } from "@/api/lib/templates/storage-keys";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryActors } from "@/api/tests/helpers/library-actors";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { withSummaryModel } from "@/api/tests/helpers/template-summary-model";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  summarize,
  "after a missing version, a summary compares the third notice period with its immediate predecessor",
  async (verify, databaseUrl) => {
    await withLibraryActors(
      databaseUrl,
      async ({ organizationId, actorUserId, scope, context }) => {
        const templateId = createSafeId<"template">();
        const snapshot = (version: number) => {
          const id = createSafeId<"templateVersion">();
          return {
            id,
            templateId,
            organizationId,
            createdBy: actorUserId,
            version,
            scanState: "scanned" as const,
            s3Key: buildTemplateWriteS3Key({
              organizationId,
              templateId,
              writeId: id,
            }),
          };
        };
        const first = snapshot(1);
        const previous = snapshot(2);
        const current = snapshot(3);
        const request = (versionId: typeof current.id) =>
          createTestHandlerContext<Parameters<typeof summarize.handler>[0]>({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/templates/${templateId}/versions/${versionId}/summarize`,
                { method: "POST" },
              ),
            ),
            params: { templateId, versionId },
          });
        const summary = "The notice period increases from 14 to 30 days.";
        await withSummaryModel(summary, async (prompts, store) => {
          const docx = async (days: number) =>
            await minimalDocx(
              `<w:p><w:r><w:t>Notice period: ${days} days.</w:t></w:r></w:p>`,
            );
          const latest = await docx(30);
          store.put(envBase.S3_BUCKET, first.s3Key, await docx(7));
          store.put(envBase.S3_BUCKET, previous.s3Key, await docx(14));
          store.put(envBase.S3_BUCKET, current.s3Key, latest);
          await scope(async (tx) => {
            await tx.insert(templates).values({
              id: templateId,
              organizationId,
              createdBy: actorUserId,
              name: "Lease",
              fileName: "Lease.docx",
              currentVersion: current.version,
              s3Key: current.s3Key,
              sizeBytes: latest.byteLength,
              scanState: current.scanState,
            });
            await tx
              .insert(templateVersions)
              .values([first, previous, current]);
          });
          await verify({
            read: async () =>
              prompts.map((prompt) => ({
                oldest: prompt.includes("Notice period: 7 days."),
                removed: prompt.includes("- Notice period: 14 days."),
                added: prompt.includes("+ Notice period: 30 days."),
              })),
            before: [],
            refused: request(createSafeId<"templateVersion">()),
            refusal: {
              code: 404,
              response: { code: "not_found", message: "Version not found" },
            },
            retry: request(current.id),
            success: { summary, ranOn: { target: "cloud" } },
            after: [{ oldest: false, removed: true, added: true }],
          });
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
