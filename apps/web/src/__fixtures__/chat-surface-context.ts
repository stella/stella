import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";

import type { ChatSurfaceContext } from "@/features/chat/chat-query-contract";

/** A surface whose turns run on stella, with nothing else open on it. */
export const CLOUD_CHAT_SURFACE = {
  getRunTarget: () => CHAT_CLOUD_RUN_TARGET,
} as const satisfies ChatSurfaceContext;
