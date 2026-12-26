import { Result } from "better-result";
import * as v from "valibot";

import type { ChatBackgroundTasks } from "@stll/api-contract/chat-background-tasks";

import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { ownBackgroundThread } from "@/api/handlers/chat/threads/background-tasks";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Stop every task your chat's coding agent left running in the background " +
    "on your computer. Idempotent. Answers what runs now: the count stays " +
    "until the computer says the work ended, `stop` says how the stop goes. " +
    "A chat you cannot see is a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  aggregateMutation: {
    type: "independent",
    reason:
      "Records the stop of the caller's own background work in the desktop runner store, which takes the caller's runner capacity lock inside its own transaction, as the runner's other writes do; no chat aggregate is written.",
  },
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
} satisfies HandlerConfig;

type StopBackgroundTasksDependencies = {
  control: () => Pick<DesktopRunnerControl, "stopBackgroundTasks">;
};

/** End what the chat's agent left running in the background. */
export const createStopBackgroundTasks = (
  dependencies?: StopBackgroundTasksDependencies,
) =>
  createSafeRootHandler(
    config,
    async function* ({ params: { threadId }, safeDb, session, user }) {
      const owner = {
        userId: user.id,
        organizationId: session.activeOrganizationId,
      };
      const thread = yield* Result.await(
        ownBackgroundThread({ safeDb, owner, threadId }),
      );
      const control =
        dependencies?.control() ?? getDesktopRunnerControl().control;
      const body: ChatBackgroundTasks = yield* Result.await(
        control.stopBackgroundTasks(thread),
      );
      return Result.ok(body);
    },
  );

export default createStopBackgroundTasks();
