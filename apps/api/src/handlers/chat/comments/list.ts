import { Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { comments } from "@/api/db/schema";
import { requireReadableThreadOnTx } from "@/api/handlers/chat/comments/shared";
import { threadParams } from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readCommentPage } from "@/api/lib/entities/comments/read";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
  query: v.strictObject({ cursor: v.optional(resourceIdSchema("comment")) }),
} satisfies HandlerConfig;

/**
 * People's comments in a chat the caller can open, oldest first, each with
 * the message it is on. A read of its own, so no reader of the chat's messages
 * ever carries one.
 */
const listThreadComments = createSafeRootHandler(
  config,
  async function* ({ params: { threadId }, query, safeDb, session, user }) {
    const page = yield* Result.flatten(
      await safeDb(async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, {
          organizationId: session.activeOrganizationId,
          userId: user.id,
        });
        return thread.isErr()
          ? Result.err(thread.error)
          : Result.ok(
              await readCommentPage(tx, {
                of: sql`${comments.threadId} = ${threadId}`,
                cursor: query.cursor,
                viewerId: user.id,
              }),
            );
      }),
    );
    return Result.ok(page);
  },
);

export default listThreadComments;
