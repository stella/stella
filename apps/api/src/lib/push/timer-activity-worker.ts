import { panic, TaggedError } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { TimerActivityTimer } from "@stll/api-contract/timer-activity";
import { Temporal } from "@stll/time";

import { TIME_TIMER_STATES, timeTimers, workspaces } from "@/api/db/schema";
import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import type { BoundedReadResult } from "@/api/lib/db/read-bounded";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  createApnsClient,
  createHttp2ApnsTransport,
  isRetryableOutcome,
} from "@/api/lib/push/apns-client";
import type {
  ApnsActivityPush,
  ApnsOutcome,
  ApnsTransport,
} from "@/api/lib/push/apns-client";
import { readApnsCredentials } from "@/api/lib/push/apns-config";
import { createApnsProviderToken } from "@/api/lib/push/apns-provider-token";
import {
  claimTimerActivityStart,
  forgetTimerActivityToken,
  listTimerActivityDevices,
  releaseTimerActivityStart,
} from "@/api/lib/push/timer-activity-devices";
import type { TimerActivityDevice } from "@/api/lib/push/timer-activity-devices";
import { timerActivityPushFor } from "@/api/lib/push/timer-activity-payload";
import { TIMER_ACTIVITY_QUEUE_NAME } from "@/api/lib/push/timer-activity-queue";
import type {
  TimerActivityJobData,
  TimerOwnerChange,
  TimerWorkspaceChange,
} from "@/api/lib/push/timer-activity-queue";
import { createBullMqConnection } from "@/api/lib/redis-client";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

const WORKER_CONCURRENCY = 10;

/** What the update reads and writes, injected so tests run without a gateway. */
export type TimerActivityDeps = {
  listDevices: (
    owner: TimerOwnerChange,
  ) => Promise<BoundedReadResult<TimerActivityDevice>>;
  /** The person's timers, with the names of the matters they can still reach. */
  readTimers: (owner: TimerOwnerChange) => Promise<{
    timers: TimerActivityTimer[];
    matterNames: ReadonlyMap<string, string>;
  }>;
  /** Distinct owners who hold an active timer on this matter. */
  listWorkspaceTimerOwners: (
    workspace: TimerWorkspaceChange,
  ) => Promise<readonly TimerOwnerChange[]>;
  claimStart: (
    owner: TimerOwnerChange,
    device: TimerActivityDevice,
  ) => Promise<boolean>;
  releaseStart: (
    owner: TimerOwnerChange,
    device: TimerActivityDevice,
  ) => Promise<void>;
  forgetToken: (
    owner: TimerOwnerChange,
    device: TimerActivityDevice,
    token: "start" | "activity",
  ) => Promise<void>;
  send: (push: ApnsActivityPush) => Promise<ApnsOutcome>;
  now: () => number;
};

export type TimerActivityResult =
  | {
      status: "skipped";
      reason: "invalid_job" | "no_devices" | "no_timers" | "too_many_devices";
    }
  | {
      status: "sent";
      sent: number;
      retryable: number;
      rejected: { reason: string; status: number }[];
    };

const nonEmptyId = v.pipe(v.string(), v.minLength(1));

const ownerJobSchema = v.strictObject({
  organizationId: nonEmptyId,
  userId: nonEmptyId,
});

const workspaceJobSchema = v.strictObject({
  organizationId: nonEmptyId,
  workspaceId: nonEmptyId,
});

const parseTimerActivityJob = (data: TimerActivityJobData) => {
  const owner = v.safeParse(ownerJobSchema, data);
  if (owner.success) {
    return {
      type: "owner" as const,
      owner: {
        organizationId: brandPersistedOrganizationId(
          owner.output.organizationId,
        ),
        userId: brandPersistedUserId(owner.output.userId),
      },
    };
  }
  const workspace = v.safeParse(workspaceJobSchema, data);
  if (workspace.success) {
    return {
      type: "workspace" as const,
      workspace: {
        organizationId: brandPersistedOrganizationId(
          workspace.output.organizationId,
        ),
        workspaceId: brandPersistedWorkspaceId(workspace.output.workspaceId),
      },
    };
  }
  return null;
};

/** One phone: send what it needs and keep the row in step with the outcome. */
const updateDevice = async (
  owner: TimerOwnerChange,
  device: TimerActivityDevice,
  state: Awaited<ReturnType<TimerActivityDeps["readTimers"]>>,
  deps: TimerActivityDeps,
): Promise<ApnsOutcome | null> => {
  const push = timerActivityPushFor({
    device,
    matterNames: state.matterNames,
    now: deps.now(),
    timers: state.timers,
  });
  if (push.type === "none") {
    return null;
  }
  if (push.type === "start" && !(await deps.claimStart(owner, device))) {
    return null;
  }
  const outcome = await deps.send({
    environment: device.environment,
    token: push.token,
    bundleId: device.bundleId,
    payload: push.payload,
  });
  const tokenKind = push.type === "start" ? "start" : "activity";
  // A start whose fate is unknown keeps its claim, so a retry cannot start a
  // second activity; the claim lapses on its own if the first never came.
  const refused = outcome.type === "retry" || outcome.type === "rejected";
  if (
    outcome.type === "device_gone" ||
    (push.type === "end" && outcome.type === "delivered")
  ) {
    await deps.forgetToken(owner, device, tokenKind);
  }
  if (push.type === "start" && refused) {
    await deps.releaseStart(owner, device);
  }
  return outcome;
};

const updateOwnerTimerActivities = async (
  owner: TimerOwnerChange,
  deps: TimerActivityDeps,
): Promise<TimerActivityResult> => {
  const listed = await deps.listDevices(owner);
  if (listed.type === "overflow") {
    return { status: "skipped", reason: "too_many_devices" };
  }
  if (listed.rows.length === 0) {
    return { status: "skipped", reason: "no_devices" };
  }
  const state = await deps.readTimers(owner);
  const outcomes = (
    await Promise.all(
      listed.rows.map(
        async (device) => await updateDevice(owner, device, state, deps),
      ),
    )
  ).filter((outcome) => outcome !== null);
  return {
    status: "sent",
    sent: outcomes.filter(({ type }) => type === "delivered").length,
    retryable: outcomes.filter((outcome) => isRetryableOutcome(outcome)).length,
    rejected: outcomes.flatMap((outcome) =>
      outcome.type === "rejected"
        ? [{ reason: outcome.reason, status: outcome.status }]
        : [],
    ),
  };
};

/**
 * Bring each of a person's registered phones in step with their timers, or
 * refresh only the owners holding an active timer on a renamed matter.
 *
 * Replay-safe: every run reads the timers afresh and sends each phone the
 * whole state, a start is claimed before it is sent, and iOS drops an update
 * older than the one it shows.
 */
export const updateTimerActivities = async (
  data: TimerActivityJobData,
  deps: TimerActivityDeps,
): Promise<TimerActivityResult> => {
  const parsed = parseTimerActivityJob(data);
  if (parsed === null) {
    return { status: "skipped", reason: "invalid_job" };
  }
  switch (parsed.type) {
    case "owner":
      return await updateOwnerTimerActivities(parsed.owner, deps);
    case "workspace": {
      const owners = await deps.listWorkspaceTimerOwners(parsed.workspace);
      if (owners.length === 0) {
        return { status: "skipped", reason: "no_timers" };
      }
      const results = await Promise.all(
        owners.map(
          async (owner) => await updateOwnerTimerActivities(owner, deps),
        ),
      );
      const sentResults = results.filter((result) => result.status === "sent");
      if (sentResults.length === 0) {
        const overflow = results.some(
          (result) =>
            result.status === "skipped" && result.reason === "too_many_devices",
        );
        return {
          status: "skipped",
          reason: overflow ? "too_many_devices" : "no_devices",
        };
      }
      return {
        status: "sent",
        sent: sentResults.reduce((total, result) => total + result.sent, 0),
        retryable: sentResults.reduce(
          (total, result) => total + result.retryable,
          0,
        ),
        rejected: sentResults.flatMap((result) => result.rejected),
      };
    }
    default: {
      parsed satisfies never;
      return panic("Unexpected timer activity job");
    }
  }
};

const createDeps = (
  db: BullMqWorkerContext["db"],
  send: TimerActivityDeps["send"],
): TimerActivityDeps => ({
  listDevices: async (owner) => await listTimerActivityDevices(db, owner),
  // The timers are the person's own; the matter names are read under their
  // membership as it stands now, so a matter they lost is not named.
  readTimers: async (owner) => {
    const rows = await db
      .select({
        id: timeTimers.id,
        matterId: timeTimers.workspaceId,
        description: timeTimers.description,
        state: timeTimers.state,
        accumulatedSeconds: timeTimers.accumulatedSeconds,
        lastResumedAt: timeTimers.lastResumedAt,
      })
      .from(timeTimers)
      .where(
        and(
          eq(timeTimers.organizationId, owner.organizationId),
          eq(timeTimers.userId, owner.userId),
        ),
      );
    const matterIds = [
      ...new Set(
        rows.flatMap(({ matterId }) => (matterId === null ? [] : [matterId])),
      ),
    ];
    const matters =
      matterIds.length === 0
        ? []
        : await createRootMembershipScopedDb(owner)(
            async (tx) =>
              await tx
                .select({ id: workspaces.id, name: workspaces.name })
                .from(workspaces)
                .where(inArray(workspaces.id, matterIds)),
          );
    return {
      timers: rows.map((row) => ({
        ...row,
        lastResumedAt: row.lastResumedAt?.toISOString() ?? null,
      })),
      matterNames: new Map(matters.map(({ id, name }) => [id, name])),
    };
  },
  listWorkspaceTimerOwners: async (workspace) => {
    const rows = await db
      .selectDistinct({ userId: timeTimers.userId })
      .from(timeTimers)
      .where(
        and(
          eq(timeTimers.organizationId, workspace.organizationId),
          eq(timeTimers.workspaceId, workspace.workspaceId),
          inArray(timeTimers.state, TIME_TIMER_STATES),
        ),
      );
    return rows.map((row) => ({
      organizationId: workspace.organizationId,
      userId: brandPersistedUserId(row.userId),
    }));
  },
  claimStart: async (owner, device) =>
    await claimTimerActivityStart(db, { userId: owner.userId, device }),
  releaseStart: async (owner, device) => {
    await releaseTimerActivityStart(db, { userId: owner.userId, device });
  },
  forgetToken: async (owner, device, token) => {
    await forgetTimerActivityToken(db, { userId: owner.userId, device, token });
  },
  send,
  now: () => Temporal.Now.instant().epochMilliseconds,
});

/** Some phones are worth another attempt; BullMQ backs off and retries. */
class TimerActivityRetryError extends TaggedError("TimerActivityRetryError")<{
  message: string;
}> {}

/** APNs refused an update in a way a retry would not change. */
class TimerActivityRejectedError extends TaggedError(
  "TimerActivityRejectedError",
)<{ message: string; reason: string; status: number }> {}

const REJECTED_SINK = failureSink({
  event: "timer_activity.rejected",
  expected: [],
});
const FAILED_SINK = failureSink({
  event: "timer_activity.failed",
  expected: [],
});

/**
 * The worker that updates Lock Screens. It starts with every API host so the
 * queue always drains; with APNs unconfigured nothing is enqueued, and a job
 * left over from a configured deploy is dropped rather than sent.
 */
export const initTimerActivityWorker = (
  { db }: BullMqWorkerContext,
  openTransport: () => ApnsTransport = createHttp2ApnsTransport,
) => {
  const credentials = readApnsCredentials();
  const client =
    credentials === null
      ? null
      : createApnsClient({
          transport: openTransport(),
          providerToken: createApnsProviderToken({ credentials }),
        });
  const deps =
    client === null
      ? null
      : createDeps(db, async (push) => await client.sendActivity(push));

  const worker = new BullMqWorker<TimerActivityJobData>(
    TIMER_ACTIVITY_QUEUE_NAME,
    async (job) => {
      if (deps === null) {
        return;
      }
      const result = await updateTimerActivities(job.data, deps);
      if (result.status !== "sent") {
        if (result.reason === "too_many_devices") {
          logger.warn(
            "timer_activity.too_many_devices",
            "userId" in job.data
              ? { userId: job.data.userId }
              : { workspaceId: job.data.workspaceId },
          );
        }
        return;
      }
      const [rejected] = result.rejected;
      if (rejected !== undefined) {
        observeFailure(
          new TimerActivityRejectedError({
            message: "APNs refused a Live Activity update",
            reason: rejected.reason,
            status: rejected.status,
          }),
          { sink: REJECTED_SINK, ctx: { queue: TIMER_ACTIVITY_QUEUE_NAME } },
        );
      }
      if (result.retryable > 0) {
        throw new TimerActivityRetryError({
          message: "Some phones could not be reached yet",
        });
      }
    },
    {
      errorLog: { event: "timer_activity.worker_error" },
      connection: createBullMqConnection({
        storeClass: "durable-coordination",
      }),
      concurrency: WORKER_CONCURRENCY,
    },
  );

  worker.on("failed", (job, error) => {
    const exhausted =
      job === undefined || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!exhausted && error instanceof TimerActivityRetryError) {
      return;
    }
    observeFailure(error, {
      sink: FAILED_SINK,
      ctx: { queue: TIMER_ACTIVITY_QUEUE_NAME },
    });
  });

  logger.info("timer_activity.worker_started", {
    concurrency: String(WORKER_CONCURRENCY),
    configured: String(client !== null),
  });

  return {
    queues: [TIMER_ACTIVITY_QUEUE_NAME] as const,
    close: async () => {
      await worker.close();
      client?.close();
    },
  };
};
