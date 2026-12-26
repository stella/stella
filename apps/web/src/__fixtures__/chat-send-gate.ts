import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";

import type { ChatSendGate } from "@/components/chat/chat-send-gate";

/** For a composer shown on its own, whose sends never reach the server. */
export const OPEN_CHAT_SEND_GATE = {
  availability: "available",
  blockReason: undefined,
  ensureAvailable: async () => await Promise.resolve(CHAT_CLOUD_RUN_TARGET),
  awaitPlace: async () =>
    await Promise.resolve({ type: "open", runTarget: CHAT_CLOUD_RUN_TARGET }),
} as const satisfies ChatSendGate;
