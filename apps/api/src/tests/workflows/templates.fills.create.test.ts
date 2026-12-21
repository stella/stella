import { and, eq } from "drizzle-orm";
import { ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { partParagraphTexts } from "@stll/docx-engine/rich-patch";

import { entities, fields, templateFills, templates } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import create from "@/api/handlers/templates/fills/create";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

testWriteWorkflow(
  create,
  "saving a lease asks only for the rent and stores the computed annual amount",
  async (verify) => {
    const bytes = await minimalDocx(
      "<w:p><w:r><w:t>Monthly: {{ rent | number | required }}</w:t></w:r></w:p>" +
        '<w:p><w:r><w:t>Annual: {{ annual | formula("rent * 12") | required }}</w:t></w:r></w:p>',
    );
    const {
      testDb,
      ids: { orgA: organizationId, wsA1: workspaceId, userA1: userId },
    } = await getRlsFixture();
    const templateId = createSafeId<"template">();
    const s3Key = `${organizationId}/templates/${templateId}.docx`;
    const fileName = "Rent schedule.docx";
    const store = startFakeS3();
    const scopedDb = driverScopedDb(
      createScopedDb(testDb, [workspaceId], organizationId, userId),
    );
    const events: unknown[] = [];
    const audit: AuditRecorder = (_tx, event) => {
      for (const entry of Array.isArray(event) ? event : [event]) {
        if (entry.resourceType === AUDIT_RESOURCE_TYPE.TEMPLATE) {
          events.push({
            id: entry.resourceId,
            workspaceId: entry.workspaceId,
            entityId: entry.metadata?.["entityId"],
          });
        }
      }
    };
    const request = (values: Record<string, number>) =>
      createTestHandlerContext<Parameters<typeof create.handler>[0]>({
        workspaceId,
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
        safeDb: toSafeDbMock(scopedDb),
        scopedDb,
        audit,
        params: { workspaceId, templateId },
        body: { values, name: fileName },
      });
    const target = and(
      eq(entities.workspaceId, workspaceId),
      eq(entities.name, fileName),
    );
    const documents = async () =>
      await testDb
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
        .where(target);
    try {
      store.put(envBase.S3_BUCKET, s3Key, bytes, DOCX_MIME_TYPE);
      await testDb.insert(templates).values({
        id: templateId,
        organizationId,
        name: "Lease",
        fileName: "lease.docx",
        s3Key,
        sizeBytes: bytes.byteLength,
        scanState: "scanned",
        createdBy: userId,
      });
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
        const fills = await testDb
          .select({
            status: templateFills.status,
            userId: templateFills.userId,
          })
          .from(templateFills)
          .where(eq(templateFills.templateId, templateId));
        return { saved, fills, events, objects: store.objects.size };
      };
      await verify({
        read,
        before: { saved: [], fills: [], events: [], objects: 1 },
        refused: request({}),
        refusal: {
          code: 400,
          response: {
            message: "Missing required template values: rent",
            requiredFields: [
              { path: "rent", label: null, inputType: "number", options: null },
            ],
          },
        },
        retry: request({ rent: 300 }),
        seededIds: [],
        createdResponse: {
          idKey: "entityId",
          expected: (entityId) => ({
            entityId,
            fileName,
            completionStatus: "complete",
            unmatchedPlaceholders: [],
            unusedValues: [],
            clauseWarnings: [],
            aiFieldErrors: [],
            undecidedConditions: [],
            structureErrors: [],
          }),
          readStoredFieldId: async (entityId) => {
            const row = (await documents()).find((doc) => doc.id === entityId);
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
          events: [{ id: templateId, workspaceId, entityId: id }],
          objects: 2,
        }),
      });
    } finally {
      store.stop();
      await testDb
        .delete(templateFills)
        .where(eq(templateFills.templateId, templateId));
      await testDb.delete(entities).where(target);
      await testDb.delete(templates).where(eq(templates.id, templateId));
      await releaseRlsFixture();
    }
  },
);
