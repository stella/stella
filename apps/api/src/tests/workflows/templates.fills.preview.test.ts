import preview from "@/api/handlers/templates/fills/preview";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  cleanFill,
  refusal,
  templateFillFixture,
  values,
} from "@/api/tests/helpers/template-fill-workflow";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  preview,
  "a missing template can be retried as a plain preview without saving a document",
  async (verify, withTemplate) => {
    await withTemplate(
      async ({ context, templateId, store, s3Key, fills, auditActions }) => {
        const request = (id: typeof templateId) =>
          createTestHandlerContext<Parameters<typeof preview.handler>[0]>({
            ...context,
            params: { templateId: id },
            body: { values, applyLetterhead: false },
          });
        const text = "Notice to June Fenwick";
        await verify({
          read: async () => ({
            fills: await fills(),
            objects: store.objects.size,
            auditActions: await auditActions(),
            requests: store.requests.map(({ method, key }) => ({
              method,
              key,
            })),
          }),
          before: { fills: [], objects: 1, auditActions: [], requests: [] },
          refused: request(createSafeId<"template">()),
          refusal,
          retry: request(templateId),
          success: {
            ...cleanFill,
            conditionDecisions: [],
            paragraphs: [{ index: 0, text, source: "body" }],
            charCount: text.length,
          },
          after: {
            fills: [],
            objects: 1,
            auditActions: [],
            requests: [{ method: "GET", key: s3Key }],
          },
        });
      },
    );
  },
  templateFillFixture("preview"),
);
