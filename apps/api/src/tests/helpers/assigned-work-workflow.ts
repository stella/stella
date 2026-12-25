import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  entities,
  WORK_OBLIGATION_STATUS,
  workObligationEvents,
  workObligations,
} from "@/api/db/schema";
import listMyWork from "@/api/handlers/work-obligations/queues/list";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Queue = "completed" | "to_acknowledge" | "upcoming";

export const ACKNOWLEDGED_AT = "2026-03-02T09:00:00.000Z";

const listedWork = v.object({
  items: v.array(
    v.object({
      entityId: v.string(),
      workflowStatus: v.string(),
      acknowledgedAt: v.nullable(v.string()),
      taskStatus: v.string(),
    }),
  ),
});

/** The lawyer's governed work in the first matter, by the queue it waits in. */
export const assignedWork = ({
  people,
  request,
  eventsAbout,
  ids,
  testDb,
}: Actors) => {
  const seed = async (
    status: (typeof WORK_OBLIGATION_STATUS)[
      "ACTIVE" | "AWAITING_ACKNOWLEDGEMENT"],
  ) => {
    const entityId = createSafeId<"entity">();
    const acknowledged =
      status === WORK_OBLIGATION_STATUS.ACTIVE
        ? {
            acknowledgedAt: new Date(ACKNOWLEDGED_AT),
            acknowledgedByUserId: people.lawyer.userId,
          }
        : {};
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "task",
      name: "File the appeal",
      status: TASK_STATUS.OPEN,
      createdBy: people.owner.userId,
    });
    await testDb.insert(workObligations).values({
      entityId,
      workspaceId: ids.wsA1,
      ownerUserId: people.lawyer.userId,
      createdByUserId: people.owner.userId,
      status,
      ...acknowledged,
    });
    return {
      entityId,
      workflowStatus: status,
      acknowledgedAt: acknowledged.acknowledgedAt?.toISOString() ?? null,
      taskStatus: TASK_STATUS.OPEN,
    };
  };
  const queue = async (name: Queue) => {
    const { items } = await shownBy(
      listMyWork,
      listedWork,
      request(listMyWork, {
        by: "lawyer",
        method: "GET",
        route: "/v1/my-work",
        query: { queue: name, asOf: "2026-03-02" },
      }),
    );
    return new Set(items);
  };
  const read = async () => ({
    toAcknowledge: await queue("to_acknowledge"),
    upcoming: await queue("upcoming"),
    completed: await queue("completed"),
    history: await testDb
      .select({
        obligationEntityId: workObligationEvents.obligationEntityId,
        actorUserId: workObligationEvents.actorUserId,
        type: workObligationEvents.type,
        details: workObligationEvents.details,
        reason: workObligationEvents.reason,
      })
      .from(workObligationEvents)
      .where(eq(workObligationEvents.workspaceId, ids.wsA1)),
    events: await eventsAbout(AUDIT_RESOURCE_TYPE.WORK_OBLIGATION),
  });
  return { seed, read };
};
