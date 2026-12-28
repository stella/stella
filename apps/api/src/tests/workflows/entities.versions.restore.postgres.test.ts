import { spyOn } from "bun:test";
import { and, eq, isNotNull } from "drizzle-orm";
import { deepStrictEqual, notStrictEqual, ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import {
  auditLogs,
  documentProcessingRuns as runs,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import getVersion from "@/api/handlers/entities/versions/get";
import restore from "@/api/handlers/entities/versions/restore";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/document-processing-enqueue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedWorkflowSourceFile } from "@/api/tests/helpers/workflow-source-file";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  restore,
  "restoring a prior file skips withdrawn numbers and keeps the original and intervening versions",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        context,
        scopedDb,
        before,
        read,
        workspaceId,
        organizationId,
        userId,
        target,
        sibling,
      }) => {
        const entityId = target.id;
        const history = [...before.versions].filter(
          (row) => row.entityId === entityId,
        );
        const source = history.find((row) => row.versionNumber === 2);
        ok(source);
        const withdrawn = {
          id: createSafeId<"entityVersion">(),
          entityId,
          versionNumber:
            Math.max(...history.map((row) => row.versionNumber)) + 1,
        };
        const { file, fieldId } = await seedWorkflowSourceFile({
          workspaceId,
          scopedDb,
          entityVersionId: source.id,
          sourceFileName: "Proposal.docx",
          sourceMimeType: DOCX_MIME_TYPE,
        });
        const current = {
          propertyId: file.propertyId,
          entityVersionId: target.currentVersionId,
          content: {
            ...file.content,
            id: createSafeId<"userFile">(),
            fileName: "Signed.docx",
            sha256Hex: "b".repeat(64),
          },
        };
        const removed = {
          propertyId: file.propertyId,
          entityVersionId: withdrawn.id,
          content: {
            ...file.content,
            id: createSafeId<"userFile">(),
            fileName: "Withdrawn.docx",
            sha256Hex: "c".repeat(64),
          },
        };
        const name = "Signed.docx";
        await scopedDb(async (tx) => {
          await tx
            .update(entities)
            .set({ name })
            .where(eq(entities.id, entityId));
          await tx.insert(entityVersions).values({
            ...withdrawn,
            workspaceId,
            deletedAt: new Date(createTestClock().now()),
            deletedBy: userId,
          });
          await tx.insert(fields).values(
            [current, removed].map((row) => ({
              ...row,
              workspaceId,
              id: createSafeId<"field">(),
            })),
          );
        });
        const input = (versionId: typeof source.id) =>
          createTestHandlerContext<Parameters<typeof restore.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/entities/${workspaceId}/entity/${entityId}/versions/${versionId}/restore`,
                { method: "POST" },
              ),
              "/v1/entities/:workspaceId/entity/:entityId/versions/:versionId/restore",
            ),
            params: { workspaceId, entityId, versionId },
          });
        const initial = {
          ...before,
          versions: new Set([...before.versions, withdrawn]),
          fields: new Set([...before.fields, file, current, removed]),
          tombstones: [{ id: withdrawn.id }],
          creations: [],
          queued: 0,
        };
        const versionNumber = withdrawn.versionNumber + 1;
        const enqueue = spyOn(
          queue,
          "enqueueDocumentProcessingRun",
        ).mockImplementation(
          committedEnqueue(
            "enqueueDocumentProcessingRun",
            async () => await Promise.resolve(),
          ),
        );
        try {
          await verify({
            read: async () => ({
              ...(await read()),
              queued: enqueue.mock.calls.length,
              ...(await scopedDb(async (tx) => ({
                tombstones: await tx
                  .select({ id: entityVersions.id })
                  .from(entityVersions)
                  .where(
                    and(
                      eq(entityVersions.workspaceId, workspaceId),
                      isNotNull(entityVersions.deletedAt),
                    ),
                  ),
                creations: await tx
                  .select({
                    action: auditLogs.action,
                    resourceId: auditLogs.resourceId,
                    userId: auditLogs.userId,
                    changes: auditLogs.changes,
                  })
                  .from(auditLogs)
                  .where(
                    and(
                      eq(auditLogs.organizationId, organizationId),
                      eq(auditLogs.workspaceId, workspaceId),
                      eq(
                        auditLogs.resourceType,
                        AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
                      ),
                    ),
                  ),
              }))),
            }),
            before: initial,
            refused: input(withdrawn.id),
            refusal: {
              code: 404,
              response: {
                code: "source_version_not_found",
                message: "Version not found",
              },
            },
            retry: input(source.id),
            seededIds: [...initial.versions].map((row) => row.id),
            createdResponse: {
              idKey: "versionId",
              expected: (versionId) => ({ versionId, versionNumber }),
            },
            created: (id) => ({
              ...initial,
              entities: new Set([{ ...target, currentVersionId: id }, sibling]),
              versions: new Set([
                ...initial.versions,
                { id, entityId, versionNumber },
              ]),
              fields: new Set([
                ...initial.fields,
                ...[...initial.fields]
                  .filter((row) => row.entityVersionId === source.id)
                  .map((row) => ({
                    ...row,
                    entityVersionId: id,
                    // The restored file keeps the document's name.
                    content:
                      row === file
                        ? { ...file.content, fileName: name }
                        : row.content,
                  })),
              ]),
              events: [
                { action: AUDIT_ACTION.UPDATE, resourceId: entityId, userId },
              ],
              queued: 1,
              creations: [
                {
                  action: AUDIT_ACTION.CREATE,
                  resourceId: id,
                  userId,
                  changes: {
                    created: {
                      old: null,
                      new: {
                        entityId,
                        versionNumber,
                        restoredFromVersionId: source.id,
                        restoredFromVersionNumber: source.versionNumber,
                      },
                    },
                  },
                },
              ],
            }),
          });
          const versionId = [...(await read()).entities].find(
            (row) => row.id === entityId,
          )?.currentVersionId;
          ok(versionId);
          const reopened = await getVersion.handler(
            createTestHandlerContext<Parameters<typeof getVersion.handler>[0]>({
              ...context(
                new Request(
                  `https://example.test/v1/entities/${workspaceId}/entity/${entityId}/versions/${versionId}`,
                ),
                "/v1/entities/:workspaceId/entity/:entityId/versions/:versionId",
              ),
              params: { workspaceId, entityId, versionId },
            }),
          );
          ok("fields" in reopened);
          deepStrictEqual(reopened.id, versionId);
          const restored = reopened.fields.find(
            (row) => row.propertyId === file.propertyId,
          );
          ok(restored);
          notStrictEqual(restored.id, fieldId);
          deepStrictEqual(restored.content, {
            ...file.content,
            fileName: name,
          });
          const jobs = await scopedDb(
            async (tx) =>
              await tx
                .select({
                  id: runs.id,
                  entityVersionId: runs.entityVersionId,
                  fieldId: runs.fieldId,
                  sourceFileId: runs.sourceFileId,
                  sourceSha256Hex: runs.sourceSha256Hex,
                })
                .from(runs)
                .where(
                  and(
                    eq(runs.workspaceId, workspaceId),
                    eq(runs.entityId, entityId),
                  ),
                ),
          );
          deepStrictEqual(jobs, [
            {
              id: enqueue.mock.calls.at(0)?.at(0),
              entityVersionId: versionId,
              fieldId: restored.id,
              sourceFileId: file.content.id,
              sourceSha256Hex: file.content.sha256Hex,
            },
          ]);
        } finally {
          enqueue.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
