import { spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  auditLogs,
  entities,
  fields,
  pendingUploads,
  properties,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import upload from "@/api/handlers/entities/versions/upload";
import { readBody } from "@/api/http/input";
import * as effects from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { normalizeMimeType } from "@/api/lib/search/extractable-mime-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  upload,
  "uploading a replacement keeps prior bytes and makes the returned field current after a read-only refusal",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        scopedDb,
        workspaceId,
        organizationId,
        userId,
        target,
        sibling,
        read,
        before,
      }) => {
        const current = [...before.versions].find(
          (row) => row.id === target.currentVersionId,
        );
        ok(current);
        const versionNumber = current.versionNumber + 1;
        const propertyId = createSafeId<"property">();
        const originalId = createSafeId<"userFile">();
        const originalField = createSafeId<"field">();
        const mimeType = PLAIN_TEXT_MIME_TYPE;
        const original = new TextEncoder().encode("Payment due on receipt.");
        const replacement = new TextEncoder().encode(
          "Payment due within thirty days.",
        );
        const name = "Payment terms.txt";
        const uploadedName = "terms (2) final.txt";
        const metadata = (bytes: Uint8Array) => ({
          fileName: name,
          mimeType,
          sizeBytes: bytes.length,
          sha256Hex: sha256Hex(bytes),
        });
        const key = ({
          id: fileId,
          mimeType: storedType,
        }: {
          id: string;
          mimeType: string;
        }) =>
          createFileKey({
            organizationId,
            workspaceId,
            fileId,
            mimeType: storedType,
          });
        await scopedDb(async (tx) => {
          await tx
            .update(entities)
            .set({ name })
            .where(eq(entities.id, target.id));
          await tx.insert(properties).values({
            id: propertyId,
            workspaceId,
            name: "Document",
            status: "fresh",
            content: { version: 1, type: "file" },
            tool: { version: 1, type: "manual-input" },
          });
          await tx.insert(fields).values({
            id: originalField,
            workspaceId,
            propertyId,
            entityVersionId: current.id,
            content: {
              type: "file",
              version: 1,
              id: originalId,
              ...metadata(original),
              encrypted: false,
              pdfFileId: null,
            },
          });
        });
        const input = async (entityId: typeof target.id) => {
          const file = new File([replacement], uploadedName, {
            type: mimeType,
          });
          const data = new FormData();
          data.set("file", file);
          data.set("entityId", entityId);
          data.set("expectedFieldId", originalField);
          const request = new Request(
            `https://example.test/v1/entities/${workspaceId}/upload-version`,
            { method: "POST", body: data },
          );
          return createTestHandlerContext<Parameters<typeof upload.handler>[0]>(
            {
              ...context(request, "/v1/entities/:workspaceId/upload-version"),
              getWorkspaceAccess: async (id) =>
                id === workspaceId ? { id, status: "active" } : null,
              body: v.parse(
                upload.config.body,
                await readBody(request.clone(), "auto"),
              ),
            },
          );
        };
        const stored = async () =>
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  entityVersionId: fields.entityVersionId,
                  fieldId: fields.id,
                  content: fields.content,
                })
                .from(fields)
                .where(
                  and(
                    eq(fields.workspaceId, workspaceId),
                    eq(fields.propertyId, propertyId),
                  ),
                ),
          );
        const store = startFakeS3();
        const bucket = envBase.S3_BUCKET;
        // The persisted write is checked before downstream workers run.
        const workers = spyOn(effects, "detached").mockImplementation(
          () => undefined,
        );
        try {
          store.put(
            bucket,
            key({ id: originalId, mimeType }),
            original,
            mimeType,
          );
          const uploads = async () =>
            await scopedDb(
              async (tx) =>
                await tx
                  .select({
                    status: pendingUploads.status,
                    result: pendingUploads.finalizedResult,
                  })
                  .from(pendingUploads)
                  .where(eq(pendingUploads.workspaceId, workspaceId)),
            );
          const snapshot = async () => {
            const state = await read();
            const files = [];
            for (const {
              entityVersionId,
              content,
              fieldId,
            } of await stored()) {
              ok(content.type === "file");
              const bytes = store.objects.get(
                `${bucket}/${key(content)}`,
              )?.bytes;
              ok(
                bytes,
                "the persisted file reference must resolve to stored bytes",
              );
              if (entityVersionId === current.id) {
                deepStrictEqual(
                  { fieldId, id: content.id },
                  { fieldId: originalField, id: originalId },
                );
              }
              files.push({
                entityVersionId,
                fileName: content.fileName,
                mimeType: normalizeMimeType(content.mimeType),
                sizeBytes: content.sizeBytes,
                sha256Hex: content.sha256Hex,
                bytes,
              });
            }
            return {
              ...state,
              fields: new Set(
                [...state.fields].filter(
                  (row) => row.propertyId !== propertyId,
                ),
              ),
              files: new Set(files),
              objects: store.objects.size,
              versionsCreated: await scopedDb(
                async (tx) =>
                  await tx
                    .select({
                      resourceId: auditLogs.resourceId,
                      action: auditLogs.action,
                      userId: auditLogs.userId,
                    })
                    .from(auditLogs)
                    .where(
                      and(
                        eq(auditLogs.workspaceId, workspaceId),
                        eq(
                          auditLogs.resourceType,
                          AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
                        ),
                      ),
                    ),
              ),
              uploads: (await uploads()).map((row) => row.status),
            };
          };
          const prior = {
            entityVersionId: current.id,
            ...metadata(original),
            bytes: original,
          };
          await verify({
            read: snapshot,
            before: {
              ...before,
              files: new Set([prior]),
              objects: 1,
              versionsCreated: [],
              uploads: [],
            },
            refused: await input(sibling.id),
            refusal: {
              code: 409,
              response: { message: "Entity is read-only" },
            },
            retry: await input(target.id),
            seededIds: [...before.versions].map((row) => row.id),
            createdResponse: {
              idKey: "versionId",
              expected: (versionId) => ({ versionId, versionNumber }),
              readStoredFieldId: async (versionId) => {
                const field = (await stored()).find(
                  (row) => row.entityVersionId === versionId,
                );
                ok(field?.content.type === "file");
                deepStrictEqual(
                  (await uploads()).map((row) => row.result),
                  [
                    {
                      type: "entity_version",
                      entityId: target.id,
                      entityVersionId: versionId,
                      versionNumber,
                      fileName: name,
                      fileId: field.content.id,
                    },
                  ],
                );
                return field.fieldId;
              },
            },
            created: (id) => ({
              entities: new Set([{ ...target, currentVersionId: id }, sibling]),
              versions: new Set([
                ...before.versions,
                { id, entityId: target.id, versionNumber },
              ]),
              fields: new Set([
                ...before.fields,
                ...[...before.fields]
                  .filter((row) => row.entityVersionId === current.id)
                  .map((row) => ({ ...row, entityVersionId: id })),
              ]),
              files: new Set([
                prior,
                {
                  entityVersionId: id,
                  ...metadata(replacement),
                  bytes: replacement,
                },
              ]),
              objects: 2,
              events: [
                { resourceId: target.id, action: AUDIT_ACTION.UPDATE, userId },
              ],
              versionsCreated: [
                { resourceId: id, action: AUDIT_ACTION.CREATE, userId },
              ],
              uploads: ["finalized"],
            }),
          });
        } finally {
          workers.mockRestore();
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
