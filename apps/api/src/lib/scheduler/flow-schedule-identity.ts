import { isUuid } from "@stll/uuid-codec";

import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedFlowDefinitionId } from "@/api/lib/safe-id-boundaries";

export const FLOW_RUN_TASK = "flow.run" as const;

export const RECONCILE_FLOW_SCHEDULES_TASK =
  "flows.reconcileSchedules" as const;

const JOB_ID_PREFIX = `${FLOW_RUN_TASK}.`;

/** Deterministic scheduler-job id so one definition owns at most one row. */
export const flowScheduleJobId = (definitionId: string): string =>
  `${JOB_ID_PREFIX}${definitionId}`;

/**
 * The definition that owns a scheduler row; null when `flowScheduleJobId` did
 * not make the row's id. The id has to come out the same again: one in another
 * spelling names a definition whose own row is a different one.
 */
export const flowDefinitionIdOfJob = (
  jobId: string,
): SafeId<"flowDefinition"> | null => {
  const id = jobId.slice(JOB_ID_PREFIX.length).toLowerCase();
  return isUuid(id) && flowScheduleJobId(id) === jobId
    ? brandPersistedFlowDefinitionId(id)
    : null;
};
