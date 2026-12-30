import { Result } from "better-result";
import * as v from "valibot";

import { findChatAnonPlaceholders } from "@stll/anonymize-chat";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";

import { toolCallIdParam } from "@/api/handlers/chat/tool-call-id-param";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readWaitingCallInput } from "@/api/lib/chat/waiting-call-inputs";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "What a call to a connected service will send once you allow it. " +
    "`kept` holds the arguments exactly as they go out; `none` means the " +
    "call does not wait for your answer in a thread of yours, or goes out as " +
    "the conversation shows it.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    toolCallId: toolCallIdParam,
  }),
} satisfies HandlerConfig;

/** The arguments of a waiting call, for the owner of its thread alone. */
const getWaitingCallInput = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId, toolCallId },
    safeDb,
    session,
    user,
  }) {
    const waiting = yield* Result.await(
      readWaitingCallInput(safeDb, {
        organizationId: session.activeOrganizationId,
        threadId,
        toolCallId,
        userId: user.id,
      }),
    );
    return Result.ok<ChatWaitingCallInput>(
      waiting === null
        ? { type: "none" }
        : {
            type: "kept",
            input: waiting.input,
            placeholders:
              findChatAnonPlaceholders(JSON.stringify(waiting.input)).length > 0
                ? "some"
                : "none",
          },
    );
  },
);

export default getWaitingCallInput;
