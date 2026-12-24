import { panic } from "better-result";
import { and, asc, eq, gt, inArray } from "drizzle-orm";

import { flowDefinitions, schedulerJobs } from "@/api/db/schema";
import type { SchedulerSchedule } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { AggregateIdentities } from "@/api/lib/db/aggregate-lock-entries/identities.gen";
import { createCursorPage } from "@/api/lib/pagination";
import { brandPersistedFlowDefinitionId } from "@/api/lib/safe-id-boundaries";
import { rowIdCursor, walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import {
  FLOW_RUN_TASK,
  flowDefinitionIdOfJob,
  flowScheduleJobId,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { removeOrphanedFlowSchedule } from "@/api/lib/scheduler/flow-schedule-transaction";
import { runIndependentSteps } from "@/api/lib/scheduler/independent-steps";
import { upsertSchedulerJob } from "@/api/lib/scheduler/jobs";
import {
  reconcileFlowSchedule,
  wantedFlowSchedule,
} from "@/api/lib/scheduler/reconcile-flow-schedule";
import { sameSchedule } from "@/api/lib/scheduler/schedule";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";

/** Flows and schedules together that one run compares at most. */
export const FLOW_SCHEDULE_PAGE_SIZE = 100;

/**
 * Where a lap stopped, while going through every flow and then, for schedules
 * whose flow is gone, through every schedule: the flow, or the scheduler row,
 * compared last. A scheduler row is named by its id as stored, whatever it is.
 */
type LapCursor =
  | { side: "flows"; after: SafeId<"flowDefinition"> }
  | { side: "schedules"; after: string };

/** Before every scheduler row: ids sort behind the empty text. */
const FIRST_SCHEDULE = "";

const flowIdCursor = rowIdCursor(brandPersistedFlowDefinitionId);

const encodeCursor = ({ side, after }: LapCursor): string => `${side}:${after}`;

const decodeCursor = (text: string): LapCursor | null => {
  const [side, ...rest] = text.split(":");
  const id = rest.join(":");
  if (side === "schedules") {
    return { side, after: id };
  }
  const after = side === "flows" ? flowIdCursor(id) : null;
  return after === null ? null : { side: "flows", after };
};

/** A flow and its schedule that do not agree. */
type Mismatch =
  | { type: "flow"; identity: AggregateIdentities["definition"] }
  | { type: "missing-flow"; definitionId: SafeId<"flowDefinition"> };

type ReadPageOptions = Pick<SchedulerTaskContext, "db" | "logger"> & {
  pageSize: number;
};

type ReadPageResult = {
  items: Mismatch[];
  nextCursor: string | null;
};

/** A plan that is null is none: no row, or no schedule to keep. */
const isPlannedAsWanted = ({
  stored,
  wanted,
}: {
  stored: SchedulerSchedule | null;
  wanted: SchedulerSchedule | null;
}): boolean =>
  stored === null || wanted === null
    ? stored === wanted
    : sameSchedule(stored, wanted);

const readFlows = async ({
  after,
  db,
  pageSize,
}: Pick<ReadPageOptions, "db" | "pageSize"> & {
  after: SafeId<"flowDefinition"> | null;
}): Promise<ReadPageResult & { compared: number }> => {
  const { items: flows, nextCursor } = createCursorPage({
    rows: await db
      .select({
        id: flowDefinitions.id,
        organizationId: flowDefinitions.organizationId,
        trigger: flowDefinitions.trigger,
        enabled: flowDefinitions.enabled,
      })
      .from(flowDefinitions)
      .where(after === null ? undefined : gt(flowDefinitions.id, after))
      .orderBy(asc(flowDefinitions.id))
      .limit(pageSize + 1),
    limit: pageSize,
    cursorForItem: ({ id }) => encodeCursor({ side: "flows", after: id }),
  });
  const jobs = await db
    .select({ id: schedulerJobs.id, schedule: schedulerJobs.schedule })
    .from(schedulerJobs)
    .where(
      inArray(
        schedulerJobs.id,
        flows.map(({ id }) => flowScheduleJobId(id)),
      ),
    )
    .limit(pageSize);
  const scheduleByJob = new Map(jobs.map(({ id, schedule }) => [id, schedule]));
  return {
    compared: flows.length,
    items: flows
      .filter(
        (flow) =>
          !isPlannedAsWanted({
            stored: scheduleByJob.get(flowScheduleJobId(flow.id)) ?? null,
            wanted: wantedFlowSchedule(flow),
          }),
      )
      .map((flow) => ({
        type: "flow",
        identity: { id: flow.id, organizationId: flow.organizationId },
      })),
    nextCursor,
  };
};

const readSchedules = async ({
  after,
  db,
  logger,
  pageSize,
}: ReadPageOptions & { after: string }): Promise<ReadPageResult> => {
  const { items: jobs, nextCursor } = createCursorPage({
    rows: await db
      .select({ id: schedulerJobs.id })
      .from(schedulerJobs)
      .where(
        and(eq(schedulerJobs.task, FLOW_RUN_TASK), gt(schedulerJobs.id, after)),
      )
      .orderBy(asc(schedulerJobs.id))
      .limit(pageSize + 1),
    limit: pageSize,
    cursorForItem: ({ id }) => encodeCursor({ side: "schedules", after: id }),
  });
  const definitionIds: SafeId<"flowDefinition">[] = [];
  for (const { id } of jobs) {
    const definitionId = flowDefinitionIdOfJob(id);
    if (definitionId === null) {
      // It names no flow to compare it with, so it stays as it is.
      logger.warn("flow.schedule_job_id_unreadable", {
        "scheduler.job_id": id,
      });
    } else {
      definitionIds.push(definitionId);
    }
  }
  const present = await db
    .select({ id: flowDefinitions.id })
    .from(flowDefinitions)
    .where(inArray(flowDefinitions.id, definitionIds))
    .limit(pageSize);
  const presentIds = new Set(present.map(({ id }) => id));
  return {
    items: definitionIds
      .filter((id) => !presentIds.has(id))
      .map((definitionId) => ({ type: "missing-flow", definitionId })),
    nextCursor,
  };
};

/**
 * One page of flows; the page behind the last flow is filled up with
 * schedules, so no run compares more than `pageSize` rows.
 */
const readMismatches = async ({
  cursor,
  ...options
}: ReadPageOptions & {
  cursor: LapCursor | null;
}): Promise<ReadPageResult> => {
  if (cursor?.side === "schedules") {
    return await readSchedules({ ...options, after: cursor.after });
  }
  const { db, pageSize } = options;
  const flows = await readFlows({ db, pageSize, after: cursor?.after ?? null });
  if (flows.nextCursor !== null) {
    return flows;
  }
  const remaining = pageSize - flows.compared;
  if (remaining === 0) {
    return {
      items: flows.items,
      nextCursor: encodeCursor({ side: "schedules", after: FIRST_SCHEDULE }),
    };
  }
  const schedules = await readSchedules({
    ...options,
    after: FIRST_SCHEDULE,
    pageSize: remaining,
  });
  return {
    items: [...flows.items, ...schedules.items],
    nextCursor: schedules.nextCursor,
  };
};

const repairMismatch = async (
  mismatch: Mismatch,
  database: SchedulerDb,
): Promise<void> => {
  switch (mismatch.type) {
    case "flow":
      await reconcileFlowSchedule(mismatch.identity, {
        database,
        upsert: upsertSchedulerJob,
      });
      return;
    case "missing-flow":
      await removeOrphanedFlowSchedule({
        database,
        definitionId: mismatch.definitionId,
      });
      return;
    default:
      mismatch satisfies never;
      panic("Unknown flow schedule mismatch");
  }
};

/**
 * Finds the schedules that the write of a flow left behind when its process
 * ended before `syncFlowScheduleTrigger` ran. What it reads only names the
 * flows to look at: each repair reads the flow again under the scheduler's own
 * locks and writes what is true by then. A schedule that is right keeps its
 * next run, and a repaired one gets the next slot from now on.
 *
 * A repair that fails fails the run once the rest of its page is done; the
 * lap goes on behind that page after one interval.
 */
export const createReconcileFlowSchedulesTask =
  ({ pageSize = FLOW_SCHEDULE_PAGE_SIZE } = {}): SchedulerTask =>
  async (context) => {
    const { db, logger, signal } = context;
    let repaired = 0;
    await walkDueRows({
      context,
      decodeCursor,
      readPage: async (cursor) =>
        await readMismatches({ cursor, db, logger, pageSize }),
      work: async (mismatches) => {
        await runIndependentSteps({
          logger,
          signal,
          steps: mismatches.map((mismatch) => ({
            name: mismatch.type,
            run: async () => {
              await repairMismatch(mismatch, db);
              repaired += 1;
            },
          })),
        });
      },
    });
    if (repaired > 0) {
      logger.info("flow.schedules_reconciled", { repaired });
    }
  };

export const reconcileFlowSchedules = createReconcileFlowSchedulesTask();
