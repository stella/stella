import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { entities, searchProjectionRepairQueue } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import {
  updateTaskBodySchema,
  updateTaskHandler,
} from "@/api/lib/tasks/update-task";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const CREATED_AT = new Date("2026-01-01T10:00:00.000Z");

let database: TestDatabase;
let ids: TestIds;
let taskId: SafeId<"entity">;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  taskId = createSafeId<"entity">();
  await database.insert(entities).values({
    createdAt: CREATED_AT,
    createdBy: ids.userA1,
    id: taskId,
    kind: "task",
    listItemType: "task",
    name: "Prepare filing",
    status: "open",
    updatedAt: CREATED_AT,
    workspaceId: ids.wsA1,
  });
});

/** Changes the task where neither accountable owners nor lists are offered. */
const changeTask = async (change: { listItemType?: string; name?: string }) =>
  await withDeferredCommitEffects(
    async () =>
      await Result.gen(() =>
        updateTaskHandler({
          body: v.parse(updateTaskBodySchema, {
            expectedUpdatedAt: CREATED_AT.toISOString(),
            taskId,
            ...change,
          }),
          features: { governedWorkflow: false, legalLists: false },
          recordAuditEvent: createAuditRecorder({
            organizationId: ids.orgA,
            request: new Request("https://example.test/tasks"),
            server: null,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          }),
          safeDb: createSafeDb(
            applicationRoleDatabase(database),
            [ids.wsA1],
            ids.orgA,
            ids.userA1,
          ),
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      ),
    // The search index stays as it is, so the queued title can be read.
    () => false,
  );

const storedTask = async () =>
  await database.query.entities.findFirst({
    columns: { listItemType: true, name: true, updatedAt: true },
    where: { id: { eq: taskId } },
  });

const queuedForSearch = async () =>
  await database
    .select({ kind: searchProjectionRepairQueue.kind })
    .from(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, taskId));

test("a task's name can be cleared, and search learns the new title", async () => {
  (await changeTask({ name: "" })).unwrap();

  expect(await storedTask()).toMatchObject({ name: "" });
  expect(await queuedForSearch()).toEqual([{ kind: "entity" }]);
});

test("a name that stays the same is not sent to search again", async () => {
  (await changeTask({ name: "Prepare filing" })).unwrap();

  expect(await queuedForSearch()).toEqual([]);
});

test("without legal lists a task cannot become another kind of item", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () => await changeTask({ listItemType: "fact" }),
  });

  expect(result).toMatchObject({
    error: { message: "Legal Lists are disabled", status: 404 },
    status: "error",
  });
  expect(changes).toEqual({});
});

test("without legal lists a task can still be saved as a task", async () => {
  (await changeTask({ listItemType: "task" })).unwrap();

  const saved = await storedTask();
  expect(saved).toMatchObject({ listItemType: "task", name: "Prepare filing" });
  expect(saved?.updatedAt).not.toEqual(CREATED_AT);
});
