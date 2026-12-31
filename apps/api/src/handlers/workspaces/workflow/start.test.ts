import { expect, mock, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { WORKFLOW_START_STATUSES } from "@/api/lib/workflow-queue";
import type {
  startWorkflow,
  WorkflowStartStatus,
} from "@/api/lib/workflow-queue";
import { allowExtractionStart } from "@/api/tests/helpers/extraction-start-authority";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { createWorkflowStart } from "./start";

const entityId = toSafeId<"entity">("entity_test");
const { scopedDb, safeDb } = createScopedDbMock(
  {},
  { visibleResources: { entity: [entityId] } },
);

const startAnswering = async (status: WorkflowStartStatus) => {
  const workflowStart = createWorkflowStart({
    authorizeExtractionStart: allowExtractionStart,
    columnRunRefusal: async () => await Promise.resolve(null),
    startWorkflow: mock<typeof startWorkflow>().mockResolvedValue({ status }),
  });
  return await workflowStart.handler(
    createTestHandlerContext<Parameters<typeof workflowStart.handler>[0]>({
      audit: NO_AUDIT,
      body: { entityIds: [entityId] },
      safeDb,
      scopedDb,
    }),
  );
};

// Who may start one, and what it queues, is proven on stored rows in
// tests/workflows/matters.workflow.start.test.ts.
test("a failed enqueue is answered as an error status, never as a started workflow", async () => {
  // Exercises the whole status set the queue can answer, so a new status
  // cannot reach the wire without this test recording which side it took:
  // clients read any 2xx as "the extraction is running".
  const rejected: { status: WorkflowStartStatus; code: number }[] = [];
  const reported: WorkflowStartStatus[] = [];
  for (const status of WORKFLOW_START_STATUSES) {
    // await-in-loop: the authority double swaps one shared spy per call.
    const result = await startAnswering(status);
    if ("code" in result) {
      rejected.push({ status, code: result.code });
      continue;
    }
    expect(status).toBe(result.status);
    reported.push(status);
  }

  expect(rejected).toEqual([
    { status: "failed", code: 500 },
    { status: "refused", code: 500 },
    { status: "waiting-list-full", code: 409 },
  ]);
  expect(reported).toHaveLength(
    WORKFLOW_START_STATUSES.length - rejected.length,
  );
});
