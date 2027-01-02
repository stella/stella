import { panic, Result } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  isClosedTaskStatus,
  LIST_ITEM_TYPES,
} from "@stll/api-contract/entity-options";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import {
  entities,
  owedWork,
  taskAssignees,
  workObligations,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { ENTITY_PRIORITIES, TASK_STATUSES } from "@/api/lib/entity-constants";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import type { CreateTaskEntityHandlerProps } from "@/api/lib/tasks/create-task-entity";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { organizationFeatureGrants } from "@/api/tests/helpers/feature-grants";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createTaskForFeatures } from "./create";

const testState = createTestState({ file: import.meta.path, config: env });

const ENABLED = { governedWorkflow: true, legalLists: true } as const;
const DISABLED = { governedWorkflow: false, legalLists: false } as const;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  // Organizations and people of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  testState.setConfig("FEATURE_LEGAL_LISTS", true);
  testState.setConfig(
    "API_FEATURE_ACCESS_GRANTS",
    organizationFeatureGrants(ids.orgA, [LEGAL_LISTS_FEATURE_ID]),
  );
});

afterAll(releaseTestDb);

type CreateOptions = Pick<
  CreateTaskEntityHandlerProps,
  "features" | "workObligationSource"
> & {
  workspaceId?: SafeId<"workspace">;
  userId?: SafeId<"user">;
};

type TaskInput = v.InferInput<
  ReturnType<typeof createTaskForFeatures>["config"]["body"]
>;

/** Creates a task as member A1 on A1's first matter, as the endpoint does. */
const create = async (
  input: TaskInput,
  {
    features = ENABLED,
    userId = ids.userA1,
    workspaceId = ids.wsA1,
    ...options
  }: CreateOptions = {},
) =>
  // The news and the search index are other work, started after the commit.
  await withLostCommitEffects(
    async () =>
      await Result.gen(() =>
        createTaskEntityHandler({
          ...options,
          features,
          userId,
          workspaceId,
          safeDb: createSafeDb(
            applicationRoleDatabase(database),
            [workspaceId],
            ids.orgA,
            userId,
          ),
          recordAuditEvent: createAuditRecorder({
            organizationId: ids.orgA,
            workspaceId,
            userId,
            request: new Request("https://example.test/v1/tasks"),
            server: null,
          }),
          body: v.parse(createTaskForFeatures(features).config.body, input),
        }),
      ),
  );

/** The created task with its people, its governed work and the news it owes. */
const created = async (result: Awaited<ReturnType<typeof create>>) => {
  const { entityId } = result.unwrap();
  const [task] = await database
    .select({
      listItemType: entities.listItemType,
      name: entities.name,
      status: entities.status,
      priority: entities.priority,
    })
    .from(entities)
    .where(eq(entities.id, entityId));
  return {
    task: task ?? panic("The task is stored"),
    assignees: await database
      .select({
        id: taskAssignees.id,
        role: taskAssignees.role,
        userId: taskAssignees.userId,
      })
      .from(taskAssignees)
      .where(eq(taskAssignees.entityId, entityId)),
    obligations: await database
      .select({
        ownerUserId: workObligations.ownerUserId,
        sourceDescription: workObligations.sourceDescription,
        sourceEntityId: workObligations.sourceEntityId,
        sourceType: workObligations.sourceType,
        status: workObligations.status,
      })
      .from(workObligations)
      .where(eq(workObligations.entityId, entityId)),
    news: await database
      .select({ kind: owedWork.kind, payload: owedWork.payload })
      .from(owedWork)
      .where(eq(owedWork.organizationId, ids.orgA)),
  };
};

test.each([
  {
    asked: "an unknown status",
    input: { status: "bogus" },
    refusal: { status: 400, message: "Invalid task status" },
  },
  {
    asked: "an unknown priority",
    input: { priority: "critical" },
    refusal: { status: 400, message: "Invalid task priority" },
  },
  {
    asked: "an unknown list item type",
    input: { listItemType: "unknown" },
    refusal: { status: 400, message: "Invalid list item type" },
  },
  {
    asked: "a working target after the hard deadline",
    input: { workingTargetDate: "2026-09-11", hardDeadlineDate: "2026-09-10" },
    refusal: {
      status: 400,
      message: "Working target cannot be after the hard deadline",
    },
  },
  {
    asked: "a fact with a deadline of its own",
    input: { listItemType: "fact", hardDeadlineDate: "2026-09-10" },
    refusal: {
      status: 400,
      message: "A fact row cannot carry governed work",
    },
  },
  {
    asked: "governed work where the deployment has none",
    input: { hardDeadlineDate: "2026-09-10" },
    features: DISABLED,
    refusal: { status: 404, message: "Governed Workflow is disabled" },
  },
  {
    asked: "a fact where the deployment has no Lists",
    input: { listItemType: "fact" },
    features: DISABLED,
    refusal: { status: 404, message: "Legal Lists are disabled" },
  },
])(
  "$asked is refused and stores nothing",
  async ({ features = ENABLED, input, refusal }) => {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await create({ name: "File the response", ...input }, { features }),
    });

    expect(result).toMatchObject({ status: "error", error: refusal });
    expect(changes).toEqual({});
  },
);

test("a parent has to be a task of the same matter", async () => {
  const parent = (await create({ name: "Prepare the hearing" })).unwrap();

  for (const { parentId, workspaceId, message } of [
    {
      parentId: ids.entityA1,
      workspaceId: ids.wsA1,
      message: "Subtasks must belong to a task, not a document",
    },
    {
      parentId: parent.entityId,
      workspaceId: ids.wsA2,
      message: "Parent entity not found in this workspace",
    },
  ]) {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await create({ name: "Book the room", parentId }, { workspaceId }),
    });
    expect(result).toMatchObject({
      status: "error",
      error: { status: 400, message },
    });
    expect(changes).toEqual({});
  }
});

test("a subtask takes its parent's status, or open under a closed parent, unless one is asked for", async () => {
  for (const status of TASK_STATUSES) {
    const parent = (await create({ name: "Parent", status })).unwrap();
    const { task } = await created(
      await create({ name: "Subtask", parentId: parent.entityId }),
    );
    expect(task.status).toBe(isClosedTaskStatus(status) ? "open" : status);

    const asked = status === "in_review" ? "done" : "in_review";
    const { task: chosen } = await created(
      await create({
        name: "Subtask",
        parentId: parent.entityId,
        status: asked,
      }),
    );
    expect(chosen.status).toBe(asked);
  }
});

test("every status and priority on offer is stored as asked", async () => {
  for (const status of TASK_STATUSES) {
    const { task } = await created(await create({ name: "Task", status }));
    expect(task.status).toBe(status);
  }
  for (const priority of ENTITY_PRIORITIES) {
    const { task } = await created(await create({ name: "Task", priority }));
    expect(task.priority).toBe(priority);
  }
});

test("a task without a name is open, has no priority and goes to its creator, which is no news", async () => {
  const { assignees, news, obligations, task } = await created(
    await create({ name: "" }, { features: DISABLED }),
  );

  expect(task).toEqual({
    listItemType: "task",
    name: "",
    status: "open",
    priority: "none",
  });
  expect(assignees).toMatchObject([{ role: "assignee", userId: ids.userA1 }]);
  expect(news).toEqual([]);
  expect(obligations).toEqual([]);
});

test("a colleague assigned at creation is owed the news, and the creator is not", async () => {
  const { assignees, news } = await created(
    await create(
      { name: "Draft the reply", assigneeIds: [ids.userA2, ids.userA1] },
      { features: DISABLED, workspaceId: ids.wsA2 },
    ),
  );

  expect(assignees.map(({ userId }) => userId).toSorted()).toEqual(
    [ids.userA1, ids.userA2].toSorted(),
  );
  const colleague = assignees.find(({ userId }) => userId === ids.userA2);
  expect(colleague?.role).toBe("assignee");
  expect(news).toMatchObject([
    {
      kind: "task_assigned",
      payload: {
        actorUserId: ids.userA1,
        assignmentIds: [colleague?.id],
        workspaceId: ids.wsA2,
      },
    },
  ]);
});

test("governed work goes to its creator, or to nobody when the creator cannot open the matter", async () => {
  const own = await created(await create({ name: "Check the filing" }));
  expect(own.obligations).toMatchObject([
    { ownerUserId: ids.userA1, sourceType: "manual", status: "active" },
  ]);

  // A2 is not on A1's first matter; the request was let in before that.
  const unowned = await created(
    await create(
      { name: "Filing deadline" },
      {
        userId: ids.userA2,
        workObligationSource: {
          type: "document",
          entityId: ids.entityA1,
          description: "Inbox signal: filing deadline",
        },
      },
    ),
  );
  expect(unowned.obligations).toEqual([
    {
      ownerUserId: null,
      sourceDescription: "Inbox signal: filing deadline",
      sourceEntityId: ids.entityA1,
      sourceType: "document",
      status: "unassigned",
    },
  ]);
});

test("every list item type needs Lists for the organization, and only a task carries governed work", async () => {
  await database
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  const items = LIST_ITEM_TYPES.map((listItemType) => ({
    name: "The goods arrived late",
    listItemType,
  }));
  for (const item of items) {
    const { obligations, task } = await created(await create(item));
    expect(task.listItemType).toBe(item.listItemType);
    expect(obligations).toHaveLength(item.listItemType === "task" ? 1 : 0);
  }

  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {});
  for (const item of items.filter(
    ({ listItemType }) => listItemType !== "task",
  )) {
    const { changes, result } = await changedRows(database, {
      act: async () => await create(item),
    });
    expect(result).toMatchObject({ status: "error", error: { status: 404 } });
    expect(changes).toEqual({});
  }
});
