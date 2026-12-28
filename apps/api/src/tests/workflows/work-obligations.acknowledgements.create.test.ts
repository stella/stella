import { setSystemTime } from "bun:test";

import {
  WORK_OBLIGATION_EVENT_TYPE,
  WORK_OBLIGATION_STATUS,
} from "@/api/db/schema";
import acknowledge from "@/api/handlers/work-obligations/acknowledgements/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  ACKNOWLEDGED_AT,
  assignedWork,
} from "@/api/tests/helpers/assigned-work-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  acknowledge,
  "a lawyer who takes on their assigned work sees it move to upcoming, other work still waits, and a colleague cannot take it on for them",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const { seed, read } = assignedWork(actors);
    const assigned = await seed(
      WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
    );
    const waiting = await seed(WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT);
    const input = (by: keyof typeof people) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(acknowledge, {
        by,
        matter,
        method: "POST",
        route: "/v1/work-obligations/:workspaceId/:entityId/acknowledge",
        params: { workspaceId: matter, entityId: assigned.entityId },
      });
    };
    setSystemTime(new Date(ACKNOWLEDGED_AT));
    try {
      await expectRefusals(acknowledge, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: NOT_FOUND },
      ]);
      await verify({
        read,
        before: {
          toAcknowledge: new Set([assigned, waiting]),
          upcoming: new Set(),
          completed: new Set(),
          history: [],
          events: new Set(),
        },
        refused: input("owner"),
        refusal: {
          code: 403,
          response: {
            message: "Only the accountable owner can acknowledge this work",
          },
        },
        retry: () => input("lawyer"),
        replay: "stored-response",
        success: { success: true },
        after: {
          toAcknowledge: new Set([waiting]),
          upcoming: new Set([
            {
              ...assigned,
              workflowStatus: WORK_OBLIGATION_STATUS.ACTIVE,
              acknowledgedAt: ACKNOWLEDGED_AT,
            },
          ]),
          completed: new Set(),
          history: [
            {
              obligationEntityId: assigned.entityId,
              actorUserId: people.lawyer.userId,
              type: WORK_OBLIGATION_EVENT_TYPE.ACKNOWLEDGED,
              details: { type: "acknowledged" },
              reason: null,
            },
          ],
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
              resourceId: assigned.entityId,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
