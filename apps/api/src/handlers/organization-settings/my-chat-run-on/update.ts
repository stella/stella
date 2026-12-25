import { Result } from "better-result";

import { chatLastRunOnUpdateSchema } from "@stll/api-contract/chat-run-target";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { writeChatLastRunOn } from "@/api/lib/chat/last-run-on";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remember where you last chose to run your chats in this organization: " +
    "stella's models, or an agent on your computer. A new chat starts there " +
    "while it can answer.",
  // permissions-exempt: the write reaches nothing but the caller's own
  // preference row (user + organization RLS), so workspace:read is the grant,
  // not a floor under a missing one.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  aggregateMutation: {
    type: "independent",
    reason: "Upserts the caller's one preference row.",
  },
  realtime: noResourceSetUpdates(
    "Only the caller's next new chat reads it, on its own read",
  ),
  access: "write",
  mcp: { type: "internal", reason: "ui_navigation_state" },
  body: chatLastRunOnUpdateSchema,
} satisfies HandlerConfig;

const updateMyChatRunOn = createSafeRootHandler(
  config,
  async function* ({ body, recordAuditEvent, safeDb, session, user }) {
    const lastRunOn = yield* Result.await(
      safeDb(
        async (tx) =>
          await writeChatLastRunOn({
            tx,
            owner: {
              organizationId: session.activeOrganizationId,
              userId: user.id,
            },
            update: body,
            recordAuditEvent,
          }),
      ),
    );
    return Result.ok({ lastRunOn });
  },
);

export default updateMyChatRunOn;
