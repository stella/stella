import { Result } from "better-result";
import * as v from "valibot";

import { withOrganizationSwitches } from "@/api/handlers/chat/tool-grants/organization-switches";
import {
  readChatToolGrants,
  type StoredChatToolGrant,
} from "@/api/handlers/chat/tools/chat-tool-grants";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  access: "read",
  query: v.object({ threadId: v.optional(resourceIdSchema("chatThread")) }),
} satisfies HandlerConfig;

/**
 * The stored approvals that apply in one conversation: the user's `always`
 * grants plus the grants given in that conversation. Without a conversation,
 * the `always` grants alone, as Settings lists them, each with whether the
 * organization keeps it from having an effect now; a conversation has no use
 * for that, so there it is null and not looked up. Bounded by the per-user
 * grant cap, so the list is one page.
 */
const listChatToolGrants = createSafeRootHandler(
  config,
  async function* ({ query: { threadId }, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const grants = yield* Result.await(
      safeDb(
        async (
          tx,
        ): Promise<
          (StoredChatToolGrant & { offByOrganization: boolean | null })[]
        > => {
          const stored = await readChatToolGrants(tx, {
            chatThreadId: threadId ?? null,
            organizationId,
            userId: user.id,
          });
          return threadId === undefined
            ? await withOrganizationSwitches({
                grants: stored,
                organizationId,
                tx,
              })
            : stored.map((grant) => ({ ...grant, offByOrganization: null }));
        },
      ),
    );
    return Result.ok({ grants });
  },
);

export default listChatToolGrants;
