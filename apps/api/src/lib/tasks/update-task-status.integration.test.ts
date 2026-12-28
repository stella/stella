import { panic, Result } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  workObligationEvents,
  workObligations,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { updateTaskHandler } from "@/api/lib/tasks/update-task";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
const testState = createTestState({ file: import.meta.path, config: env });
const taskIds: SafeId<"entity">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    if (taskIds.length > 0) {
      await testDb.delete(entities).where(inArray(entities.id, taskIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

/** Assigned work as it stands: its state, and what its task shows for it. */
const STATES = {
  unassigned: { owned: false, acknowledged: false, taskStatus: "open" },
  awaiting_acknowledgement: {
    owned: true,
    acknowledged: false,
    taskStatus: "open",
  },
  active: { owned: true, acknowledged: true, taskStatus: "in_progress" },
  completed: { owned: true, acknowledged: true, taskStatus: "done" },
  cancelled: { owned: true, acknowledged: true, taskStatus: "cancelled" },
} as const;
type State = keyof typeof STATES;

type Dates = Pick<
  typeof workObligations.$inferInsert,
  "hardDeadlineDate" | "type" | "workingTargetDate"
>;

/** A task of the first member, who owns the work it stands for. */
const seedWork = async (state: State, dates: Dates = {}) => {
  const { owned, acknowledged, taskStatus } = STATES[state];
  const entityId = createSafeId<"entity">();
  taskIds.push(entityId);
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "File the reply",
    status: taskStatus,
    dueDate: dates.workingTargetDate ?? null,
    createdBy: ids.userA2,
  });
  await testDb.insert(workObligations).values({
    entityId,
    workspaceId: ids.wsA1,
    ownerUserId: owned ? ids.userA1 : null,
    status: state,
    acknowledgedAt: acknowledged ? new Date("2026-04-30T09:05:00Z") : null,
    acknowledgedByUserId: acknowledged ? ids.userA1 : null,
    createdByUserId: ids.userA2,
    ...dates,
  });
  return entityId;
};

const read = async (entityId: SafeId<"entity">) => ({
  task: await testDb.query.entities.findFirst({
    where: { id: { eq: entityId } },
  }),
  work: await testDb.query.workObligations.findFirst({
    where: { entityId: { eq: entityId } },
  }),
  events: await testDb
    .select({
      actorUserId: workObligationEvents.actorUserId,
      details: workObligationEvents.details,
      reason: workObligationEvents.reason,
      type: workObligationEvents.type,
    })
    .from(workObligationEvents)
    .where(eq(workObligationEvents.obligationEntityId, entityId)),
});

type ChangeTaskOptions = {
  taskId: SafeId<"entity">;
  by: "owner" | "colleague";
  status?: string;
  dueDate?: string;
  governedWorkflow?: boolean;
  workflowReason?: string;
};

/** Changes a task the way a board or a task list does. */
const changeTask = async ({
  taskId,
  by,
  governedWorkflow = true,
  ...body
}: ChangeTaskOptions) => {
  const userId = by === "owner" ? ids.userA1 : ids.userA2;
  const audited: AuditEvent[] = [];
  const result = await Result.gen(() =>
    updateTaskHandler({
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(testDb, [ids.wsA1], ids.orgA, userId),
      ),
      workspaceId: ids.wsA1,
      userId,
      recordAuditEvent: async (_tx, events) => {
        audited.push(...[events].flat());
      },
      body: { taskId, ...body },
      features: { governedWorkflow, legalLists: true },
    }),
  );
  return {
    result,
    workAudits: audited.flatMap(({ action, resourceType }) =>
      resourceType === AUDIT_RESOURCE_TYPE.WORK_OBLIGATION ? [action] : [],
    ),
  };
};

type Move = { from: State; by: ChangeTaskOptions["by"]; status: string };

type AllowedMove = Move & {
  to: State;
  type: "cancelled" | "completed" | "reopened";
  audit: string;
};

const ALLOWED: AllowedMove[] = [
  {
    from: "active",
    by: "owner",
    status: "done",
    to: "completed",
    type: "completed",
    audit: AUDIT_ACTION.UPDATE,
  },
  ...(["unassigned", "awaiting_acknowledgement", "active"] as const).flatMap(
    (from) =>
      (["owner", "colleague"] as const).map((by) => ({
        from,
        by,
        status: "cancelled",
        to: "cancelled" as const,
        type: "cancelled" as const,
        audit: AUDIT_ACTION.CANCEL,
      })),
  ),
  ...(["completed", "cancelled"] as const).map((from) => ({
    from,
    by: "owner" as const,
    status: "in_progress",
    to: "active" as const,
    type: "reopened" as const,
    audit: AUDIT_ACTION.UPDATE,
  })),
];

const REFUSED: (Move & { message: string })[] = [
  {
    from: "active",
    by: "colleague",
    status: "done",
    message: "Only the accountable owner can complete this work",
  },
  {
    from: "unassigned",
    by: "owner",
    status: "done",
    message: "Work that is unassigned cannot be completed",
  },
  {
    from: "awaiting_acknowledgement",
    by: "owner",
    status: "done",
    message: "Work that is awaiting acknowledgement cannot be completed",
  },
  {
    from: "completed",
    by: "owner",
    status: "cancelled",
    message:
      "Work that is completed must be reopened before it can be cancelled",
  },
  {
    from: "cancelled",
    by: "owner",
    status: "done",
    message:
      "Work that is cancelled must be reopened before it can be completed",
  },
];

describe("setting the status of a task someone is accountable for", () => {
  test.each(ALLOWED)(
    "$by moves $from work to $status, and the work follows the task",
    async ({ from, by, status, to, type, audit }) => {
      const taskId = await seedWork(from);
      const neighbourId = await seedWork(from);
      const neighbour = await read(neighbourId);

      const { result, workAudits } = await changeTask({ taskId, by, status });

      expect(Result.isOk(result)).toBe(true);
      const after = await read(taskId);
      expect(after.task?.status).toBe(status);
      expect(after.work).toMatchObject({
        status: to,
        ownerUserId: STATES[from].owned ? ids.userA1 : null,
      });
      expect(after.events).toEqual([
        {
          actorUserId: by === "owner" ? ids.userA1 : ids.userA2,
          details: {
            type: "status_changed",
            previousStatus: from,
            nextStatus: to,
          },
          reason: null,
          type,
        },
      ]);
      expect(workAudits.map(String)).toEqual([audit]);
      expect(await read(neighbourId)).toEqual(neighbour);
    },
  );

  test.each(REFUSED)(
    "$by cannot move $from work to $status, and nothing changes",
    async ({ from, by, status, message }) => {
      const taskId = await seedWork(from);
      const before = await read(taskId);

      const { result, workAudits } = await changeTask({ taskId, by, status });

      if (Result.isOk(result)) {
        panic("The move was accepted");
      }
      expect(result.error).toMatchObject({ status: 409, message });
      expect(await read(taskId)).toEqual(before);
      expect(workAudits).toEqual([]);
    },
  );

  test.each([
    { given: "   ", kept: null },
    { given: " client withdrew ", kept: "client withdrew" },
  ])("a cancellation's reason %j is kept with it", async ({ given, kept }) => {
    const taskId = await seedWork("active");

    const { result } = await changeTask({
      taskId,
      by: "colleague",
      status: "cancelled",
      workflowReason: given,
    });

    expect(Result.isOk(result)).toBe(true);
    expect((await read(taskId)).events).toMatchObject([{ reason: kept }]);
  });

  test("setting the status the work already has records nothing", async () => {
    const taskId = await seedWork("completed");
    const before = await read(taskId);

    const { result, workAudits } = await changeTask({
      taskId,
      by: "colleague",
      status: "done",
    });

    expect(Result.isOk(result)).toBe(true);
    const after = await read(taskId);
    expect({ work: after.work, events: after.events }).toEqual({
      work: before.work,
      events: [],
    });
    expect(workAudits).toEqual([]);
  });

  test("where work needs no owner, anyone closes it and moves it freely", async () => {
    const taskId = await seedWork("unassigned");

    for (const [status, state, audit] of [
      ["done", "completed", AUDIT_ACTION.UPDATE],
      ["cancelled", "cancelled", AUDIT_ACTION.CANCEL],
      ["done", "completed", AUDIT_ACTION.UPDATE],
    ] as const) {
      const { result, workAudits } = await changeTask({
        taskId,
        by: "colleague",
        status,
        governedWorkflow: false,
      });
      expect(Result.isOk(result)).toBe(true);
      const after = await read(taskId);
      expect(after.task?.status).toBe(status);
      expect(after.work?.status).toBe(state);
      expect(workAudits).toEqual([audit]);
    }
    const { events } = await read(taskId);
    expect(events.map(({ type }) => type).toSorted()).toEqual([
      "cancelled",
      "completed",
      "completed",
    ]);
  });
});

describe("changing the due date of a task with a hard deadline", () => {
  for (const governedWorkflow of [true, false]) {
    const rules = governedWorkflow ? "with" : "without";

    test(`${rules} accountable owners, a due date past it is refused and nothing changes`, async () => {
      const taskId = await seedWork("active", {
        type: "task",
        workingTargetDate: "2026-08-10",
        hardDeadlineDate: "2026-08-15",
      });
      const before = await read(taskId);

      const { result, workAudits } = await changeTask({
        taskId,
        by: "owner",
        dueDate: "2026-08-16",
        governedWorkflow,
      });

      if (Result.isOk(result)) {
        panic("The due date was accepted");
      }
      expect(result.error).toMatchObject({
        status: 400,
        message: "Working target cannot be after the hard deadline",
      });
      expect(await read(taskId)).toEqual(before);
      expect(workAudits).toEqual([]);
    });

    test(`${rules} accountable owners, a due date up to it leaves the hard deadline alone`, async () => {
      const taskId = await seedWork("active", {
        type: "task",
        workingTargetDate: "2026-08-10",
        hardDeadlineDate: "2026-08-15",
      });

      const { result } = await changeTask({
        taskId,
        by: "owner",
        dueDate: "2026-08-15",
        governedWorkflow,
      });

      expect(Result.isOk(result)).toBe(true);
      const after = await read(taskId);
      expect(after.task?.dueDate).toBe("2026-08-15");
      expect(after.work).toMatchObject({
        workingTargetDate: "2026-08-15",
        hardDeadlineDate: "2026-08-15",
      });
      expect(after.events.map(({ details }) => details)).toEqual([
        {
          type: "date_changed",
          field: "working_target_date",
          previousDate: "2026-08-10",
          nextDate: "2026-08-15",
        },
      ]);
    });
  }

  test("the date of a deadline moves the hard deadline with it", async () => {
    const dates = {
      type: "deadline",
      workingTargetDate: "2026-08-10",
      hardDeadlineDate: "2026-08-10",
    } as const;
    const taskId = await seedWork("active", dates);
    const neighbourId = await seedWork("active", dates);
    const neighbour = await read(neighbourId);

    const { result } = await changeTask({
      taskId,
      by: "owner",
      dueDate: "2026-08-20",
    });

    expect(Result.isOk(result)).toBe(true);
    const after = await read(taskId);
    expect(after.task?.dueDate).toBe("2026-08-20");
    expect(after.work).toMatchObject({
      status: "active",
      workingTargetDate: "2026-08-20",
      hardDeadlineDate: "2026-08-20",
    });
    const move = {
      type: "date_changed",
      previousDate: "2026-08-10",
      nextDate: "2026-08-20",
    } as const;
    expect(after.events).toHaveLength(2);
    expect(
      Object.fromEntries(
        after.events.map(({ details, type }) => [type, details]),
      ),
    ).toEqual({
      hard_deadline_changed: { ...move, field: "hard_deadline_date" },
      working_target_changed: { ...move, field: "working_target_date" },
    });
    expect(await read(neighbourId)).toEqual(neighbour);
  });
});
