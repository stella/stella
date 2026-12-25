import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import { organization } from "@/api/db/auth-schema";
import { flowDefinitions, schedulerJobs, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { FlowTrigger } from "@/api/lib/flows/flow-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  FLOW_RUN_TASK,
  flowScheduleJobId,
  RECONCILE_FLOW_SCHEDULES_TASK,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { createReconcileFlowSchedulesTask } from "@/api/lib/scheduler/tasks/flow-schedule-reconcile";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Nothing here calls the sync that a flow's handlers start after their commit:
// every flow is written as a process that ended right there leaves it.

const JOB_ID = "test.reconcileFlowSchedules";
const DUE_AT = new Date("2026-12-24T00:00:00Z");
const NEXT_RUN_AT = new Date("2027-01-01T09:00:00Z");

let testDb: TestDatabase;
const organizationIds = [
  mintAuthProviderId<"organization">(),
  mintAuthProviderId<"organization">(),
] as const;
const [organizationId, otherOrganizationId] = organizationIds;
const workspaceByOrganization = new Map(
  organizationIds.map((id) => [id, createSafeId<"workspace">()]),
);

const dailyAt = (hourUtc: number): FlowTrigger => ({
  type: "schedule",
  workspaceId:
    workspaceByOrganization.get(organizationId) ?? panic("No matter for flows"),
  schedule: { frequency: "daily", hourUtc },
});

const planAt = (hour: number) => ({
  type: "daily" as const,
  hour,
  minute: 0,
  timeZone: "UTC",
});

/** The scheduler rows this file wrote or had written. */
const seededJobIds = new Set<string>([JOB_ID]);

const clear = async () => {
  await testDb
    .delete(flowDefinitions)
    .where(inArray(flowDefinitions.organizationId, [...organizationIds]));
  await testDb
    .delete(schedulerJobs)
    .where(inArray(schedulerJobs.id, [...seededJobIds]));
  seededJobIds.clear();
  seededJobIds.add(JOB_ID);
};

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.insert(organization).values(
    organizationIds.map((id) => ({
      id,
      name: "Flow schedules",
      slug: id,
      createdAt: DUE_AT,
    })),
  );
  await testDb.insert(workspaces).values(
    [...workspaceByOrganization].map(([owner, id]) => ({
      id,
      organizationId: owner,
      name: "Flow schedules",
      reference: "FLOWS",
    })),
  );
});

beforeEach(async () => {
  await clear();
  await testDb.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id: JOB_ID,
      task: RECONCILE_FLOW_SCHEDULES_TASK,
      nextRunAt: DUE_AT,
    }),
  );
});

afterAll(async () => {
  await clear();
  await deleteOrganizationsForTest(testDb, [...organizationIds]);
  await releaseTestDb();
});

type FlowOptions = {
  enabled?: boolean;
  owner?: SafeId<"organization">;
  trigger?: FlowTrigger;
};

const addFlow = async ({
  enabled = true,
  owner = organizationId,
  trigger = dailyAt(12),
}: FlowOptions = {}) => {
  const id = createSafeId<"flowDefinition">();
  seededJobIds.add(flowScheduleJobId(id));
  await testDb.insert(flowDefinitions).values({
    id,
    organizationId: owner,
    name: "Weekly summary",
    steps: [
      {
        kind: "ai",
        name: "Summary",
        prompt: "Summarise the matter.",
        includeDocuments: false,
      },
    ],
    enabled,
    trigger,
  });
  return id;
};

const addScheduleRow = async (
  jobId: string,
  { hour, id }: { hour: number; id: SafeId<"flowDefinition"> },
) => {
  seededJobIds.add(jobId);
  await testDb.insert(schedulerJobs).values({
    id: jobId,
    task: FLOW_RUN_TASK,
    description: `Scheduled flow run for definition ${id}`,
    schedule: planAt(hour),
    payload: { definitionId: id },
    nextRunAt: NEXT_RUN_AT,
  });
};

const addSchedule = async (id: SafeId<"flowDefinition">, hour: number) => {
  await addScheduleRow(flowScheduleJobId(id), { hour, id });
};

const seededRows = async () =>
  await testDb
    .select()
    .from(schedulerJobs)
    .where(inArray(schedulerJobs.id, [...seededJobIds]))
    .orderBy(asc(schedulerJobs.id));

const schedules = async () =>
  (await seededRows()).filter(({ task }) => task === FLOW_RUN_TASK);

const scheduleOf = async (id: SafeId<"flowDefinition">) =>
  (await schedules()).find((row) => row.id === flowScheduleJobId(id));

/** Its next run lies behind the moment the row was written. */
const isStillToCome = (row: Awaited<ReturnType<typeof scheduleOf>>) =>
  row !== undefined && row.nextRunAt > row.updatedAt;

type RunOptions = {
  /** Runs once, after the page was read and before the first repair. */
  beforeRepair?: () => Promise<void>;
  pageSize?: number;
  /** What the run writes to its log. */
  log?: SchedulerTaskContext["logger"];
};

/** One run as the scheduler starts it, from what its job row holds. */
const runOnce = async ({
  beforeRepair,
  log = logger,
  pageSize,
}: RunOptions = {}) => {
  const [job] = await testDb
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, JOB_ID));
  if (!job) {
    return panic("The job row is missing");
  }
  let transactions = 0;
  let continued = false;
  await createReconcileFlowSchedulesTask({ pageSize })(
    asTestRaw<SchedulerTaskContext>({
      db: {
        select: testDb.select.bind(testDb),
        transaction: async (
          ...args: Parameters<TestDatabase["transaction"]>
        ) => {
          transactions += 1;
          if (transactions === 1) {
            await beforeRepair?.();
          }
          return await testDb.transaction(...args);
        },
      },
      dueAt: DueSlot.of(job),
      job,
      logger: log,
      payload: job.payload,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => {
        continued = true;
      },
      signal: new AbortController().signal,
    }),
  );
  return { continued, transactions };
};

test("a flow whose schedule was never written gets it, with a run still to come", async () => {
  const id = await addFlow();

  await runOnce();

  const row = await scheduleOf(id);
  expect(row).toMatchObject({
    enabled: true,
    payload: { definitionId: id },
    schedule: planAt(12),
  });
  expect(isStillToCome(row)).toBe(true);
});

test("a flow whose schedule still has the old hour gets the new one", async () => {
  const id = await addFlow({ trigger: dailyAt(15) });
  await addSchedule(id, 12);

  await runOnce();

  const row = await scheduleOf(id);
  expect(row?.schedule).toEqual(planAt(15));
  expect(row?.nextRunAt.getUTCHours()).toBe(15);
  expect(isStillToCome(row)).toBe(true);
});

test.each<[string, () => Promise<SafeId<"flowDefinition">>]>([
  ["is switched off", async () => await addFlow({ enabled: false })],
  [
    "no longer runs on a schedule",
    async () => await addFlow({ trigger: { type: "manual" } }),
  ],
  [
    "was deleted",
    async () => {
      const id = await addFlow();
      await testDb.delete(flowDefinitions).where(eq(flowDefinitions.id, id));
      return id;
    },
  ],
])("the schedule of a flow that %s is removed", async (_name, add) => {
  const id = await add();
  await addSchedule(id, 12);

  await runOnce();

  expect(await schedules()).toEqual([]);
});

test("a flow changed between the reading and the repair keeps the change", async () => {
  const moved = await addFlow();
  const stopped = await addFlow();

  await runOnce({
    beforeRepair: async () => {
      await testDb
        .update(flowDefinitions)
        .set({ trigger: dailyAt(18) })
        .where(eq(flowDefinitions.id, moved));
      await testDb
        .update(flowDefinitions)
        .set({ enabled: false })
        .where(eq(flowDefinitions.id, stopped));
    },
  });

  expect((await scheduleOf(moved))?.schedule).toEqual(planAt(18));
  expect(await scheduleOf(stopped)).toBeUndefined();
});

test("a schedule that is right stays as it is, also in another organization", async () => {
  const wrong = await addFlow();
  const right = await addFlow({ trigger: dailyAt(9) });
  const foreign = await addFlow({
    owner: otherOrganizationId,
    trigger: dailyAt(9),
  });
  await addSchedule(right, 9);
  await addSchedule(foreign, 9);
  const before = [await scheduleOf(right), await scheduleOf(foreign)];

  await runOnce();

  expect(await scheduleOf(wrong)).toBeDefined();
  expect([await scheduleOf(right), await scheduleOf(foreign)]).toEqual(before);
});

test("a second run over the same flows writes nothing", async () => {
  await addFlow();
  await addFlow({ enabled: false });
  await addSchedule(createSafeId<"flowDefinition">(), 9);
  expect((await runOnce()).transactions).toBeGreaterThan(0);
  const before = await seededRows();

  expect(await runOnce()).toEqual({ continued: false, transactions: 0 });

  expect(await seededRows()).toEqual(before);
});

test("a lap over several pages meets every flow and every schedule", async () => {
  const unscheduled: SafeId<"flowDefinition">[] = [];
  for (let index = 0; index < 5; index += 1) {
    unscheduled.push(await addFlow());
  }
  for (let index = 0; index < 5; index += 1) {
    await addSchedule(createSafeId<"flowDefinition">(), 9);
  }

  let runs = 1;
  while ((await runOnce({ pageSize: 2 })).continued) {
    runs += 1;
    expect(runs).toBeLessThan(20);
  }

  expect(runs).toBeGreaterThan(3);
  expect((await schedules()).map(({ id }) => id)).toEqual(
    unscheduled.map((id) => flowScheduleJobId(id)).toSorted(),
  );
});

test("a run compares one page of flows and schedules together", async () => {
  // Every row needs a repair, so a run's transactions count what it compared.
  for (let index = 0; index < 3; index += 1) {
    await addFlow();
  }
  for (let index = 0; index < 5; index += 1) {
    await addSchedule(createSafeId<"flowDefinition">(), 9);
  }

  const pageSize = 4;
  const runs = [await runOnce({ pageSize })];
  while (runs.at(-1)?.continued) {
    runs.push(await runOnce({ pageSize }));
    expect(runs.length).toBeLessThan(10);
  }

  // Storing the cursor is a transaction of its own.
  const [first, ...later] = runs;
  expect(first).toEqual({ continued: true, transactions: pageSize + 1 });
  for (const { transactions } of later) {
    expect(transactions).toBeLessThanOrEqual(pageSize + 1);
  }
  expect(await schedules()).toHaveLength(3);
});

test("a page that ends with the last flow leaves the schedules to the next run", async () => {
  await addFlow();
  await addFlow();
  await addSchedule(createSafeId<"flowDefinition">(), 9);

  expect(await runOnce({ pageSize: 2 })).toEqual({
    continued: true,
    transactions: 3,
  });
  expect(await schedules()).toHaveLength(3);

  while ((await runOnce({ pageSize: 2 })).continued) {
    expect((await schedules()).length).toBeGreaterThan(1);
  }
  expect(await schedules()).toHaveLength(2);
});

test("a schedule under an id that names no flow is passed over and reported", async () => {
  const gone = createSafeId<"flowDefinition">();
  const spelledOtherwise = await addFlow();
  await addSchedule(spelledOtherwise, 12);
  const foreignIds = [
    `${FLOW_RUN_TASK}.!`,
    `${FLOW_RUN_TASK}.a:b`,
    `${FLOW_RUN_TASK}.${spelledOtherwise.toUpperCase()}`,
    "other",
  ];
  for (const jobId of foreignIds) {
    await addScheduleRow(jobId, { hour: 9, id: gone });
  }
  await addSchedule(gone, 9);
  const reported: unknown[] = [];

  let runs = 1;
  const log = {
    ...logger,
    warn: (event: string, attributes?: Record<string, unknown>) => {
      if (event === "flow.schedule_job_id_unreadable") {
        reported.push(attributes?.["scheduler.job_id"]);
      }
    },
  };
  // One row a page: each of these rows is a cursor once.
  while ((await runOnce({ log, pageSize: 1 })).continued) {
    runs += 1;
    expect(runs).toBeLessThan(20);
  }

  expect(reported).toHaveLength(foreignIds.length);
  expect(new Set(reported)).toEqual(new Set(foreignIds));
  expect((await schedules()).map(({ id }) => id).toSorted()).toEqual(
    [...foreignIds, flowScheduleJobId(spelledOtherwise)].toSorted(),
  );
});

test("a repair that fails leaves the rest of its page repaired and fails the run", async () => {
  const before = await addFlow();
  // No daily plan has this hour, so the scheduler refuses to write it.
  const refused = await addFlow({ trigger: dailyAt(24) });
  const after = await addFlow();
  const failedSteps: unknown[] = [];
  const recordStep = (event: string, attributes?: Record<string, unknown>) => {
    if (event === "scheduler.step_failed") {
      failedSteps.push(attributes?.["scheduler.step"]);
    }
  };

  const failure = await rejectionOf(
    runOnce({ log: { ...logger, error: recordStep, warn: recordStep } }),
  );

  expect(failure).toMatchObject({
    message: "Scheduler daily hour must be between 0 and 23",
  });
  expect(failedSteps).toEqual(["flow"]);
  expect((await scheduleOf(before))?.schedule).toEqual(planAt(12));
  expect(await scheduleOf(refused)).toBeUndefined();
  expect((await scheduleOf(after))?.schedule).toEqual(planAt(12));
});
