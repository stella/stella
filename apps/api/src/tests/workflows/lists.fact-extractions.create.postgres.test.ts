import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  legalListGenerationRuns as runs,
  legalListGenerationSources as sources,
} from "@/api/db/schema";
import create from "@/api/handlers/lists/fact-extractions/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  LEGAL_LISTS_FEATURE_ID,
  LIST_VERIFICATION_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import * as queue from "@/api/lib/lists/generation/run-queue";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedLegalListGenerationRunId } from "@/api/lib/safe-id-boundaries";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withMatterWrite } from "@/api/tests/helpers/matter-write-workflow";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import {
  wireChatModel,
  wireOrgAIConfig,
} from "@/api/tests/helpers/provider-wire-contract";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import { seedWorkflowSourceFile } from "@/api/tests/helpers/workflow-source-file";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "retrying a fact extraction pins the requested statement version and queues one run its worker finds",
  async (verify, databaseUrl) => {
    await withMatterWrite(
      databaseUrl,
      async ({
        target,
        context,
        database,
        scopedDb,
        listId,
        userId,
        organizationId,
        workspaceId,
        audits,
      }) => {
        const { id: entityId, currentVersionId: entityVersionId } = target;
        await seedWorkflowSourceFile({
          workspaceId,
          scopedDb,
          entityVersionId,
          sourceFileName: "Statement.docx",
          sourceMimeType: DOCX_MIME_TYPE,
        });
        const instruction = "Identify dates of notice and delivery.";
        const input = (entityIds: (typeof entityId)[]) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(),
            orgAIConfig: wireOrgAIConfig({
              provider: "openai",
              apiKey: "test-api-key",
              chatModel: wireChatModel("openai"),
            }),
            modelAdmission: testModelAdmission(
              organizationId,
              "list-fact-extraction.start",
            ),
            body: { listId, entityIds, instruction },
          });
        // The worker takes the job as soon as it is queued, on a connection of
        // its own, and ends the run at its first, empty document.
        const enqueue = spyOn(
          queue,
          "enqueueFactExtractionRun",
        ).mockImplementation(
          committedEnqueue("enqueueFactExtractionRun", async (job) => {
            const worked = queue.processFactExtractionRun({
              data: job,
              admission: testModelAdmission(
                organizationId,
                "list-fact-extraction.background",
              ),
              actor: createRootRunActor(
                job,
                brandPersistedLegalListGenerationRunId,
                applicationRoleDatabase(database),
              ),
              grants: {
                [LEGAL_LISTS_FEATURE_ID]: [
                  { type: "organization", organizationId },
                ],
                [LIST_VERIFICATION_FEATURE_ID]: [
                  { type: "organization", organizationId },
                ],
              },
              execution: { readDocument: async () => ({ type: "no-text" }) },
            });
            workers.push(worked);
            await worked;
          }),
        );
        const workers: Promise<void>[] = [];
        try {
          await verify({
            read: async () => {
              await Promise.all(workers);
              return {
                runs: await scopedDb(
                  async (tx) =>
                    await tx
                      .select({
                        id: runs.id,
                        listId: runs.listId,
                        requestedBy: runs.requestedBy,
                        producer: runs.producer,
                        instruction: runs.instruction,
                        status: runs.status,
                        errorCode: runs.errorCode,
                      })
                      .from(runs)
                      .where(eq(runs.workspaceId, workspaceId)),
                ),
                sources: await scopedDb(
                  async (tx) =>
                    await tx
                      .select({
                        runId: sources.runId,
                        listId: sources.listId,
                        entityId: sources.sourceEntityId,
                        entityVersionId: sources.sourceEntityVersionId,
                      })
                      .from(sources)
                      .where(eq(sources.workspaceId, workspaceId)),
                ),
                starts: (
                  await audits(AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION)
                ).filter(({ action }) => action === AUDIT_ACTION.EXECUTE),
                jobs: enqueue.mock.calls.map(([job]) => job),
              };
            },
            before: { runs: [], sources: [], starts: [], jobs: [] },
            refused: input([entityId, entityId]),
            refusal: {
              code: 400,
              response: {
                code: "duplicate_document",
                message: "Name each document once.",
              },
            },
            retry: () => input([entityId]),
            replay: "stored-response",
            seededIds: [listId, entityId, entityVersionId],
            createdResponse: {
              idKey: "runId",
              expected: (runId) => ({ runId, status: "queued" }),
            },
            created: (runId) => ({
              runs: [
                {
                  id: runId,
                  listId,
                  requestedBy: userId,
                  producer: "stella",
                  instruction,
                  status: "failed",
                  errorCode: "no_text",
                },
              ],
              sources: [{ runId, listId, entityId, entityVersionId }],
              starts: [{ id: runId, action: AUDIT_ACTION.EXECUTE, userId }],
              jobs: [{ runId, workspaceId, organizationId, userId }],
            }),
          });
        } finally {
          enqueue.mockRestore();
        }
      },
      "/v1/lists/:workspaceId/fact-extractions",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
