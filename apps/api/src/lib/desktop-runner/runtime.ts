import { Result } from "better-result";

import { chatBackgroundTasksChangedRealtimeEvent } from "@stll/api-contract";

import { readComputerAwayThreadsOfSender, rootDb } from "@/api/db/root";
import type { HttpServer } from "@/api/http/context";
import { wakeWaitingLawDrafts } from "@/api/lib/agent-skills/law-member-computers";
import { detached } from "@/api/lib/analytics/capture";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { desktopKeyLiveness } from "@/api/lib/business-registries/desktop/liveness";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { endRunsWithoutAccessSoon } from "@/api/lib/desktop-runner/access-ended";
import {
  createDesktopRunnerControl,
  type DesktopRunnerControl,
} from "@/api/lib/desktop-runner/control";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import { runnerFeatureAccess } from "@/api/lib/desktop-runner/feature-access";
import {
  authorizeRunnerWith,
  createDesktopRunnerGateway,
  type DesktopRunnerGateway,
  desktopRunnerUnavailable,
} from "@/api/lib/desktop-runner/gateway";
import {
  getRunnerDoorbell,
  getRunnerRunBell,
} from "@/api/lib/desktop-runner/runner-bells";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { broadcastToUser } from "@/api/lib/sse";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";

/**
 * This process's desktop runner gateway, on the owner connection:
 * sockets outlive the request that opened them and leases are swept across
 * organizations, so no member-scoped connection fits. Every query names the
 * account, organization and device key it acts for.
 */

const COMPUTER_READY_RING_SINK = failureSink({
  event: "chat.queue.computer_ready_ring_failed",
  expected: [],
});

const INSTANCE_ID = `api:${process.pid}:${Bun.randomUUIDv7()}`;

/** An open chat of the member reads its background work again. */
const announceBackgroundTasks = ({ userId, organizationId }: RunOwner) => {
  broadcastToUser(
    userId,
    organizationId,
    chatBackgroundTasksChangedRealtimeEvent(),
  );
};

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
    doorbell: getRunnerDoorbell(),
    requestFolderDiff: async (sessionId, request) =>
      gateway === null
        ? null
        : await gateway.requestFolderDiff(sessionId, request),
    announceBackgroundTasks,
  });
  return { control, runBell: getRunnerRunBell() };
};

/**
 * Ring each thread held as `computer-away` whose head belongs to this member
 * so the drain decides whether it can go now. If this read fails, the 60 s
 * sweep tries the same threads.
 */
const ringComputerAwayThreads = async ({
  organizationId,
  userId,
}: RunOwner) => {
  const threads = await Result.tryPromise(
    async () =>
      await readComputerAwayThreadsOfSender({
        organizationId,
        userId,
      }),
  );
  if (Result.isError(threads)) {
    observeFailure(threads.error, {
      sink: COMPUTER_READY_RING_SINK,
      ctx: {
        feature: "chat.queue",
        organizationId,
      },
    });
    return;
  }
  for (const threadId of threads.value) {
    ringChatQueue(threadId);
  }
};

/**
 * The member turned agents on their computers off: their runs end, and a
 * message that waits for a computer is refused rather than sent once agents
 * are on again.
 */
export const localAgentsTurnedOff = (owner: RunOwner): void => {
  endRunsWithoutAccessSoon(owner);
  detached(
    async () => await ringComputerAwayThreads(owner),
    "chat-queue.agents-turned-off",
  );
};

let gateway: DesktopRunnerGateway | null = null;

/** Start accepting runner sockets in this task; called once by the server boot. */
export const startDesktopRunnerGateway = async () => {
  gateway ??= createDesktopRunnerGateway({
    db: rootDb,
    doorbell: getRunnerDoorbell(),
    runBell: getRunnerRunBell(),
    announceBackgroundTasks,
    announceComputerReady: (owner) => {
      // A computer of the member reported about its harnesses: ring each
      // thread held as computer-away whose head belongs to this member so the
      // drain decides whether it can go now. If this read fails, the 60 s
      // sweep tries the same threads.
      detached(
        async () => await ringComputerAwayThreads(owner),
        "chat-queue.computer-ready",
      );
      // Drafts of law suggestions that wait for a computer are due again, if
      // this member agreed to write them. The watch rings them.
      detached(
        async () => await wakeWaitingLawDrafts(rootDb, owner, new Date()),
        "skill-law-suggestions.computer-ready",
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
