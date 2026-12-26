import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { documentReviewRuns, playbookDefinitions } from "@/api/db/schema";
import runPlaybook from "@/api/handlers/playbooks/run";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/document-review/run-queue";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  runPlaybook,
  "a missing playbook leaves no review, then the matter queues exactly the pinned current file",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
    const scope = { organizationId, workspaceIds: [workspaceId], userId };
    const playbookId = createSafeId<"playbookDefinition">();
    const audits: string[] = [];
    const input = (id: typeof playbookId) =>
      createTestHandlerContext<Parameters<typeof runPlaybook.handler>[0]>({
        workspaceId,
        params: { workspaceId, playbookId: id },
        body: { projection: "none" },
        user: { id: userId },
        session: { activeOrganizationId: organizationId },
        getActiveWorkspaceIds: async () => [workspaceId],
        getAccessibleWorkspaces: async () => [
          { id: workspaceId, status: "active" },
        ],
        getWorkspaceAccess: async () => ({
          id: workspaceId,
          status: "active",
        }),
        safeDb: memberSafeDb(testDb, scope),
        scopedDb: memberScopedDb(testDb, scope),
        audit: (_tx, event) => {
          for (const row of Array.isArray(event) ? event : [event]) {
            audits.push(row.resourceId);
          }
        },
      });
    const enqueue = spyOn(
      queue,
      "enqueueDocumentReviewRuns",
    ).mockImplementation(
      committedEnqueue(
        "enqueueDocumentReviewRuns",
        async () => await Promise.resolve(),
      ),
    );
    try {
      await testDb.insert(playbookDefinitions).values({
        id: playbookId,
        organizationId,
        name: "Notice periods",
        positions: {
          version: 3,
          items: [
            {
              mode: "extract",
              sourceId: createSafeId<"property">(),
              issue: "Notice period",
              enabled: true,
              ask: {
                question: "What is the notice period?",
                content: { version: 1, type: "text" },
              },
            },
          ],
        },
      });
      await verify({
        read: async () => {
          const runs = await testDb
            .select({
              runId: documentReviewRuns.id,
              playbook: documentReviewRuns.playbookDefinitionId,
              entity: documentReviewRuns.entityId,
              version: documentReviewRuns.entityVersionId,
              file: documentReviewRuns.fileFieldId,
              status: documentReviewRuns.status,
            })
            .from(documentReviewRuns)
            .where(eq(documentReviewRuns.workspaceId, workspaceId));
          const jobs = enqueue.mock.calls.flatMap(([batch]) => batch);
          return {
            runs: runs.map(({ runId, ...row }) => ({
              ...row,
              queuedJobs: jobs.filter(
                (job) =>
                  job.runId === runId &&
                  job.workspaceId === workspaceId &&
                  job.organizationId === organizationId &&
                  job.userId === userId,
              ).length,
            })),
            jobs: jobs.length,
            audits: [...audits],
          };
        },
        before: { runs: [], jobs: 0, audits: [] },
        refused: input(createSafeId<"playbookDefinition">()),
        refusal: { code: 404, response: { message: "Playbook not found" } },
        retry: input(playbookId),
        success: {
          runPropertyCount: 0,
          documentRunCount: 1,
          documentsWithoutRun: 0,
        },
        after: {
          runs: [
            {
              playbook: playbookId,
              entity: ids.entityA1,
              version: ids.entityVersionA1,
              file: ids.fileFieldA1,
              status: "queued",
              queuedJobs: 1,
            },
          ],
          jobs: 1,
          audits: [playbookId],
        },
      });
    } finally {
      enqueue.mockRestore();
      await testDb
        .delete(documentReviewRuns)
        .where(eq(documentReviewRuns.playbookDefinitionId, playbookId));
      await testDb
        .delete(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookId));
    }
  },
);
