import { sha256Hex } from "@stll/sha256/bun";
import { isUuid } from "@stll/uuid-codec";

import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedFlowDefinitionId,
  brandPersistedFlowRunId,
} from "@/api/lib/safe-id-boundaries";
import type { DueSlot } from "@/api/lib/scheduler/due-slot";
import { uuidV8FromSha256Hex } from "@/api/lib/uuid-v8";

export const FLOW_RUN_TASK = "flow.run" as const;

export const RECONCILE_FLOW_SCHEDULES_TASK =
  "flows.reconcileSchedules" as const;

const JOB_ID_PREFIX = `${FLOW_RUN_TASK}.`;

/** Deterministic scheduler-job id so one definition owns at most one row. */
export const flowScheduleJobId = (definitionId: string): string =>
  `${JOB_ID_PREFIX}${definitionId}`;

/**
 * The run one slot of a definition's schedule starts. A claim that ends before
 * the runner records it leaves the slot due, so the next claim of the same
 * slot comes out at the same run.
 */
export const scheduledFlowRunId = (
  definitionId: SafeId<"flowDefinition">,
  dueAt: DueSlot,
): SafeId<"flowRun"> =>
  brandPersistedFlowRunId(
    uuidV8FromSha256Hex(
      sha256Hex(
        `${flowScheduleJobId(definitionId)}@${dueAt.toDate().toISOString()}`,
      ),
    ),
  );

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
