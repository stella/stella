import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { schedulerJobs } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const JOB_ID = "test.dueRowWalk";
const DUE_AT = new Date("2026-12-18T00:00:00Z");
const PAGE_SIZE = 2;

let testDb: TestDatabase;

const removeJob = async () =>
  await testDb.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));

beforeAll(async () => {
  testDb = await getTestDb();
});

beforeEach(async () => {
  await removeJob();
  await testDb.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id: JOB_ID,
      task: "test.dueRowWalk",
      nextRunAt: DUE_AT,
      payload: { setting: "kept" },
    }),
  );
});

afterAll(async () => {
  await removeJob();
  await releaseTestDb();
});

const storedJob = async () => {
  const [job] = await testDb
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, JOB_ID));
  return job ?? panic("The walk's job row is missing");
};

type WalkOptions = {
  rows: readonly number[];
  /** The lease the run holds; the job row's own when omitted. */
  lockedBy?: string;
  onPage?: (rows: number[]) => Promise<void>;
  signal?: AbortSignal;
};

/** One run over ascending numbers, none of which the work removes. */
const walk = async ({
  rows,
  lockedBy,
  onPage = async () => await Promise.resolve(),
  signal = new AbortController().signal,
}: WalkOptions) => {
  const stored = await storedJob();
  const job = { ...stored, lockedBy: lockedBy ?? stored.lockedBy };
  const seen: number[] = [];
  const continuations: Date[] = [];
  const run = walkDueRows({
    context: asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of(job),
      job,
      logger,
      payload: job.payload,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: (nextRunAt: Date) => {
        continuations.push(nextRunAt);
      },
      signal,
    }),
    decodeCursor: (text) => (/^\d+$/u.test(text) ? Number(text) : null),
    readPage: async (after) => {
      const due = rows.filter((row) => after === null || row > after);
      const items = due.slice(0, PAGE_SIZE);
      return await Promise.resolve({
        items,
        nextCursor: due.length > PAGE_SIZE ? String(items.at(-1)) : null,
      });
    },
    work: async (page) => {
      seen.push(...page);
      await onPage(page);
    },
  });
  return { continuations, run, seen };
};

test("rows that stay due are met once per lap", async () => {
  const rows = [1, 2, 3, 4, 5];

  const first = await walk({ rows });
  expect(await first.run).toBe("continued");
  expect(first.seen).toEqual([1, 2]);
  // Due at once, so the runner takes it in the same sweep.
  expect(first.continuations).toEqual([DUE_AT]);
  expect((await storedJob()).payload).toEqual({
    setting: "kept",
    walkCursor: "2",
  });

  const second = await walk({ rows });
  expect(await second.run).toBe("continued");
  expect(second.seen).toEqual([3, 4]);
  expect(second.continuations).toHaveLength(1);

  const third = await walk({ rows });
  expect(await third.run).toBe("drained");
  expect(third.seen).toEqual([5]);
  expect(third.continuations).toEqual([]);

  const nextLap = await walk({ rows });
  await nextLap.run;
  expect(nextLap.seen).toEqual([1, 2]);
});

test("a page that ends the run is not the first page of the next", async () => {
  const rows = [1, 2, 3];
  const stopped = await walk({
    rows,
    onPage: async () =>
      await Promise.reject(new TypeError("the page never settles")),
  });
  expect(await rejectionOf(stopped.run)).toBeInstanceOf(TypeError);

  const next = await walk({ rows });
  await next.run;
  expect(next.seen).toEqual([3]);
});

test.each(["legacy-cursor", { row: 2 }])(
  "a stored cursor that cannot be read starts a new lap: %p",
  async (walkCursor) => {
    await testDb
      .update(schedulerJobs)
      .set({ payload: { setting: "kept", walkCursor } })
      .where(eq(schedulerJobs.id, JOB_ID));

    const { run, seen } = await walk({ rows: [1, 2, 3] });

    expect(await run).toBe("continued");
    expect(seen).toEqual([1, 2]);
    expect((await storedJob()).payload).toEqual({
      setting: "kept",
      walkCursor: "2",
    });
  },
);

test("a lap of one page stores nothing", async () => {
  const { run } = await walk({ rows: [1, 2] });

  expect(await run).toBe("drained");
  expect((await storedJob()).payload).toEqual({ setting: "kept" });
});

test("a stopped run leaves its page to the next run", async () => {
  const stopped = new AbortController();
  stopped.abort();
  const { continuations, run, seen } = await walk({
    rows: [1, 2, 3],
    signal: stopped.signal,
  });

  await rejectionOf(run);
  expect(seen).toEqual([]);
  expect(continuations).toEqual([]);
  expect((await storedJob()).payload).toEqual({ setting: "kept" });
});

test("a run whose job another runner took over stops before its page", async () => {
  const { continuations, run, seen } = await walk({
    rows: [1, 2, 3],
    lockedBy: "an earlier lease",
  });

  expect(await run).toBe("lease-lost");
  expect(seen).toEqual([]);
  expect(continuations).toEqual([]);
  expect((await storedJob()).payload).toEqual({ setting: "kept" });
});
