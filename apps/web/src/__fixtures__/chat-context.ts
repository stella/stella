import type { ChatContextEstimate } from "@stll/api-contract/chat-run-target";

export const EMPTY_CHAT_CONTEXT = {
  source: "estimate",
  estimatedTokens: 0,
  triggerTokens: 64_000,
  cacheStableTokens: 0,
  summarizedMessageCount: 0,
  breakdown: {
    promptTokens: 0,
    toolTokens: 0,
    summaryTokens: 0,
    attachmentTokens: 0,
    conversationTokens: 0,
  },
} satisfies ChatContextEstimate;
