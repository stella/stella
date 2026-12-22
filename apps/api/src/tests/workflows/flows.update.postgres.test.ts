import { eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { flowDefinitions, schedulerJobs } from "@/api/db/schema";
import updateFlow from "@/api/handlers/flows/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { FlowDefinitionInput } from "@/api/lib/flows/flow-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import {
  FLOW_RUN_TASK,
  flowScheduleJobId,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { reconcileCommittedFlowSchedule } from "@/api/lib/scheduler/jobs";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateFlow,
  "editing a scheduled flow removes only its job and rejects a waiting editor with the previous revision",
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
        const id = createSafeId<"flowDefinition">();
        const neighborId = createSafeId<"flowDefinition">();
        // Keep the stored revision ahead of the database clock to exercise its minimum increment.
        const start = new Date("2099-01-01T00:00:00Z");
        const next = new Date(start.getTime() + 1);
        const target = {
          id,
          organizationId,
          createdByUserId: actorUserId,
          updatedAt: start,
          name: "Daily review",
          description: "Review new agreements",
          steps: [
            {
              kind: "review-gate",
              name: "Review",
              instructions: "Check the term.",
            },
          ],
          trigger: {
            type: "schedule",
            workspaceId,
            schedule: { frequency: "daily", hourUtc: 12 },
          },
          enabled: true,
        } satisfies typeof flowDefinitions.$inferInsert;
        const neighbor = { ...target, id: neighborId, name: "Lease review" };
        await db.insert(flowDefinitions).values([target, neighbor]);
        const job = (definitionId: typeof id) => ({
          id: flowScheduleJobId(definitionId),
          task: FLOW_RUN_TASK,
          enabled: true,
          payload: { definitionId },
        });
        const jobIds = [flowScheduleJobId(id), flowScheduleJobId(neighborId)];
        try {
          await reconcileCommittedFlowSchedule({ organizationId, id });
          await reconcileCommittedFlowSchedule({
            organizationId,
            id: neighborId,
          });
          const read = async () => ({
            audits: await events(),
            definitions: new Set(
              await db
                .select({
                  id: flowDefinitions.id,
                  organizationId: flowDefinitions.organizationId,
                  createdByUserId: flowDefinitions.createdByUserId,
                  name: flowDefinitions.name,
                  description: flowDefinitions.description,
                  steps: flowDefinitions.steps,
                  trigger: flowDefinitions.trigger,
                  enabled: flowDefinitions.enabled,
                  updatedAt: flowDefinitions.updatedAt,
                })
                .from(flowDefinitions)
                .where(eq(flowDefinitions.organizationId, organizationId)),
            ),
            jobs: new Set(
              await db
                .select({
                  id: schedulerJobs.id,
                  task: schedulerJobs.task,
                  enabled: schedulerJobs.enabled,
                  payload: schedulerJobs.payload,
                })
                .from(schedulerJobs)
                .where(inArray(schedulerJobs.id, jobIds)),
            ),
          });
          const replacement = {
            name: "Manual review",
            description: null,
            steps: [
              {
                kind: "review-gate",
                name: "Review",
                instructions: "Check indemnities.",
              },
            ],
            trigger: { type: "manual" },
            enabled: false,
          } satisfies FlowDefinitionInput;
          const input = (
            name: string,
            revision: Date,
            compete?: () => Promise<unknown>,
          ) =>
            createTestHandlerContext<Parameters<typeof updateFlow.handler>[0]>({
              ...context(
                "owner",
                compete,
                new Request(`https://example.test/v1/flows/${id}`, {
                  method: "PUT",
                }),
              ),
              route: "/v1/flows/:flowId",
              params: { flowId: id },
              body: v.parse(updateFlow.config.body, {
                ...replacement,
                name,
                expectedUpdatedAt: revision.toISOString(),
              }),
            });
          const conflict = {
            code: VERSION_CONFLICT_ERROR_CODE,
            message:
              "Flow changed while it was being edited; reload and try again",
          };
          await verify({
            read,
            before: {
              definitions: new Set([target, neighbor]),
              jobs: new Set([job(id), job(neighborId)]),
              audits: [],
            },
            refused: input("Stale edit", new Date(0)),
            refusal: { code: 409, response: conflict },
            retry: input(
              replacement.name,
              start,
              async () =>
                await updateFlow.handler(input("Waiting edit", start)),
            ),
            success: { id, updatedAt: next.toISOString() },
            after: {
              definitions: new Set([
                neighbor,
                { ...target, ...replacement, updatedAt: next },
              ]),
              jobs: new Set([job(neighborId)]),
              audits: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.UPDATE,
                  resourceType: AUDIT_RESOURCE_TYPE.FLOW_DEFINITION,
                  resourceId: id,
                },
              ],
            },
          });
          const [competing] = await Promise.all(pending);
          deepStrictEqual(unwrapStatus(competing), {
            code: 409,
            value: conflict,
          });
        } finally {
          await db
            .delete(schedulerJobs)
            .where(inArray(schedulerJobs.id, jobIds));
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
