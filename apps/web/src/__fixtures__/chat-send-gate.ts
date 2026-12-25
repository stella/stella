import type { ChatSendGate } from "@/components/chat/chat-send-gate";

/** For a composer shown on its own, whose sends never reach the server. */
export const OPEN_CHAT_SEND_GATE = {
  availability: "available",
  blockReason: undefined,
  ensureAvailable: async () => await Promise.resolve(true),
} as const satisfies ChatSendGate;
