import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { ChatBackgroundTasks } from "@stll/api-contract/chat-background-tasks";

import type { SafeDb } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const params = v.object({ threadId: resourceIdSchema("chatThread") });

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "How many tasks your chat's coding agent left running in the background " +
    "on your computer after its last turn, while the chat waits for its next " +
    "one, and whether they can be stopped. 0 when none, or when that computer " +
    "is not connected. A chat you cannot see is a 404.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params,
} satisfies HandlerConfig;

type BackgroundTasksDependencies = {
  control: () => Pick<DesktopRunnerControl, "readBackgroundTasks">;
};

type OwnThreadOptions = {
  safeDb: SafeDb;
  owner: RunOwner;
  threadId: SafeId<"chatThread">;
};

/**
 * The chat as the member's own scope sees it: chat RLS hides one whose matter
 * the member can no longer open.
 */
export const ownBackgroundThread = async ({
  safeDb,
  owner,
  threadId,
}: OwnThreadOptions) =>
  (
    await safeDb(async (tx) =>
      tx
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(
          and(
            eq(chatThreads.id, threadId),
            eq(chatThreads.organizationId, owner.organizationId),
            eq(chatThreads.userId, owner.userId),
          ),
        )
        .limit(1),
    )
  ).andThen((rows) =>
    rows.length > 0
      ? Result.ok({ owner, threadId })
      : Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Chat thread not found",
          }),
        ),
  );

/** What the chat's agent left running in the background on its computer. */
export const createReadBackgroundTasks = (
  dependencies?: BackgroundTasksDependencies,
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
        control.readBackgroundTasks(thread),
      );
      return Result.ok(body);
    },
  );

export default createReadBackgroundTasks();
