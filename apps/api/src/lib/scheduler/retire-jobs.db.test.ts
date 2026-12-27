import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import { schedulerJobs } from "@/api/db/schema";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";

import {
  DECLARED_SCHEDULER_JOBS,
  ensureOneShotSchedulerJob,
  retireSchedulerJobs,
} from "./jobs";
import { REGISTERED_SCHEDULER_TASK_NAMES } from "./registry";
import { RETIRED_SCHEDULER_TASK_NAMES } from "./retired-tasks";
import { REDACTION_TOMBSTONE_BACKFILL_JOB_ID } from "./tasks/case-law-redaction-tombstone-backfill-job";
import {
  BACKFILL_HELD_UPLOADS_TASK,
  HELD_UPLOAD_BACKFILL_DELAY_MS,
} from "./tasks/held-upload-backfill";

beforeAll(async () => {
  await initAgentAuthTestDb();
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

const insertJob = async (
  id: string,
  task: string,
  progress: { enabled?: boolean; payload?: { cursor: string } } = {},
) => {
  await rootDb.insert(schedulerJobs).values({
    id,
    task,
    schedule: { type: "interval", everyMs: 60_000 },
    nextRunAt: new Date("2026-11-25T08:00:00.000Z"),
    ...progress,
  });
};

const readJob = async (id: string) =>
  (
    await rootDb.select().from(schedulerJobs).where(eq(schedulerJobs.id, id))
  ).at(0) ?? panic("expected scheduler job");

test("registration retires only removed tasks and leaves a newer build's task running", async () => {
  const suffix = Bun.randomUUIDv7();
  const removed = { id: `retire.removed.${suffix}`, task: `removed.${suffix}` };
  const newer = { id: `retire.newer.${suffix}`, task: `newer.${suffix}` };
  await insertJob(removed.id, removed.task);
  await insertJob(newer.id, newer.task);

  await retireSchedulerJobs([removed.task]);

  const rows = await rootDb
    .select({ id: schedulerJobs.id, enabled: schedulerJobs.enabled })
    .from(schedulerJobs)
    .where(inArray(schedulerJobs.id, [removed.id, newer.id]));
  expect(
    Object.fromEntries(rows.map(({ id, enabled }) => [id, enabled])),
  ).toEqual({ [removed.id]: false, [newer.id]: true });
});

test("a stored flow schedule is switched off and keeps its row", async () => {
  const ids = [
    "flow.run",
    "flows.reconcileOrphanRuns",
    "flows.reconcileSchedules",
  ].map((task) => ({ id: `retire.${task}.${Bun.randomUUIDv7()}`, task }));
  for (const { id, task } of ids) {
    await insertJob(id, task, { payload: { cursor: "stored" } });
  }

  await retireSchedulerJobs(RETIRED_SCHEDULER_TASK_NAMES);

  for (const { id, task } of ids) {
    expect(await readJob(id)).toMatchObject({
      enabled: false,
      payload: { cursor: "stored" },
      task,
    });
    // A replica of the earlier build may enable the row again. The runner
    // claims only tasks of the registry, so the row still starts nothing.
    expect(REGISTERED_SCHEDULER_TASK_NAMES.has(task)).toBe(false);
  }
});

/** A one-shot job whose task was renamed, as each of two builds registers it. */
const renamedJob = () => {
  const suffix = Bun.randomUUIDv7();
  const id = `retire.renamed.${suffix}`;
  const earlierTask = `earlier.${suffix}`;
  const laterTask = `later.${suffix}`;
  const declared = {
    id,
    description: "Declared description",
    schedule: { type: "interval", everyMs: 120_000 },
  } as const;
  return {
    id,
    earlierTask,
    laterTask,
    registerEarlierBuild: async () =>
      await ensureOneShotSchedulerJob({ ...declared, task: earlierTask }),
    registerLaterBuild: async () => {
      await ensureOneShotSchedulerJob({
        ...declared,
        task: laterTask,
        replaces: [earlierTask],
      });
      await retireSchedulerJobs([earlierTask]);
    },
  };
};

test("registration moves an enabled one-shot job off a task it replaces and keeps its progress", async () => {
  const { id, earlierTask, laterTask, registerLaterBuild } = renamedJob();
  await insertJob(id, earlierTask, { payload: { cursor: "stored" } });
  const stored = await readJob(id);

  await registerLaterBuild();

  expect({
    ...(await readJob(id)),
    updatedAt: stored.updatedAt,
  }).toEqual({ ...stored, task: laterTask });
});

test("registration leaves a one-shot job whose task it does not replace, as a newer build's", async () => {
  const { id, registerLaterBuild } = renamedJob();
  await insertJob(id, "newest.task", { payload: { cursor: "stored" } });
  const stored = await readJob(id);

  await registerLaterBuild();

  expect(await readJob(id)).toEqual(stored);
});

test("registration leaves a finished one-shot job under the task that finished it", async () => {
  const { id, earlierTask, registerLaterBuild } = renamedJob();
  await insertJob(id, earlierTask, {
    enabled: false,
    payload: { cursor: "stored" },
  });
  const stored = await readJob(id);

  await registerLaterBuild();

  expect(await readJob(id)).toEqual(stored);
});

test("two builds registering in turn leave a one-shot job on the later task", async () => {
  const { id, laterTask, registerEarlierBuild, registerLaterBuild } =
    renamedJob();
  await registerEarlierBuild();
  await registerLaterBuild();
  const moved = await readJob(id);
  expect(moved).toMatchObject({ enabled: true, task: laterTask });

  await registerEarlierBuild();
  expect(await readJob(id)).toEqual(moved);
  await registerLaterBuild();
  expect(await readJob(id)).toEqual(moved);
});

test("the redaction tombstone backfill replaces the task that stored a cursor alone", () => {
  expect(
    DECLARED_SCHEDULER_JOBS.find(
      ({ id }) => id === REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
    ),
  ).toMatchObject({ replaces: ["caseLaw.backfillRedactionTombstones"] });
});

test("the held-upload pass first runs two hours after registration, whatever restarts meanwhile", async () => {
  const declared =
    DECLARED_SCHEDULER_JOBS.find(
      ({ task }) => task === BACKFILL_HELD_UPLOADS_TASK,
    ) ?? panic("The held-upload pass is not declared");

  await ensureOneShotSchedulerJob(declared);
  const registered = await readJob(declared.id);
  const wait = registered.nextRunAt.getTime() - registered.createdAt.getTime();
  expect(Math.abs(wait - HELD_UPLOAD_BACKFILL_DELAY_MS)).toBeLessThan(60_000);

  await ensureOneShotSchedulerJob(declared);
  expect(await readJob(declared.id)).toEqual(registered);
});
