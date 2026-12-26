import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { entities, fields } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/templates/fills/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { verifyCreatedDocument } from "@/api/tests/helpers/created-document";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  cleanFill,
  firm,
  notice,
  readNotice,
  refusal,
  values,
  withPostgresTemplateFill,
} from "@/api/tests/helpers/template-fill-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

type StoredFill = Extract<
  Awaited<ReturnType<typeof create.handler>>,
  { fieldId: unknown }
>;

testPostgresWriteWorkflow(
  create,
  "a matter fill saves the filled notice once, even when it is sent twice, with the chosen stationery and preserves a template footer",
  async (verify, databaseUrl) => {
    await withPostgresTemplateFill(
      databaseUrl,
      async ({
        context,
        templateId,
        store,
        put,
        organizationId,
        workspaceId,
        fills,
        auditActions,
      }) => {
        const request = (
          id: typeof templateId,
          options: { applyLetterhead?: boolean; name?: string } = {},
        ) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context,
            request: new Request(
              `https://example.test/v1/templates/${id}/fill-to/${workspaceId}`,
              { method: "POST" },
            ),
            route: "/v1/templates/:templateId/fill-to/:workspaceId",
            params: { templateId: id, workspaceId },
            body: { values, ...options },
          });
        const list = async () =>
          await context.scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: entities.id,
                  fieldId: fields.id,
                  file: fields.content,
                })
                .from(entities)
                .innerJoin(
                  fields,
                  eq(entities.currentVersionId, fields.entityVersionId),
                )
                .where(eq(entities.workspaceId, workspaceId)),
          );
        const seededIds = new Set((await list()).map((row) => row.id));
        const documents = async () => {
          const saved = [];
          for (const row of await list()) {
            if (seededIds.has(row.id) || row.file.type !== "file") {
              continue;
            }
            const key = createFileKey({
              organizationId,
              workspaceId,
              fileId: row.file.id,
              mimeType: row.file.mimeType,
            });
            const object = store.objects.get(`${envBase.S3_BUCKET}/${key}`);
            ok(object);
            saved.push({
              entityId: row.id,
              fieldId: row.fieldId,
              storedName: row.file.fileName,
              stories: await readNotice(object.bytes),
            });
          }
          return saved;
        };
        const branded = [{ kind: "header", label: firm }];
        await verify({
          read: async () => ({
            fills: await fills(),
            documents: (await documents()).map(
              ({ entityId, storedName, stories }) => ({
                entityId,
                storedName,
                stories,
              }),
            ),
            auditActions: await auditActions(),
          }),
          before: { fills: [], documents: [], auditActions: [] },
          refused: request(createSafeId<"template">()),
          refusal,
          retry: () => request(templateId),
          replay: "stored-response",
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) =>
              ({
                entityId: toSafeId<"entity">(entityId),
                fileName: "notice.docx",
                completionStatus: "complete",
                ...cleanFill,
                undecidedConditions: [],
                ranOn: null,
              }) satisfies Omit<StoredFill, "fieldId">,
            readStoredFieldId: async (entityId) => {
              const row = (await documents()).find(
                (doc) => doc.entityId === entityId,
              );
              ok(row);
              return row.fieldId;
            },
          },
          seededIds: [...seededIds],
          created: (entityId) => ({
            fills: [{ status: "success", format: "docx" }],
            documents: [
              { entityId, storedName: "notice.docx", stories: branded },
            ],
            auditActions: [AUDIT_ACTION.EXECUTE],
          }),
        });
        const plain = await create.handler(
          request(templateId, { applyLetterhead: false, name: "Plain notice" }),
        );
        ok("fieldId" in plain);
        put(await notice("footer"));
        const court = await create.handler(
          request(templateId, { name: "Court notice" }),
        );
        ok("fieldId" in court);
        const saved = await documents();
        verifyCreatedDocument(saved, plain, {
          storedName: "Plain notice.docx",
          stories: [],
        });
        verifyCreatedDocument(saved, court, {
          storedName: "Court notice.docx",
          stories: [{ kind: "footer", label: "County Court" }],
        });
        deepStrictEqual(saved.length, 3);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
