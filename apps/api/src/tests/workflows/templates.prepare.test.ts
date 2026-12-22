import {
  DOCX_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import prepare from "@/api/handlers/templates/prepare";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { capturePrepareModel } from "@/api/tests/helpers/template-prepare-model";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

testWriteWorkflow(
  prepare,
  "preparation sends only linked content and ignores a suggestion matching an unused header after a format refusal",
  async (verify) => {
    const bytes = await letterheadTemplate("Linden Quay Legal");
    const db = createScopedDbMock({
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }),
    });
    const request = (type: string) =>
      createTestHandlerContext<Parameters<typeof prepare.handler>[0]>({
        ...db,
        audit: NO_AUDIT,
        body: { file: new File([bytes], "firm.docx", { type }) },
      });
    const model = capturePrepareModel(testState);
    try {
      await verify({
        read: async () =>
          model.prompts.map((prompt) => ({
            firm: prompt.includes("Linden Quay Legal"),
            obsolete: prompt.includes("obsolete"),
          })),
        before: [],
        refused: request(PLAIN_TEXT_MIME_TYPE),
        refusal: {
          code: 400,
          response: {
            code: "document_format_unsupported",
            message: "Invalid file type. Expected a DOCX file.",
          },
        },
        retry: request(DOCX_MIME_TYPE),
        success: {
          docxBase64: Buffer.from(bytes).toBase64(),
          fieldCount: 0,
          unappliedCount: 1,
          ranOn: { target: "cloud" },
        },
        after: [{ firm: true, obsolete: false }],
      });
    } finally {
      model.restore();
    }
  },
);
