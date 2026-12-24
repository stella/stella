import { eq, sql } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import { flowDefinitions, schedulerJobs } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import {
  FLOW_RUN_TASK,
  flowScheduleJobId,
  RECONCILE_FLOW_SCHEDULES_TASK,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { reconcileFlowSchedules } from "@/api/lib/scheduler/tasks/flow-schedule-reconcile";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const NOW = new Date("2026-12-24T00:00:00Z");
const UNSCHEDULED_FLOWS = 25;
const STEPS = [
  {
    kind: "ai" as const,
    name: "Summary",
    prompt: "Summarise the matter.",
    includeDocuments: false,
  },
];
const TRIGGER = {
  type: "schedule" as const,
  workspaceId: toSafeId<"workspace">("01990000-00f1-7000-8000-000000000001"),
  schedule: { frequency: "daily" as const, hourUtc: 9 },
};

/**
 * The first page of a lap: 25 flows without their schedule, beside 1,000 and
 * 10,000 flows whose schedule is right.
 */
export const measureFlowScheduleReconcileHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const organizationId = mintAuthProviderId<"organization">();
  await db.insert(organization).values({
    createdAt: NOW,
    id: organizationId,
    name: "Flow schedule measurement",
    slug: organizationId,
  });
  const job = createLeasedSchedulerJobFixture({
    id: "measured.reconcileFlowSchedules",
    task: RECONCILE_FLOW_SCHEDULES_TASK,
    nextRunAt: NOW,
  });
  await db.insert(schedulerJobs).values(job);
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await db
      .delete(flowDefinitions)
      .where(eq(flowDefinitions.organizationId, organizationId));
    // db-await-in-loop: the schedules of the flows deleted above.
    await db.delete(schedulerJobs).where(eq(schedulerJobs.task, FLOW_RUN_TASK));
    // db-await-in-loop: flows the first page mostly does not reach.
    await db.execute(sql`INSERT INTO flow_definitions
      (id, organization_id, name, steps, trigger, enabled)
      SELECT gen_random_uuid(), ${organizationId}, 'Measured flow',
        ${JSON.stringify(STEPS)}::text::jsonb, ${JSON.stringify(TRIGGER)}::text::jsonb, true
      FROM generate_series(1, ${history}::integer)`);
    // db-await-in-loop: the schedule each of those flows is to have.
    await db.execute(sql`INSERT INTO scheduler_jobs
      (id, task, schedule, payload, next_run_at)
      SELECT ${flowScheduleJobId("")}::text || id, ${FLOW_RUN_TASK},
        '{"type":"daily","hour":9,"minute":0,"timeZone":"UTC"}'::jsonb,
        jsonb_build_object('definitionId', id), ${NOW.toISOString()}::timestamptz
      FROM flow_definitions WHERE organization_id = ${organizationId}`);
    // db-await-in-loop: the same flows without a schedule open the lap at both sizes.
    await db.insert(flowDefinitions).values(
      Array.from({ length: UNSCHEDULED_FLOWS }, (_unused, index) => ({
        id: toSafeId<"flowDefinition">(
          `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
        ),
        organizationId,
        name: "Measured flow",
        steps: STEPS,
        trigger: TRIGGER,
      })),
    );
    // db-await-in-loop: each scenario gets current statistics before its run.
    await db.execute(sql`ANALYZE flow_definitions, scheduler_jobs`);
    // db-await-in-loop: one measured run per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "flow schedule reconcile",
        task: reconcileFlowSchedules,
        now: NOW,
        job,
      })),
    });
  }
  return measurements;
};
