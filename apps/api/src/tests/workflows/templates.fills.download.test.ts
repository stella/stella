import { deepStrictEqual, ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { envBase } from "@/api/env-base";
import download from "@/api/handlers/templates/fills/download";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  cleanFill,
  firm,
  notice,
  readNotice,
  refusal,
  templateFillFixture,
  values,
} from "@/api/tests/helpers/template-fill-workflow";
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
          after: {
            fills: [{ status: "success", format: "docx" }],
            documents: [branded],
            auditActions: [AUDIT_ACTION.DOWNLOAD],
          },
        });
        const plain = await download.handler(
          request(templateId, { applyLetterhead: false }),
        );
        ok("download" in plain);
        deepStrictEqual(await files(), [branded, []]);
        for (const kind of ["header", "footer"] as const) {
          put(await notice(kind));
          const result = await download.handler(
            request(templateId, { applyLetterhead: true }),
          );
          ok("download" in result);
          deepStrictEqual((await files()).at(-1), [
            { kind, label: "County Court" },
          ]);
        }
      },
    );
  },
  templateFillFixture("download"),
);
