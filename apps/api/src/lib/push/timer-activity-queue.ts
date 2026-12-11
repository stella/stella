import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
import { isMobilePushConfigured } from "@/api/lib/push/apns-config";
import { withTimeout } from "@/api/lib/with-timeout";

export const TIMER_ACTIVITY_QUEUE_NAME = "timer-activity-updates";
const TIMER_ACTIVITY_JOB_NAME = "update";
const TIMER_ACTIVITY_WORKSPACE_JOB_NAME = "workspace-update";
const QUEUE_OPERATION_TIMEOUT_MS = 2000;

/**
 * Whose timers changed. The job carries no timer: the worker reads them as
 * they stand when it runs, so jobs for quick changes in a row all draw the
 * latest, and the payload's timestamp keeps an older one from winning.
 */
export type TimerActivityOwnerJobData = {
  organizationId: string;
  userId: string;
};

/**
 * A matter whose name changed. The worker finds only the owners who hold an
 * active timer on this matter and refreshes their Lock Screens.
 */
export type TimerActivityWorkspaceJobData = {
  organizationId: string;
  workspaceId: string;
};

export type TimerActivityJobData =
  TimerActivityOwnerJobData | TimerActivityWorkspaceJobData;

const getQueue = createLazyBullMqQueue<TimerActivityJobData>({
  name: TIMER_ACTIVITY_QUEUE_NAME,
  connectionOptions: {
    connectionTimeout: QUEUE_OPERATION_TIMEOUT_MS,
    enableOfflineQueue: false,
  },
  // A Lock Screen a few minutes behind is worth correcting; one an hour
  // behind is corrected by the app when it next opens.
  defaultJobOptions: {
    attempts: 4,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: { age: 60 * 60, count: 1000 },
    removeOnFail: { age: 24 * 60 * 60, count: 1000 },
  },
});

export type TimerOwnerChange = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

export type TimerWorkspaceChange = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Bring the Lock Screens of these people up to date with their timers, once
 * the transaction that changed the timers has committed.
 *
 * Fire and forget: the Lock Screen follows the timer, never the other way
 * round, so a queue outage is captured and the write that changed the timer
 * is not failed or delayed by it. Nothing is queued while push is off.
 */
export const scheduleTimerActivityUpdates = (
  owners: readonly TimerOwnerChange[],
  { configured = isMobilePushConfigured }: { configured?: () => boolean } = {},
): void => {
  if (owners.length === 0 || !configured()) {
    return;
  }
  detached(
    async () =>
      await withTimeout(
        async () =>
          await getQueue().addBulk(
            owners.map((owner) => ({
              name: TIMER_ACTIVITY_JOB_NAME,
              data: {
                organizationId: owner.organizationId,
                userId: owner.userId,
              },
            })),
          ),
        {
          label: "timer-activity.enqueue",
          timeoutMs: QUEUE_OPERATION_TIMEOUT_MS,
        },
      ),
    "timer-activity.enqueue",
  );
};

/**
 * Refresh the Lock Screens of people who hold an active timer on this matter,
 * once the transaction that renamed it has committed.
 *
 * Fire and forget: the worker looks up only owners with an active timer on
 * this matter, so a queue outage is captured without failing or delaying the
 * rename, and nothing is queued while push is off.
 */
export const scheduleWorkspaceTimerActivityUpdates = (
  workspace: TimerWorkspaceChange,
  { configured = isMobilePushConfigured }: { configured?: () => boolean } = {},
): void => {
  if (!configured()) {
    return;
  }
  detached(
    async () =>
      await withTimeout(
        async () =>
          await getQueue().add(TIMER_ACTIVITY_WORKSPACE_JOB_NAME, {
            organizationId: workspace.organizationId,
            workspaceId: workspace.workspaceId,
          }),
        {
          label: "timer-activity.enqueue-workspace",
          timeoutMs: QUEUE_OPERATION_TIMEOUT_MS,
        },
      ),
    "timer-activity.enqueue-workspace",
  );
};
