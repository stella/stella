import { envBase } from "@/api/env-base";
import summarize from "@/api/handlers/templates/versions/summarize";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { captureSummaryModel } from "@/api/tests/helpers/template-summary-model";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

testWriteWorkflow(
  summarize,
  "after a missing version, the summary compares the selected template revision with its predecessor in order",
  async (verify) => {
    const organizationId = toSafeId<"organization">("org_test");
    const templateId = createSafeId<"template">();
    const versionId = createSafeId<"templateVersion">();
    const snapshot = (version: number) => ({
      version,
      scanState: "scanned",
      s3Key: `${organizationId}/templates/${templateId}/v${version}.docx`,
    });
    const previous = snapshot(1);
    const current = snapshot(2);
    const db = createScopedDbMock({
      query: {
        templates: { findFirst: async () => ({ id: templateId }) },
        templateVersions: {
          findFirst: async ({
            where,
          }: {
            where: { id: { eq: string }; templateId: { eq: string } };
          }) =>
            where.id.eq === versionId && where.templateId.eq === templateId
              ? current
              : undefined,
        },
      },
      select: () => createSelectQueryMock([previous]),
    });
    const request = (id: typeof versionId) =>
      createTestHandlerContext<Parameters<typeof summarize.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        session: { activeOrganizationId: organizationId },
        params: { templateId, versionId: id },
      });
    const summary = "The notice period increases from 14 to 30 days.";
    const model = captureSummaryModel(summary);
    const store = startFakeS3();
    try {
      const docx = async (days: number) =>
        await minimalDocx(
          `<w:p><w:r><w:t>Notice period: ${days} days.</w:t></w:r></w:p>`,
        );
      store.put(envBase.S3_BUCKET, previous.s3Key, await docx(14));
      store.put(envBase.S3_BUCKET, current.s3Key, await docx(30));
      await verify({
        read: async () =>
          model.prompts.map((prompt) => ({
            removed: prompt.includes("- Notice period: 14 days."),
            added: prompt.includes("+ Notice period: 30 days."),
          })),
        before: [],
        refused: request(createSafeId<"templateVersion">()),
        refusal: {
          code: 404,
          response: { code: "not_found", message: "Version not found" },
        },
        retry: request(versionId),
        success: { summary, ranOn: { target: "cloud" } },
        after: [{ removed: true, added: true }],
      });
    } finally {
      store.stop();
      model.restore();
    }
  },
);
