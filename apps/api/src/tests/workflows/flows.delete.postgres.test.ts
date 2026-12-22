import { eq, inArray } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { flowDefinitions, flowRuns, schedulerJobs } from "@/api/db/schema";
import deleteFlowDefinition from "@/api/handlers/flows/delete";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { FlowDefinitionSnapshot } from "@/api/lib/flows/flow-types";
import {
  FLOW_RUN_TASK,
  flowScheduleJobId,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { reconcileCommittedFlowSchedule } from "@/api/lib/scheduler/jobs";
import { withDefinitionWorkflow } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteFlowDefinition,
  "only one authorized delete removes a flow and its schedule, keeping completed runs",
  async (verify, databaseUrl) => {
    await withDefinitionWorkflow(
      databaseUrl,
      async ({
        db,
        organizationId,
        actorUserId,
        workspaceId,
        context,
        events,
      }) => {
        const id = createSafeId<"flowDefinition">();
        const siblingId = createSafeId<"flowDefinition">();
        const snapshot = {
          name: "Agreement review",
          steps: [
            {
              kind: "review-gate",
              name: "Review",
              instructions: "Review the term.",
            },
          ],
        } satisfies FlowDefinitionSnapshot;
        const trigger = {
          type: "schedule",
          workspaceId,
          schedule: { frequency: "daily", hourUtc: 12 },
        } as const;
        const target = { id, ...snapshot };
        const sibling = { ...snapshot, id: siblingId, name: "Renewal review" };
        await db.insert(flowDefinitions).values(
          [target, sibling].map((definition) => ({
            ...definition,
            organizationId,
            trigger,
            enabled: true,
            createdByUserId: actorUserId,
          })),
        );
        const run = {
          id: createSafeId<"flowRun">(),
          definitionId: id,
          definitionSnapshot: snapshot,
          status: "completed",
        } as const;
        await db.insert(flowRuns).values({
          ...run,
          workspaceId,
          triggerSource: { type: "schedule" },
          finishedAt: new Date("2026-01-02T12:15:00Z"),
        });
        const jobIds = [flowScheduleJobId(id), flowScheduleJobId(siblingId)];
        try {
          await reconcileCommittedFlowSchedule({ organizationId, id });
          await reconcileCommittedFlowSchedule({
            organizationId,
            id: siblingId,
          });
          const input = (
            role: "intern" | "owner",
            compete?: () => Promise<unknown>,
          ) =>
            createTestHandlerContext<
              Parameters<typeof deleteFlowDefinition.handler>[0]
            >({
              ...context(role, compete),
              params: v.parse(deleteFlowDefinition.config.params, {
                flowId: id,
              }),
            });
          const read = async () => {
            const audits = await events();
            const definitions = await db
              .select({
                id: flowDefinitions.id,
                name: flowDefinitions.name,
                steps: flowDefinitions.steps,
              })
              .from(flowDefinitions)
              .where(eq(flowDefinitions.organizationId, organizationId));
            const jobs = await db
              .select({ id: schedulerJobs.id, task: schedulerJobs.task })
              .from(schedulerJobs)
              .where(inArray(schedulerJobs.id, jobIds));
            return {
              definitions: Object.fromEntries(
                definitions.map((row) => [row.id, row]),
              ),
              jobs: Object.fromEntries(jobs.map((row) => [row.id, row.task])),
              runs: await db
                .select({
                  id: flowRuns.id,
                  definitionId: flowRuns.definitionId,
                  definitionSnapshot: flowRuns.definitionSnapshot,
                  status: flowRuns.status,
                })
                .from(flowRuns)
                .where(eq(flowRuns.workspaceId, workspaceId)),
              audits,
            };
          };
          const before = {
            definitions: { [id]: target, [siblingId]: sibling },
            jobs: {
              [flowScheduleJobId(id)]: FLOW_RUN_TASK,
              [flowScheduleJobId(siblingId)]: FLOW_RUN_TASK,
            },
            runs: [run],
            audits: [],
          };
          deepStrictEqual(await read(), before);
          const scenario = {
            read,
            before,
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input(
              "owner",
              async () => await deleteFlowDefinition.handler(input("owner")),
            ),
            success: {},
            after: {
              definitions: { [siblingId]: sibling },
              jobs: { [flowScheduleJobId(siblingId)]: FLOW_RUN_TASK },
              runs: [{ ...run, definitionId: null }],
              audits: [
                {
                  userId: actorUserId,
                  action: AUDIT_ACTION.DELETE,
                  resourceType: AUDIT_RESOURCE_TYPE.FLOW_DEFINITION,
                  resourceId: id,
                },
              ],
            },
          };
          await verify(scenario);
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
