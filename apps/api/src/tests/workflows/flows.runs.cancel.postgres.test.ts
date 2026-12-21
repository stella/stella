import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import { flowRuns, flowRunSteps } from "@/api/db/schema";
import cancelFlowRun from "@/api/handlers/flows/runs/cancel";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  cancelFlowRun,
  "cancelling a pending document creation skips the write and records one cancellation",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, actorUserId, workspaceId, context, events, pending }) => {
        const runId = createSafeId<"flowRun">();
        const kind = "create-document";
        await db.insert(flowRuns).values({
          id: runId,
          workspaceId,
          definitionId: null,
          definitionSnapshot: {
            name: "Correspondence",
            steps: [{ kind, name: "Draft", documentTitle: "Letter" }],
          },
          status: "running",
          startedAt: new Date(createTestClock().now()),
          triggerSource: { type: "schedule" },
        });
        await db.insert(flowRunSteps).values({
          id: createSafeId<"flowRunStep">(),
          runId,
          workspaceId,
          index: 0,
          kind,
          status: "pending",
        });
        const request = (id: typeof runId, compete?: () => Promise<unknown>) =>
          createTestHandlerContext<Parameters<typeof cancelFlowRun.handler>[0]>(
            {
              ...context(
                "owner",
                compete,
                new Request(
                  `https://example.test/v1/workspaces/${workspaceId}/flows/runs/${id}/cancel`,
                  { method: "POST" },
                ),
              ),
              workspaceId,
              route: "/v1/workspaces/:workspaceId/flows/runs/:runId/cancel",
              params: v.parse(cancelFlowRun.config.params, {
                workspaceId,
                runId: id,
              }),
            },
          );
        await verify({
          read: async () => ({
            runs: await db
              .select({ status: flowRuns.status })
              .from(flowRuns)
              .where(eq(flowRuns.id, runId)),
            steps: await db
              .select({ status: flowRunSteps.status })
              .from(flowRunSteps)
              .where(eq(flowRunSteps.runId, runId)),
            audits: await events(),
          }),
          before: {
            runs: [{ status: "running" }],
            steps: [{ status: "pending" }],
            audits: [],
          },
          refused: request(createSafeId<"flowRun">()),
          refusal: { code: 404, response: { message: "Flow run not found" } },
          retry: request(
            runId,
            async () => await cancelFlowRun.handler(request(runId)),
          ),
          success: { runId, status: "cancelled" },
          after: {
            runs: [{ status: "cancelled" }],
            steps: [{ status: "skipped" }],
            audits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.CANCEL,
                resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
                resourceId: runId,
              },
            ],
          },
        });
        const [competing] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(competing), {
          code: 409,
          value: { message: "This run changed before it could be cancelled." },
        });
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
