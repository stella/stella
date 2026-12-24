import { chatBackgroundTasksChangedRealtimeEvent } from "@stll/api-contract";
import { Temporal } from "@stll/time";

import { rootDb } from "@/api/db/root";
import { envBase } from "@/api/env-base";
import type { HttpServer } from "@/api/http/context";
import { detached } from "@/api/lib/analytics/capture";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { desktopKeyLiveness } from "@/api/lib/business-registries/desktop/liveness";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { releaseComputerAwayHoldsOnTx } from "@/api/lib/db/chat-queue-gate";
import {
  createDesktopRunnerControl,
  type DesktopRunnerControl,
} from "@/api/lib/desktop-runner/control";
import {
  createLocalDoorbell,
  createLocalRunBell,
  createRedisDoorbell,
  createRedisRunBell,
  type DesktopRunnerDoorbell,
  type DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import { runnerFeatureAccess } from "@/api/lib/desktop-runner/feature-access";
import {
  authorizeRunnerWith,
  createDesktopRunnerGateway,
  type DesktopRunnerGateway,
  desktopRunnerUnavailable,
} from "@/api/lib/desktop-runner/gateway";
import { endRunsWithoutAccess } from "@/api/lib/desktop-runner/run-access";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { createRedisClient } from "@/api/lib/redis-client";
import { broadcastToUser } from "@/api/lib/sse";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";

/**
 * This process's desktop runner gateway, on the owner connection:
 * sockets outlive the request that opened them and leases are swept across
 * organizations, so no member-scoped connection fits. Every query names the
 * account, organization and device key it acts for.
 */

const INSTANCE_ID = `api:${process.pid}:${Bun.randomUUIDv7()}`;

let doorbell: DesktopRunnerDoorbell | null = null;
// Without Redis the API runs as one task, so rings never leave the process.
const getDoorbell = () =>
  (doorbell ??=
    envBase.REDIS_URL === undefined
      ? createLocalDoorbell()
      : createRedisDoorbell({ createClient: createRedisClient }));

let runBell: DesktopRunnerRunBell | null = null;
// Readers of a run may sit on any task; without Redis there is only this one.
const getRunBell = () =>
  (runBell ??=
    envBase.REDIS_URL === undefined
      ? createLocalRunBell()
      : createRedisRunBell({ createClient: createRedisClient }));

let control: DesktopRunnerControl | null = null;

/**
 * This process's handle on runs it starts on members' computers, with the
 * bell that wakes it when a run's messages arrive. Every call names the
 * member it acts for.
 */
export const getDesktopRunnerControl = (): {
  control: DesktopRunnerControl;
  runBell: DesktopRunnerRunBell;
} => {
  control ??= createDesktopRunnerControl({
    db: rootDb,
    doorbell: getDoorbell(),
    requestFolderDiff: async (sessionId, request) =>
      gateway === null
        ? null
        : await gateway.requestFolderDiff(sessionId, request),
  });
  return { control, runBell: getRunBell() };
};

/** Look again at the member's messages that wait for a computer. */
const releaseComputerAwayHolds = async ({
  organizationId,
  userId,
}: RunOwner) => {
  const released = await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await releaseComputerAwayHoldsOnTx({ organizationId, tx, userId }),
  );
  if (released.length > 0) {
    await announceChatQueueChange({
      organizationId,
      userId,
      // A thread that runs on a computer is shared to view only, and
      // a view reader reads no queue: its owner alone follows it.
      roles: [],
      threadIds: released,
    });
  }
  for (const threadId of released) {
    ringChatQueue(threadId);
  }
};

/**
 * Something that lets the member's agents run just ended: end what may no
 * longer run now rather than at the next sweep, which does it if this fails.
 * Called after the change committed; it returns at once.
 */
export const endRunsWithoutAccessSoon = (owner: RunOwner): void => {
  detached(
    async () =>
      await endRunsWithoutAccess({
        db: rootDb,
        doorbell: getDoorbell(),
        runBell: getRunBell(),
        owner,
        now: new Date(Temporal.Now.instant().epochMilliseconds),
      }),
    "desktop-runner.access-ended",
  );
};

/**
 * The member turned agents on their computers off: their runs end, and a
 * message that waits for a computer is refused rather than sent once agents
 * are on again.
 */
export const localAgentsTurnedOff = (owner: RunOwner): void => {
  endRunsWithoutAccessSoon(owner);
  detached(
    async () => await releaseComputerAwayHolds(owner),
    "chat-queue.agents-turned-off",
  );
};

let gateway: DesktopRunnerGateway | null = null;

/** Start accepting runner sockets in this task; called once by the server boot. */
export const startDesktopRunnerGateway = async () => {
  gateway ??= createDesktopRunnerGateway({
    db: rootDb,
    doorbell: getDoorbell(),
    runBell: getRunBell(),
    announceBackgroundTasks: (owner) => {
      broadcastToUser(
        owner.userId,
        owner.organizationId,
        chatBackgroundTasksChangedRealtimeEvent(),
      );
      // A computer of the member reported: messages queued for it while it
      // was away may go now.
      detached(
        async () => await releaseComputerAwayHolds(owner),
        "chat-queue.computer-reported",
      );
    },
    instanceId: INSTANCE_ID,
    authorize: authorizeRunnerWith(authorizeDesktopAccount),
    mintRunToken: mintAgentRunToken,
    isKeyLive: desktopKeyLiveness(rootDb),
    isRunnerEnabled: runnerFeatureAccess({ db: rootDb }),
  });
  await gateway.start();
};

/** Ask every runner socket of this task to reconnect elsewhere. */
export const drainDesktopRunnerGateway = async () => {
  await gateway?.drain();
};

/** A refusal, or `null` once the socket is open. A task not serving sockets refuses. */
export const upgradeDesktopRunner = async (
  request: Request,
  server: HttpServer,
): Promise<Response | null> =>
  gateway === null
    ? desktopRunnerUnavailable({
        reason: "This task does not serve runner sockets",
        body: "Desktop runners are not served here",
      })
    : await gateway.upgrade(request, server);
