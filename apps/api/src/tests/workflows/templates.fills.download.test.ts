import { deepStrictEqual } from "node:assert";

import { envBase } from "@/api/env-base";
import download from "@/api/handlers/templates/fills/download";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  firm,
  notice,
  noticeDelivery,
  readNotice,
  refusal,
  templateFillFixture,
  values,
} from "@/api/tests/helpers/template-fill-workflow";
import { verifyStoredDelivery } from "@/api/tests/helpers/verify-stored-delivery";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  download,
  "a stored fill delivers the organization header unless disabled or the template owns its stationery",
  async (verify, withTemplate) => {
    await withTemplate(
      async ({
        context,
        templateId,
        store,
        put,
        s3Key,
        organizationId,
        userId,
        fills,
        auditActions,
      }) => {
        const request = (
          id: typeof templateId,
          options: { applyLetterhead?: boolean } = {},
        ) =>
          createTestHandlerContext<Parameters<typeof download.handler>[0]>({
            ...context,
            params: { templateId: id },
            query: {},
            body: { values, ...options },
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
          read: async () => ({
            fills: await fills(),
            documents: await files(),
            auditActions: await auditActions(),
          }),
          before: { fills: [], documents: [], auditActions: [] },
          refused: request(createSafeId<"template">()),
          refusal,
          retry: request(templateId),
          delivery: noticeDelivery(owner, branded),
          after: {
            fills: [{ status: "success", format: "docx" }],
            documents: [branded],
            auditActions: [AUDIT_ACTION.DOWNLOAD],
          },
        });
        const plain = await download.handler(
          request(templateId, { applyLetterhead: false }),
        );
        await verifyStoredDelivery(plain, noticeDelivery(owner, []));
        deepStrictEqual(await files(), [branded, []]);
        for (const kind of ["header", "footer"] as const) {
          put(await notice(kind));
          const result = await download.handler(
            request(templateId, { applyLetterhead: true }),
          );
          const stationery = [{ kind, label: "County Court" }];
          await verifyStoredDelivery(result, noticeDelivery(owner, stationery));
          deepStrictEqual((await files()).at(-1), stationery);
        }
      },
    );
  },
  templateFillFixture("download"),
);
