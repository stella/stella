import { VERIFICATION_SCOPE_REFUSALS } from "@stll/api-contract/verification-scope";

import create from "@/api/handlers/lists/verifications/create";
import { withVerificationPdf } from "@/api/tests/helpers/pdf-verification-workflow";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  create,
  "a corrected PDF paragraph range queues one verification with the viewer's offsets",
  async (verify) => {
    await withVerificationPdf(async ({ input, body, lines, read }) => {
      await verify({
        read,
        before: { saved: [], audits: [], queued: [] },
        refused: input(4),
        refusal: {
          code: 422,
          response: {
            code: VERIFICATION_SCOPE_REFUSALS.paragraphsNotFound,
            message: "Paragraph 4 is not in this document.",
            hint: "Its paragraphs run from 1 to 3. Use the numbers the document prints.",
          },
        },
        retry: input(2),
        seededIds: [],
        createdResponse: {
          idKey: "runId",
          expected: (runId) => ({ runId, status: "queued" }),
        },
        created: (id) => ({
          saved: [
            {
              id,
              entityId: body.entityId,
              fileFieldId: body.fileFieldId,
              status: "queued",
              scope: {
                kind: "paragraphs",
                numbering: "document",
                from: 2,
                to: 2,
                pdfOffsetVersion: "darkline-utf16-v2",
                start: {
                  blockId: "P1",
                  offset: lines.join("\n").indexOf("2."),
                },
                end: { blockId: "P1", offset: lines.join("\n").indexOf("3.") },
              },
            },
          ],
          audits: [id],
          queued: [id],
        }),
      });
    });
  },
);
