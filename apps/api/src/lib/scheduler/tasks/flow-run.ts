import { panic, Result } from "better-result";
import * as v from "valibot";

import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { isScheduledFlowDue } from "@/api/lib/flows/flow-trigger-logic";
import {
  automatedFlowRunDependencies,
  startAutomatedFlowRun,
} from "@/api/lib/flows/start-automated-flow-run";
import type {
  AutomatedFlowRunSkipReason,
  AutomatedFlowRunStart,
} from "@/api/lib/flows/start-automated-flow-run";
import {
  brandPersistedFlowDefinitionId,
  brandPersistedOrganizationId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { scheduledFlowRunId } from "@/api/lib/scheduler/flow-schedule-identity";
import { removeOrphanedFlowSchedule } from "@/api/lib/scheduler/flow-schedule-transaction";
import { SchedulerTaskDeclined } from "@/api/lib/scheduler/types";
import type {
  SchedulerDb,
  SchedulerTask,
  SchedulerTaskDeclineReason,
} from "@/api/lib/scheduler/types";

/**
 * Scheduler task backing a definition's `schedule` trigger. One
 * `scheduler_jobs` row per schedule-triggered definition (see
 * `syncFlowScheduleTrigger`) fires this daily at the trigger's UTC hour; the
 * task gates weekly / monthly frequencies to the day of the slot that was due, revalidates the
 * definition + target workspace, then defers to `startAutomatedFlowRun` (actor
 * guarantee + daily cap + run start).
 */

const flowRunPayloadSchema = v.strictObject({
  definitionId: v.pipe(v.string(), v.uuid()),
});

const DECLINE_MESSAGE = {
  ActorMissing: "The flow's author no longer has an account",
  ActorTwoFactorSetupRequired:
    "The flow's author must set up two-factor authentication",
  ActorUnauthorized: "The flow's author may not run flows in this matter",
  DailyLimitReached: "The flow reached its daily limit of automated runs",
  MatterUnavailable: "The flow's matter is missing or not active",
  StartFailed: "The flow run could not start",
} as const satisfies Record<SchedulerTaskDeclineReason, string>;

const decline = (reason: SchedulerTaskDeclineReason) =>
  Result.err(
    new SchedulerTaskDeclined({ message: DECLINE_MESSAGE[reason], reason }),
  );

/**
 * What a skipped start says about the due tick. Null: the flow was deleted or
 * turned off while the tick ran, so nothing was due any more.
 */
const DECLINE_BY_SKIP = {
  actor_missing: "ActorMissing",
  actor_two_factor_setup_required: "ActorTwoFactorSetupRequired",
  actor_unauthorized: "ActorUnauthorized",
  daily_limit_reached: "DailyLimitReached",
  definition_disabled: null,
  definition_missing: null,
} as const satisfies Record<
  AutomatedFlowRunSkipReason,
  SchedulerTaskDeclineReason | null
>;

type StartScheduledFlowRun = (
  input: Parameters<typeof startAutomatedFlowRun>[0],
  db: SchedulerDb,
) => Promise<AutomatedFlowRunStart>;

const startScheduledFlowRun: StartScheduledFlowRun = async (input, db) =>
  await startAutomatedFlowRun(input, automatedFlowRunDependencies(db));

/**
 * The task with its run starter supplied, so a test can drive the real
 * definition, workspace and due-day checks without starting steps.
 */
export const createScheduledFlowTask =
  (start: StartScheduledFlowRun): SchedulerTask =>
  async ({ db, dueAt, payload, logger }) => {
    const parsed = v.safeParse(flowRunPayloadSchema, payload);
    if (!parsed.success) {
      logger.error("flow.schedule_invalid_payload", {
        issues: parsed.issues.length,
      });
      return Result.ok(undefined);
    }

    const definitionId = brandPersistedFlowDefinitionId(
      parsed.output.definitionId,
    );
    const definition = await db.query.flowDefinitions.findFirst({
      where: { id: { eq: definitionId } },
      columns: {
        id: true,
        organizationId: true,
        trigger: true,
        enabled: true,
        createdByUserId: true,
      },
    });

    if (!definition) {
      // Definition deleted without a sync (e.g. cascade from org deletion): drop
      // the orphaned scheduler row so it stops firing.
      await removeOrphanedFlowSchedule({ database: db, definitionId });
      logger.info("flow.schedule_definition_missing", { definitionId });
      return Result.ok(undefined);
    }

    if (!definition.enabled || definition.trigger.type !== "schedule") {
      // A disabled flow or a trigger changed away from `schedule`; the sync hook
      // owns row removal, so just skip this tick.
      logger.info("flow.schedule_inactive", {
        definitionId,
        enabled: definition.enabled,
        triggerType: definition.trigger.type,
      });
      return Result.ok(undefined);
    }

    const trigger = definition.trigger;
    if (!isScheduledFlowDue(trigger.schedule, dueAt)) {
      logger.debug("flow.schedule_not_due_today", {
        definitionId,
        frequency: trigger.schedule.frequency,
      });
      return Result.ok(undefined);
    }

    const organizationId = brandPersistedOrganizationId(
      definition.organizationId,
    );
    const workspaceId = brandPersistedWorkspaceId(trigger.workspaceId);
    const workspace = await db.query.workspaces.findFirst({
      where: { id: { eq: workspaceId } },
      columns: { organizationId: true, status: true },
    });
    if (
      !workspace ||
      workspace.organizationId !== definition.organizationId ||
      !workspaceAcceptsWrites(workspace.status)
    ) {
      logger.warn("flow.schedule_workspace_unavailable", {
        definitionId,
        workspaceId,
        workspaceStatus: workspace?.status ?? "missing",
      });
      return decline("MatterUnavailable");
    }

    const started = await start(
      {
        definitionId,
        organizationId,
        workspaceId,
        createdByUserId: definition.createdByUserId,
        runId: scheduledFlowRunId(definitionId, dueAt),
        triggerSource: { type: "schedule" },
        inputEntityIds: [],
        logContext: { definitionId, workspaceId, trigger: "schedule" },
      },
      db,
    );
    // A due tick that started nothing is not a success: the job shows why, and
    // the next tick runs as usual.
    switch (started.status) {
      case "started":
        return Result.ok(undefined);
      case "skipped": {
        const reason = DECLINE_BY_SKIP[started.reason];
        return reason === null ? Result.ok(undefined) : decline(reason);
      }
      case "failed":
        return decline("StartFailed");
      default: {
        started satisfies never;
        return panic(`Unhandled start: ${String(started)}`);
      }
    }
  };

export const runScheduledFlow: SchedulerTask = createScheduledFlowTask(
  startScheduledFlowRun,
);
