import { test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { ok } from "node:assert";
import * as v from "valibot";

import { ZipArchive } from "@stll/docx-core/zip";
import { partParagraphTexts } from "@stll/docx-engine/rich-patch";

import { auditLogs, entities, fields, templateFills } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/templates/fills/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createFileKey } from "@/api/lib/file-key";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  cleanFill,
  templateFillFixture,
} from "@/api/tests/helpers/template-fill-workflow";
import { verifyWrite } from "@/api/tests/helpers/write-workflow";

const withTemplate = templateFillFixture("matter");

test("saving a lease asks only for the rent and stores the computed annual amount once", async () => {
  await verifyWrite(create, async (verify) => {
    await withTemplate(
      async ({
        context,
        templateId,
        store,
        put,
        organizationId,
        userId,
        workspaceId,
      }) => {
        const bytes = await minimalDocx(
          "<w:p><w:r><w:t>Monthly: {{ rent | number | required }}</w:t></w:r></w:p>" +
            '<w:p><w:r><w:t>Annual: {{ annual | formula("rent * 12") | required }}</w:t></w:r></w:p>',
        );

        put(bytes);
        const fileName = "Rent schedule.docx";
        const request = (values: Record<string, number>) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context,
            request: new Request(
              `https://example.test/v1/templates/${templateId}/fill-to/${workspaceId}`,
              { method: "POST" },
            ),
            route: "/v1/templates/:templateId/fill-to/:workspaceId",
            params: v.parse(create.config.params, { workspaceId, templateId }),
            body: v.parse(create.config.body, { values, name: fileName }),
          });
        const target = and(
          eq(entities.workspaceId, workspaceId),
          eq(entities.name, fileName),
        );
        const documents = async () =>
          await context.scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: entities.id,
                  fieldId: fields.id,
                  content: fields.content,
                })
                .from(entities)
                .innerJoin(
                  fields,
                  eq(entities.currentVersionId, fields.entityVersionId),
                )
                .where(target),
          );
        const read = async () => {
          const saved = [];
          for (const { id, content } of await documents()) {
            ok(content.type === "file");
            const key = createFileKey({
              organizationId,
              workspaceId,
              fileId: content.id,
              mimeType: content.mimeType,
            });
            const file = store.objects.get(`${envBase.S3_BUCKET}/${key}`);
            ok(file);
            const xml = await (
              await ZipArchive.read(file.bytes)
            )
              .entry("word/document.xml")
              ?.text();
            ok(xml);
            saved.push({
              id,
              name: content.fileName,
              paragraphs: partParagraphTexts(xml),
            });
          }

          const recorded = await context.scopedDb(async (tx) => ({
            fills: await tx
              .select({
                status: templateFills.status,
                userId: templateFills.userId,
              })
              .from(templateFills)
              .where(eq(templateFills.templateId, templateId)),
            events: (
              await tx
                .select({
                  id: auditLogs.resourceId,
                  workspaceId: auditLogs.workspaceId,
                  action: auditLogs.action,
                  metadata: auditLogs.metadata,
                })
                .from(auditLogs)
                .where(eq(auditLogs.resourceId, templateId))
            ).map(({ metadata, ...event }) => ({
              ...event,
              entityId: metadata?.["entityId"],
            })),
          }));
          return { ...recorded, saved, objects: store.objects.size };
        };
        await verify({
          read,
          before: { saved: [], fills: [], events: [], objects: 1 },
          refused: request({}),
          refusal: {
            code: 400,
            response: {
              code: "validation_error",
              message: "Missing required template values: rent",
              requiredFields: [
                {
                  path: "rent",
                  label: null,
                  inputType: "number",
                  options: null,
                },
              ],
            },
          },
          retry: () => request({ rent: 300 }),
          replay: "stored-response",
          seededIds: [],
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({
              entityId,
              fileName,
              completionStatus: "complete",
              ...cleanFill,
              undecidedConditions: [],
              ranOn: null,
            }),
            readStoredFieldId: async (entityId) => {
              const row = (await documents()).find(
                (doc) => doc.id === entityId,
              );
              ok(row);
              return row.fieldId;
            },
          },
          created: (id) => ({
            saved: [
              {
                id,
                name: fileName,
                paragraphs: ["Monthly: 300", "Annual: 3600"],
              },
            ],
            fills: [{ status: "success", userId }],
            events: [
              {
                id: templateId,
                workspaceId,
                entityId: id,
                action: AUDIT_ACTION.EXECUTE,
              },
            ],
            objects: 2,
          }),
        });
      },
    );
  });
});
