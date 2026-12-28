import * as v from "valibot";

import {
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
} from "@/api/db/schema";
import transition from "@/api/handlers/work-obligations/transition";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import { WORK_OBLIGATION_TRANSITION_ACTION } from "@/api/lib/work-obligations/transitions";
import { assignedWork } from "@/api/tests/helpers/assigned-work-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  transition,
  "a lawyer who completes their work closes its task and keeps the reason, other work stays open, and nobody else can complete it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const { seed, read } = assignedWork(actors);
    const work = await seed(WORK_OBLIGATION_STATUS.ACTIVE);
    const other = await seed(WORK_OBLIGATION_STATUS.ACTIVE);
    const reason = "Filed with the court";
    const input = (by: keyof typeof people) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(transition, {
        by,
        matter,
        method: "POST",
        route: "/v1/work-obligations/:workspaceId/:entityId/transition",
        params: { workspaceId: matter, entityId: work.entityId },
        body: v.parse(transition.config.body, {
          action: WORK_OBLIGATION_TRANSITION_ACTION.COMPLETE,
          reason,
        }),
      });
    };
    await expectRefusals(transition, read, [
      { input: input("intern"), refusal: FORBIDDEN },
      { input: input("stranger"), refusal: NOT_FOUND },
    ]);
    await verify({
      read,
      before: {
        toAcknowledge: new Set(),
        upcoming: new Set([work, other]),
        completed: new Set(),
        history: [],
        events: new Set(),
      },
      refused: input("owner"),
      refusal: {
        code: 403,
        response: {
          message: "Only the accountable owner can complete this work",
        },
      },
      retry: input("lawyer"),
      success: { success: true },
      after: {
        toAcknowledge: new Set(),
        upcoming: new Set([other]),
        completed: new Set([
          {
            ...work,
            workflowStatus: WORK_OBLIGATION_STATUS.COMPLETED,
            taskStatus: TASK_STATUS.DONE,
          },
        ]),
        history: [
          {
            obligationEntityId: work.entityId,
            actorUserId: people.lawyer.userId,
            type: WORK_OBLIGATION_EVENT_TYPE.COMPLETED,
            details: {
              type: "status_changed",
              previousStatus: WORK_OBLIGATION_STATUS.ACTIVE,
              nextStatus: WORK_OBLIGATION_STATUS.COMPLETED,
            },
            reason,
          },
        ],
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
            resourceId: work.entityId,
          },
        ]),
      },
    });
    await expectRefusals(transition, read, [
      {
        input: input("lawyer"),
        refusal: {
          code: 409,
          response: {
            message: "Work cannot make that transition from its current status",
          },
        },
      },
    ]);
  },
);
