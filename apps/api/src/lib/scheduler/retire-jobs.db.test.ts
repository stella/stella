import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import { schedulerJobs } from "@/api/db/schema";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";

import { ensureOneShotSchedulerJob, retireSchedulerJobs } from "./jobs";
import { RETIRED_SCHEDULER_TASK_NAMES } from "./retired-tasks";
import { BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK } from "./tasks/case-law-redaction-tombstone-backfill";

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

  await retireSchedulerJobs(new Set([removed.task]));

  const rows = await rootDb
    .select({ id: schedulerJobs.id, enabled: schedulerJobs.enabled })
    .from(schedulerJobs)
    .where(inArray(schedulerJobs.id, [removed.id, newer.id]));
  expect(
    Object.fromEntries(rows.map(({ id, enabled }) => [id, enabled])),
  ).toEqual({ [removed.id]: false, [newer.id]: true });
});

test.each([{ enabled: true }, { enabled: false }])(
  "registration moves a one-shot job to the task declared now and keeps the rest, enabled: $enabled",
  async ({ enabled }) => {
    const id = `retire.renamed.${Bun.randomUUIDv7()}`;
    const earlierTask =
      [...RETIRED_SCHEDULER_TASK_NAMES].at(0) ??
      panic("expected a retired task");
    await insertJob(id, earlierTask, {
      enabled,
      payload: { cursor: "stored" },
    });
    const stored = await readJob(id);

    const register = async () => {
      await ensureOneShotSchedulerJob({
        id,
        task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
        description: "Declared description",
        schedule: { type: "interval", everyMs: 120_000 },
      });
      await retireSchedulerJobs(RETIRED_SCHEDULER_TASK_NAMES);
    };

    await register();
    const moved = await readJob(id);
    expect({ ...moved, updatedAt: stored.updatedAt }).toEqual({
      ...stored,
      task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
    });

    await register();
    expect(await readJob(id)).toEqual(moved);
  },
);
