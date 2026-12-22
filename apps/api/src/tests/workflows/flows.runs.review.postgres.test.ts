import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import { entities, flowRuns, flowRunSteps } from "@/api/db/schema";
import reviewFlowRun from "@/api/handlers/flows/runs/review";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  reviewFlowRun,
  "a decision settles only the review step it names",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, actorUserId, workspaceId, context, events, pending }) => {
        const hint =
          "Read the run with flows.runs.get. If it is awaiting review, check its " +
          "current step and send that step's index as stepIndex.";
        const code = "flow_review_step_changed";
        const runId = createSafeId<"flowRun">();
        const earlierTaskId = createSafeId<"entity">();
        const currentTaskId = createSafeId<"entity">();
        const kind = "review-gate" as const;
        const startedAt = new Date(createTestClock().now());
        await db.insert(entities).values(
          [earlierTaskId, currentTaskId].map((id) => ({
            id,
            workspaceId,
            kind: "task" as const,
            name: "Agreement review",
            status:
              id === earlierTaskId ? ("done" as const) : ("open" as const),
          })),
        );
        const output = {
          kind,
          decision: "approved" as const,
          userId: actorUserId,
          note: null,
        };
        const seedRun = async (
          id: SafeId<"flowRun">,
          [earlierTask, currentTask]: readonly (SafeId<"entity"> | null)[],
        ) => {
          await db.insert(flowRuns).values({
            id,
            workspaceId,
            definitionId: null,
            definitionSnapshot: {
              name: "Agreement review",
              steps: [
                { kind, name: "Term", instructions: "Check the term." },
                {
                  kind,
                  name: "Liability",
                  instructions: "Check the liability.",
                },
              ],
            },
            status: "awaiting_review",
            currentStepIndex: 1,
            startedAt,
            triggerSource: { type: "schedule" },
          });
          await db.insert(flowRunSteps).values([
            {
              id: createSafeId<"flowRunStep">(),
              runId: id,
              workspaceId,
              index: 0,
              kind,
              status: "completed",
              reviewTaskEntityId: earlierTask,
              output,
              startedAt,
              finishedAt: startedAt,
            },
            {
              id: createSafeId<"flowRunStep">(),
              runId: id,
              workspaceId,
              index: 1,
              kind,
              status: "awaiting_review",
              reviewTaskEntityId: currentTask,
              startedAt,
            },
          ]);
        };
        await seedRun(runId, [earlierTaskId, currentTaskId]);
        // Its review tasks are deleted, so nothing but the index tells its
        // steps apart.
        const taskless = createSafeId<"flowRun">();
        await seedRun(taskless, [null, null]);
        const request = (
          stepIndex: number,
          compete?: () => Promise<unknown>,
          id = runId,
        ) =>
          createTestHandlerContext<Parameters<typeof reviewFlowRun.handler>[0]>(
            {
              ...context(
                "owner",
                compete,
                new Request(
                  `https://example.test/v1/workspaces/${workspaceId}/flows/runs/${id}/review`,
                  { method: "POST" },
                ),
              ),
              workspaceId,
              route: "/v1/workspaces/:workspaceId/flows/runs/:runId/review",
              params: v.parse(reviewFlowRun.config.params, {
                workspaceId,
                runId: id,
              }),
              body: v.parse(reviewFlowRun.config.body, {
                stepIndex,
                decision: "rejected",
                note: "Raise the cap",
              }),
            },
          );
        const settled = {
          kind,
          decision: "rejected",
          userId: actorUserId,
          note: "Raise the cap",
        };
        await verify({
          read: async () => ({
            runs: await db
              .select({ status: flowRuns.status })
              .from(flowRuns)
              .where(eq(flowRuns.id, runId)),
            steps: await db
              .select({
                status: flowRunSteps.status,
                output: flowRunSteps.output,
              })
              .from(flowRunSteps)
              .where(eq(flowRunSteps.runId, runId))
              .orderBy(flowRunSteps.index),
            tasks: new Set(
              await db
                .select({ id: entities.id, status: entities.status })
                .from(entities)
                .where(eq(entities.workspaceId, workspaceId)),
            ),
            audits: await events(),
          }),
          before: {
            runs: [{ status: "awaiting_review" }],
            steps: [
              { status: "completed", output },
              { status: "awaiting_review", output: null },
            ],
            tasks: new Set([
              { id: earlierTaskId, status: "done" },
              { id: currentTaskId, status: "open" },
            ]),
            audits: [],
          },
          refused: request(0),
          refusal: {
            code: 409,
            response: {
              code,
              message: "This review step is no longer open.",
              hint,
            },
          },
          retry: request(
            1,
            async () => await reviewFlowRun.handler(request(1)),
          ),
          success: { runId, status: "cancelled" },
          after: {
            runs: [{ status: "cancelled" }],
            steps: [
              { status: "completed", output },
              { status: "completed", output: settled },
            ],
            tasks: new Set([
              { id: earlierTaskId, status: "done" },
              { id: currentTaskId, status: "done" },
            ]),
            audits: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.REVIEW,
                resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
                resourceId: runId,
              },
            ],
          },
        });
        const tasklessSteps = async () =>
          await db
            .select({ status: flowRunSteps.status })
            .from(flowRunSteps)
            .where(eq(flowRunSteps.runId, taskless))
            .orderBy(flowRunSteps.index);
        deepStrictEqual(
          unwrapStatus(
            await reviewFlowRun.handler(request(0, undefined, taskless)),
          ),
          {
            code: 409,
            value: {
              code,
              message: "This review step is no longer open.",
              hint,
            },
          },
        );
        deepStrictEqual(await tasklessSteps(), [
          { status: "completed" },
          { status: "awaiting_review" },
        ]);
        deepStrictEqual(
          await reviewFlowRun.handler(request(1, undefined, taskless)),
          { runId: taskless, status: "cancelled" },
        );
        deepStrictEqual(await tasklessSteps(), [
          { status: "completed" },
          { status: "completed" },
        ]);
        const [competing] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(competing), {
          code: 409,
          value: { code, message: "This run is not awaiting review.", hint },
        });
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
