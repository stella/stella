import { spyOn } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { ok } from "node:assert";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  auditLogs,
  documentTranslationRuns as runs,
  requestIdempotencyReceipts as receipts,
} from "@/api/db/schema";
import start from "@/api/handlers/document-translations/runs/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  DOCUMENT_TRANSLATION_COMMENT_POLICY,
  DOCUMENT_TRANSLATION_ENGINE,
  DOCUMENT_TRANSLATION_OUTPUT,
} from "@/api/lib/document-translation/contract";
import * as queue from "@/api/lib/document-translation/run-queue";
import { hasUncommittedWrites } from "@/api/lib/idempotency/commit-effects";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { verifyCompletedRunReplay } from "@/api/tests/helpers/completed-run-replay";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedWorkflowSourceFile } from "@/api/tests/helpers/workflow-source-file";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  start,
  "replaying a translation after completion preserves its source and sends exactly one job",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        organizationId,
        userId,
        target,
        context,
        scopedDb,
      }) => {
        const entityId = target.id;
        const entityVersionId = target.currentVersionId;
        const sourceFileName = "agreement.docx";
        const { fieldId, sourceFileId } = await seedWorkflowSourceFile({
          workspaceId,
          scopedDb,
          entityVersionId,
          sourceFileName,
          sourceMimeType: DOCX_MIME_TYPE,
        });
        const key = `translate-${fieldId}`;
        const options = {
          entityId,
          targetLang: "DE",
          output: DOCUMENT_TRANSLATION_OUTPUT.TRANSLATED,
          commentPolicy: DOCUMENT_TRANSLATION_COMMENT_POLICY.ORIGINAL,
        };
        const engine = DOCUMENT_TRANSLATION_ENGINE.DEEPL;
        const input = (intent: string) =>
          createTestHandlerContext<Parameters<typeof start.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/document-translations/runs`,
                { method: "POST", headers: { "Idempotency-Key": intent } },
              ),
              "/v1/workspaces/:workspaceId/document-translations/runs",
            ),
            params: v.parse(start.config.params, { workspaceId }),
            body: v.parse(start.config.body, { ...options, fieldId, engine }),
          });
        const committedAtEnqueue: boolean[] = [];
        const enqueue = spyOn(
          queue,
          "enqueueDocumentTranslationRun",
        ).mockImplementation(
          committedEnqueue("enqueueDocumentTranslationRun", async () => {
            committedAtEnqueue.push(!hasUncommittedWrites());
          }),
        );
        const read = async () =>
          await scopedDb(async (tx) => ({
            rows: await tx
              .select({
                id: runs.id,
                entityId: runs.entityId,
                fileFieldId: runs.fileFieldId,
                entityVersionId: runs.entityVersionId,
                sourceFileId: runs.sourceFileId,
                sourceFileName: runs.sourceFileName,
                targetLang: runs.targetLang,
                engine: runs.engine,
                output: runs.output,
                commentPolicy: runs.commentPolicy,
                status: runs.status,
                requestedBy: runs.requestedBy,
              })
              .from(runs)
              .where(eq(runs.workspaceId, workspaceId)),
            audits: await tx
              .select({
                resourceId: auditLogs.resourceId,
                userId: auditLogs.userId,
                action: auditLogs.action,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.workspaceId, workspaceId),
                  eq(
                    auditLogs.resourceType,
                    AUDIT_RESOURCE_TYPE.DOCUMENT_TRANSLATION_RUN,
                  ),
                ),
              ),
            receipts: await tx
              .select({
                key: receipts.idempotencyKey,
                state: receipts.state,
                body: receipts.responseBody,
              })
              .from(receipts)
              .where(inArray(receipts.idempotencyKey, [key, `new-${key}`])),
            jobs: enqueue.mock.calls.map(([job]) => job),
          }));
        const response = (runId: string) => ({ type: "started", runId });
        const saved = (
          runId: string,
          status: "queued" | "completed",
          intent: string,
        ) => ({
          rows: [
            {
              ...options,
              id: runId,
              fileFieldId: fieldId,
              entityVersionId,
              sourceFileId,
              sourceFileName,
              engine,
              status,
              requestedBy: userId,
            },
          ],
          audits: [{ action: AUDIT_ACTION.EXECUTE, resourceId: runId, userId }],
          receipts: [
            { key: intent, state: "completed", body: response(runId) },
          ],
          jobs: [{ organizationId, workspaceId, userId, runId }],
        });
        try {
          await verify({
            read,
            before: { rows: [], audits: [], receipts: [], jobs: [] },
            refused: input("x".repeat(129)),
            refusal: {
              code: 400,
              response: {
                message: "Idempotency-Key must contain 1 to 128 characters.",
              },
            },
            retry: () => input(key),
            replay: "stored-response",
            seededIds: [],
            createdResponse: { idKey: "runId", expected: response },
            created: (id) => saved(id, "queued", key),
          });
          const job = enqueue.mock.calls.at(0)?.at(0);
          ok(job);
          const { runId } = job;
          await scopedDb(async (tx) => {
            await tx
              .update(runs)
              .set({ status: "completed", finishedAt: runs.createdAt })
              .where(eq(runs.id, runId));
          });
          await verifyCompletedRunReplay({
            runId,
            key,
            committedAtEnqueue,
            read,
            saved,
            response,
            submit: async (intent) => await start.handler(input(intent)),
          });
        } finally {
          enqueue.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
