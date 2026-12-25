import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";

import { flowDefinitions, flowRuns, flowRunSteps } from "@/api/db/schema";
import startFlowRun from "@/api/handlers/flows/runs/start";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import * as flowRunQueue from "@/api/lib/flows/flow-run-queue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  startFlowRun,
  "repeating a start under one run id returns the first run, also while it is being written",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({
        db,
        organizationId,
        actorUserId,
        workspaceId,
        context,
        events,
        pending,
      }) => {
        // The queue needs Redis; the run rows are what a repeat has to find.
        const queued = spyOn(
          flowRunQueue,
          "enqueueFlowStep",
        ).mockImplementation(
          committedEnqueue(
            "enqueueFlowStep",
            async () => await Promise.resolve(),
          ),
        );
        try {
          const runId = createSafeId<"flowRun">();
          const definitionId = createSafeId<"flowDefinition">();
          await db.insert(flowDefinitions).values({
            id: definitionId,
            organizationId,
            createdByUserId: actorUserId,
            name: "Agreement review",
            steps: [
              {
                kind: "review-gate",
                name: "Review",
                instructions: "Check the term.",
              },
            ],
            trigger: { type: "manual" },
            enabled: true,
          });
          const model = {
            provider: "openai",
            modelId: BYOK_DEFAULT_MODELS.openai.chat.modelId,
          } as const;
          const request = (
            inputEntityIds: SafeId<"entity">[],
            compete?: () => Promise<unknown>,
          ) =>
            createTestHandlerContext<
              Parameters<typeof startFlowRun.handler>[0]
            >({
              ...context(
                "owner",
                compete,
                new Request(
                  `https://example.test/v1/workspaces/${workspaceId}/flows/runs`,
                  { method: "POST" },
                ),
              ),
              workspaceId,
              orgAIConfig: {
                providers: [{ provider: "openai", apiKey: "test-key" }],
                overrideModels: {
                  chat: model,
                  fast: model,
                  pdf: model,
                  reasoning: model,
                },
                decision: null,
              },
              route: "/v1/workspaces/:workspaceId/flows/runs",
              body: v.parse(startFlowRun.config.body, {
                runId,
                definitionId,
                inputEntityIds,
              }),
            });
          await verify({
            read: async () => ({
              runs: await db
                .select({ id: flowRuns.id, status: flowRuns.status })
                .from(flowRuns)
                .where(eq(flowRuns.workspaceId, workspaceId)),
              steps: await db
                .select({
                  runId: flowRunSteps.runId,
                  status: flowRunSteps.status,
                })
                .from(flowRunSteps)
                .where(eq(flowRunSteps.workspaceId, workspaceId)),
              audits: await events(),
            }),
            before: { runs: [], steps: [], audits: [] },
            refused: request([createSafeId<"entity">()]),
            refusal: {
              code: 404,
              response: { message: "Not found" },
            },
            retry: () =>
              request([], async () => await startFlowRun.handler(request([]))),
            replay: "same-success",
            success: { runId, status: "pending" },
            after: {
              runs: [{ id: runId, status: "pending" }],
              steps: [{ runId, status: "pending" }],
              audits: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.EXECUTE,
                  resourceType: AUDIT_RESOURCE_TYPE.FLOW_RUN,
                  resourceId: runId,
                },
              ],
            },
          });
          const [competing] = await Promise.all(pending);
          deepStrictEqual(unwrapStatus(competing), {
            code: undefined,
            value: { runId, status: "pending" },
          });
        } finally {
          queued.mockRestore();
        }
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
