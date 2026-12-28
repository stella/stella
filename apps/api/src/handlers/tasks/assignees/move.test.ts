import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  auditLogs,
  entities,
  owedWork,
  taskAssignees,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import moveAssignee from "@/api/handlers/tasks/assignees/move";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { ASSIGNEE_WITHOUT_ACCESS_MESSAGE } from "@/api/lib/tasks/assignment-membership";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const MATTER = ids.wsA1;
const ACTOR = ids.userA1;
const COLLEAGUE = ids.userAdmin;
/** Works in the same organization, but not on this matter. */
const NOT_ON_MATTER = ids.userA2;

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  await database
    .insert(workspaceMembers)
    .values({ workspaceId: MATTER, userId: COLLEAGUE });
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type NewTaskOptions = {
  assignees?: readonly SafeId<"user">[];
  readOnly?: boolean;
  workspaceId?: SafeId<"workspace">;
};

const newTask = async ({
  assignees = [],
  readOnly = false,
  workspaceId = MATTER,
}: NewTaskOptions = {}) => {
  const taskId = createSafeId<"entity">();
  await database.insert(entities).values({
    id: taskId,
    workspaceId,
    kind: "task",
    name: "File the lease",
    status: "open",
    readOnly,
  });
  if (assignees.length > 0) {
    await database.insert(taskAssignees).values(
      assignees.map((userId) => ({
        workspaceId,
        entityId: taskId,
        userId,
        role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
      })),
    );
  }
  return taskId;
};

/** Who has the task, what its history says, and whom news of it is owed to. */
const stateOf = async (taskId: SafeId<"entity">) => {
  const assigned = await database
    .select({ id: taskAssignees.id, userId: taskAssignees.userId })
    .from(taskAssignees)
    .where(eq(taskAssignees.entityId, taskId));
  const history = await database
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, taskId));
  const owed = await database
    .select({ payload: owedWork.payload })
    .from(owedWork)
    .where(
      and(
        eq(owedWork.organizationId, ids.orgA),
        eq(owedWork.kind, "task_assigned"),
      ),
    );
  return {
    assignees: assigned.map(({ userId }) => userId).toSorted(),
    history: history
      .map(
        ({ metadata }) =>
          `${String(metadata?.["change"])} ${String(metadata?.["assigneeUserId"])}`,
      )
      .toSorted(),
    news: owed.flatMap(({ payload: { writeId: _writeId, ...news } }) => {
      const owedIds = [news["assignmentIds"]].flat();
      // An assignment of another task stays in the list under its own id.
      const told = owedIds.map(
        (owedId) => assigned.find(({ id }) => id === owedId)?.userId ?? owedId,
      );
      return assigned.some(({ id }) => owedIds.includes(id))
        ? [{ ...news, assignmentIds: told }]
        : [];
    }),
    newsInAll: owed.length,
  };
};

/** One piece of news, to the colleague alone, about `ACTOR`'s move. */
const NEWS_TO_COLLEAGUE = [
  { actorUserId: ACTOR, workspaceId: MATTER, assignmentIds: [COLLEAGUE] },
];

type Move = {
  taskId: SafeId<"entity">;
  fromUserId: SafeId<"user"> | null;
  toUserId: SafeId<"user"> | null;
};

const move = async (body: Move) =>
  await withLostCommitEffects(
    async () =>
      await moveAssignee.handler(
        createTestHandlerContext<Parameters<typeof moveAssignee.handler>[0]>({
          workspaceId: MATTER,
          scopedDb: NO_DB,
          safeDb: createSafeDb(database, [MATTER], ids.orgA, ACTOR),
          session: { activeOrganizationId: ids.orgA },
          user: { id: ACTOR },
          body,
          audit: createAuditRecorder({
            organizationId: ids.orgA,
            workspaceId: MATTER,
            userId: ACTOR,
            request: new Request("https://example.test/assignees/move"),
            server: null,
          }),
        }),
      ),
  );

/** The move is refused with `expected` and changes nothing. */
const refused = async (body: Move, expected: object) => {
  const before = await stateOf(body.taskId);
  expect(await move(body)).toMatchObject(expected);
  expect(await stateOf(body.taskId)).toEqual(before);
};

describe("moving a task to someone else", () => {
  test("hands it over, records both halves and owes the new assignee the news", async () => {
    const taskId = await newTask({ assignees: [ACTOR] });
    const { newsInAll } = await stateOf(taskId);
    expect(
      await move({ taskId, fromUserId: ACTOR, toUserId: COLLEAGUE }),
    ).toEqual({ success: true });
    expect(await stateOf(taskId)).toEqual({
      assignees: [COLLEAGUE],
      history: [`assignee-added ${COLLEAGUE}`, `assignee-removed ${ACTOR}`],
      news: NEWS_TO_COLLEAGUE,
      newsInAll: newsInAll + 1,
    });
  });

  test("owes no news to the person who takes it themselves, or who already had it", async () => {
    const taken = await newTask({ assignees: [COLLEAGUE] });
    const { newsInAll } = await stateOf(taken);
    await move({ taskId: taken, fromUserId: COLLEAGUE, toUserId: ACTOR });
    expect(await stateOf(taken)).toEqual({
      assignees: [ACTOR],
      history: [`assignee-added ${ACTOR}`, `assignee-removed ${COLLEAGUE}`],
      news: [],
      newsInAll,
    });

    const kept = await newTask({ assignees: [COLLEAGUE] });
    expect(
      await move({ taskId: kept, fromUserId: null, toUserId: COLLEAGUE }),
    ).toEqual({ success: true });
    expect(await stateOf(kept)).toEqual({
      assignees: [COLLEAGUE],
      history: [`assignee-added ${COLLEAGUE}`],
      news: [],
      newsInAll,
    });
  });

  test("may only add or only remove, and records no removal of someone not assigned", async () => {
    const taskId = await newTask({ assignees: [ACTOR] });
    await move({ taskId, fromUserId: null, toUserId: COLLEAGUE });
    expect((await stateOf(taskId)).assignees).toEqual(
      [ACTOR, COLLEAGUE].toSorted(),
    );

    await move({ taskId, fromUserId: ACTOR, toUserId: null });
    const removed = await stateOf(taskId);
    expect(removed).toMatchObject({
      assignees: [COLLEAGUE],
      history: [`assignee-added ${COLLEAGUE}`, `assignee-removed ${ACTOR}`],
      news: NEWS_TO_COLLEAGUE,
    });

    expect(await move({ taskId, fromUserId: ACTOR, toUserId: null })).toEqual({
      success: true,
    });
    expect(await stateOf(taskId)).toEqual(removed);
  });

  test("takes the task from someone who can no longer open the matter", async () => {
    const taskId = await newTask({ assignees: [NOT_ON_MATTER] });
    await move({ taskId, fromUserId: NOT_ON_MATTER, toUserId: null });
    expect(await stateOf(taskId)).toMatchObject({
      assignees: [],
      history: [`assignee-removed ${NOT_ON_MATTER}`],
    });
  });

  test("is refused for someone who cannot open the matter, and keeps the assignee", async () => {
    await refused(
      {
        taskId: await newTask({ assignees: [ACTOR] }),
        fromUserId: ACTOR,
        toUserId: NOT_ON_MATTER,
      },
      { code: 400, response: { message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE } },
    );
  });

  test("is refused for a read-only task, another matter's task, a document and an empty move", async () => {
    const people = { fromUserId: ACTOR, toUserId: COLLEAGUE };
    const locked = await newTask({ assignees: [ACTOR], readOnly: true });
    await refused({ taskId: locked, ...people }, { code: 409 });

    const elsewhere = await newTask({ workspaceId: ids.wsA2 });
    await refused({ taskId: elsewhere, ...people }, { code: 404 });
    await refused({ taskId: ids.entityA1, ...people }, { code: 404 });

    const taskId = await newTask({ assignees: [ACTOR] });
    await refused({ taskId, fromUserId: null, toUserId: null }, { code: 400 });
  });
});
