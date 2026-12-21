import { deepStrictEqual, rejects } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { envBase } from "@/api/env-base";
import fillTemplate from "@/api/handlers/templates/fill";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  firm,
  notice,
  noticeDelivery,
  readNotice,
  templateFillFixture,
  values,
} from "@/api/tests/helpers/template-fill-workflow";
import { verifyStoredDelivery } from "@/api/tests/helpers/verify-stored-delivery";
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
          source = bytes,
        ) =>
          createTestHandlerContext<Parameters<typeof fillTemplate.handler>[0]>({
            ...context,
            query,
            body: {
              file: new File([source], "notice.docx", { type: DOCX_MIME_TYPE }),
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
        const owner = { organizationId, userId };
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
          delivery: noticeDelivery(owner, branded),
          after: [branded],
        });
        const brandedCopy = await fillTemplate.handler(
          request(JSON.stringify(values)),
        );
        await verifyStoredDelivery(brandedCopy, noticeDelivery(owner, branded));
        const plain = await fillTemplate.handler(
          request(JSON.stringify(values), { applyLetterhead: "false" }),
        );
        await verifyStoredDelivery(plain, noticeDelivery(owner, []));
        const court = [{ kind: "header", label: "County Court" }];
        const authored = await fillTemplate.handler(
          request(JSON.stringify(values), {}, await notice("header")),
        );
        await verifyStoredDelivery(authored, noticeDelivery(owner, court));
        deepStrictEqual(await files(), [branded, branded, [], court]);
        // A valid linked file from another request must fail even when both
        // artifacts are present and their delivery metadata matches.
        await rejects(
          verifyStoredDelivery(brandedCopy, noticeDelivery(owner, court)),
          /download link delivered unexpected contents/u,
        );
      },
    );
  },
  templateFillFixture("download"),
);
