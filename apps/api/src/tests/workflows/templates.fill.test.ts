import { deepStrictEqual, ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { envBase } from "@/api/env-base";
import fillTemplate from "@/api/handlers/templates/fill";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  cleanFill,
  firm,
  notice,
  readNotice,
  templateFillFixture,
  values,
} from "@/api/tests/helpers/template-fill-workflow";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  fillTemplate,
  "an uploaded template produces a filled copy with the requested stationery",
  async (verify, withTemplate) => {
    await withTemplate(
      async ({ context, store, s3Key, organizationId, userId }) => {
        const bytes = await notice();
        const request = (
          json: string,
          query: { applyLetterhead?: "false" } = {},
        ) =>
          createTestHandlerContext<Parameters<typeof fillTemplate.handler>[0]>({
            ...context,
            query,
            body: {
              file: new File([bytes], "notice.docx", { type: DOCX_MIME_TYPE }),
              values: json,
            },
          });
        const files = async () => {
          const documents = [];
          for (const [key, object] of store.objects) {
            if (key !== `${envBase.S3_BUCKET}/${s3Key}`) {
              documents.push(await readNotice(object.bytes));
            }
          }
          return documents;
        };
        const branded = [{ kind: "header", label: firm }];
        await verify({
          read: files,
          before: [],
          refused: request("[]"),
          refusal: {
            code: 400,
            response: {
              error: "'values' must be a JSON object (not null or array).",
            },
          },
          retry: request(JSON.stringify(values)),
          delivery: {
            userId,
            organizationId,
            fileName: "filled-notice.docx",
            contentType: DOCX_MIME_TYPE,
            diagnostics: {
              ...cleanFill,
              undecidedConditions: [],
              unrestoredFields: [],
            },
          },
          after: [branded],
        });
        const plain = await fillTemplate.handler(
          request(JSON.stringify(values), { applyLetterhead: "false" }),
        );
        ok("download" in plain);
        deepStrictEqual(await files(), [branded, []]);
      },
    );
  },
  templateFillFixture("download"),
);
