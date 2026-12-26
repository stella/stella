import { Result } from "better-result";

import { CHAT_THREAD_ACCESS_TYPE } from "@stll/api-contract/chat-thread-shares";

import { readChatThreadPeople } from "@/api/db/root";
import { requireReadableThreadOnTx } from "@/api/handlers/chat/comments/shared";
import { threadParams } from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { comment: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
} satisfies HandlerConfig;

/**
 * Whom a comment in the chat can name: the people who can open it, and for its
 * owner also those the owner could share it with, told apart by `readsThread`.
 * `viewer` says which of the two lists it is.
 */
const listThreadPeople = createSafeRootHandler(
  config,
  async function* ({ params: { threadId }, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const thread = yield* Result.flatten(
      await safeDb(
        async (tx) =>
          await requireReadableThreadOnTx(tx, threadId, {
            organizationId,
            userId: user.id,
          }),
      ),
    );
    const people = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readChatThreadPeople({
            organizationId,
            threadId,
            viewerId: user.id,
          }),
      ),
    );
    return Result.ok({
      people,
      viewer:
        thread.ownerUserId === user.id
          ? CHAT_THREAD_ACCESS_TYPE.owner
          : CHAT_THREAD_ACCESS_TYPE.participant,
    });
  },
);

export default listThreadPeople;
