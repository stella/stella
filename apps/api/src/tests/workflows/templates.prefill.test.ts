import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { envBase } from "@/api/env-base";
import prefill from "@/api/handlers/templates/prefill";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { withTemplateModel } from "@/api/tests/helpers/template-model";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

testWriteWorkflow(
  prefill,
  "prefill sends only the stored header's active field after a missing source is refused",
  async (verify) => {
    const organizationId = toSafeId<"organization">("org_test");
    const templateId = createSafeId<"template">();
    const s3Key = `${organizationId}/templates/${templateId}.docx`;
    const bytes = await letterheadTemplate(
      '{{ abstract | ai("Draft the abstract") }} {{ firm | hint("Registered name") }}',
    );
    const db = createScopedDbMock({
      query: {
        templates: {
          findFirst: async () => ({
            s3Key,
            scanState: "scanned",
            fileName: "firm.docx",
          }),
        },
      },
    });
    const request = (text: string) =>
      createTestHandlerContext<Parameters<typeof prefill.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        session: { activeOrganizationId: organizationId },
        params: { templateId },
        body: { text },
      });
    const value = "Linden Quay Legal";
    const store = startFakeS3();
    const fields = [{ id: "f1", value, sourceSnippet: value }];
    try {
      store.put(envBase.S3_BUCKET, s3Key, bytes, DOCX_MIME_TYPE);
      await withTemplateModel({ fields }, async (prompts) => {
        await verify({
          read: async () =>
            prompts.map((prompt) => ({
              firm: prompt.includes(
                'f1: firm (text) — hint: \\"Registered name\\"',
              ),
              source: prompt.includes(value),
              drafted: prompt.includes("abstract"),
              obsolete: prompt.includes("obsolete"),
            })),
          before: [],
          refused: request(""),
          refusal: {
            code: 400,
            response: {
              code: "validation_error",
              message:
                "Provide at least one source: text, a file, or documents.",
            },
          },
          retry: request(value),
          success: {
            fields: [{ path: "firm", value, sourceSnippet: value }],
            ranOn: { target: "cloud" },
          },
          after: [
            { firm: true, source: true, drafted: false, obsolete: false },
          ],
        });
      });
    } finally {
      store.stop();
    }
  },
);
