import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedFlowDefinitionId } from "@/api/lib/safe-id-boundaries";

export const FLOW_RUN_TASK = "flow.run" as const;

export const RECONCILE_FLOW_SCHEDULES_TASK =
  "flows.reconcileSchedules" as const;

const JOB_ID_PREFIX = `${FLOW_RUN_TASK}.`;

/** Deterministic scheduler-job id so one definition owns at most one row. */
export const flowScheduleJobId = (definitionId: string): string =>
  `${JOB_ID_PREFIX}${definitionId}`;

/** The definition that owns a row whose id `flowScheduleJobId` made. */
export const flowDefinitionIdOfJob = (
  jobId: string,
): SafeId<"flowDefinition"> =>
  brandPersistedFlowDefinitionId(jobId.slice(JOB_ID_PREFIX.length));
