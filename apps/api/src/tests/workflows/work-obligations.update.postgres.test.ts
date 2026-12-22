import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import {
  auditLogs,
  entities,
  flowRuns,
  flowRunSteps,
  WORK_OBLIGATION_SOURCE,
  WORK_OBLIGATION_STATUS,
  workObligations,
} from "@/api/db/schema";
import updateWorkObligation from "@/api/handlers/work-obligations/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { withOverlappingWrites } from "@/api/tests/helpers/definition-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateWorkObligation,
  "a review task keeps its workflow source while two people set its target and its deadline",
  async (verify, databaseUrl) => {
    await withOverlappingWrites(
      databaseUrl,
      async ({ db, workspaceId, actorUserId, context, pending }) => {
        const entityId = createSafeId<"entity">();
        const runId = createSafeId<"flowRun">();
        const kind = "review-gate" as const;
        const startedAt = new Date(createTestClock().now());
        await db.insert(entities).values({
          id: entityId,
          workspaceId,
          kind: "task",
          name: "Agreement review",
          status: "open",
        });
        await db.insert(workObligations).values({
          entityId,
          workspaceId,
          sourceType: WORK_OBLIGATION_SOURCE.FLOW,
          status: WORK_OBLIGATION_STATUS.UNASSIGNED,
        });
        await db.insert(flowRuns).values({
          id: runId,
          workspaceId,
          status: "awaiting_review",
          startedAt,
          definitionSnapshot: {
            name: "Agreement review",
            steps: [{ kind, name: "Term", instructions: "Check the term." }],
          },
          triggerSource: { type: "schedule" },
        });
        await db.insert(flowRunSteps).values({
          id: createSafeId<"flowRunStep">(),
          workspaceId,
          runId,
          index: 0,
          kind,
          status: "awaiting_review",
          reviewTaskEntityId: entityId,
          startedAt,
        });

        type Context = Parameters<typeof updateWorkObligation.handler>[0];
        const input = (
          body: Context["body"],
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Context>({
            ...context(
              "owner",
              compete,
              new Request(
                `https://example.test/v1/work-obligations/${workspaceId}/${entityId}`,
                { method: "PATCH" },
              ),
            ),
            workspaceId,
            params: { workspaceId, entityId },
            route: "/v1/work-obligations/:workspaceId/:entityId",
            body: v.parse(updateWorkObligation.config.body, body),
          });
        const target = "2026-02-10";
        const deadline = "2026-03-01";
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: entityId,
          userId: actorUserId,
        };
        const obligation = {
          sourceType: WORK_OBLIGATION_SOURCE.FLOW,
          status: WORK_OBLIGATION_STATUS.UNASSIGNED,
        };

        await verify({
          read: async () => {
            await Promise.all(pending);
            return {
              obligations: await db
                .select({
                  sourceType: workObligations.sourceType,
                  status: workObligations.status,
                  workingTargetDate: workObligations.workingTargetDate,
                  hardDeadlineDate: workObligations.hardDeadlineDate,
                  dueDate: entities.dueDate,
                })
                .from(workObligations)
                .innerJoin(entities, eq(entities.id, workObligations.entityId))
                .where(eq(workObligations.workspaceId, workspaceId)),
              events: await db
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                  changes: auditLogs.changes,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(
                      auditLogs.resourceType,
                      AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
                    ),
                  ),
                )
                .orderBy(auditLogs.createdAt, auditLogs.id),
            };
          },
          before: {
            obligations: [
              {
                ...obligation,
                workingTargetDate: null,
                hardDeadlineDate: null,
                dueDate: null,
              },
            ],
            events: [],
          },
          refused: input({ sourceType: WORK_OBLIGATION_SOURCE.MANUAL }),
          refusal: {
            code: 409,
            response: {
              message: "A workflow review task's source cannot be changed",
            },
          },
          retry: input(
            { workingTargetDate: target },
            async () =>
              await updateWorkObligation.handler(
                input({ hardDeadlineDate: deadline }),
              ),
          ),
          success: { success: true },
          after: {
            obligations: [
              {
                ...obligation,
                workingTargetDate: target,
                hardDeadlineDate: deadline,
                dueDate: target,
              },
            ],
            events: [
              {
                ...event,
                changes: { workingTargetDate: { old: null, new: target } },
              },
              {
                ...event,
                changes: { hardDeadlineDate: { old: null, new: deadline } },
              },
            ],
          },
        });
        deepStrictEqual(await Promise.all(pending), [{ success: true }]);
      },
      "matter",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
