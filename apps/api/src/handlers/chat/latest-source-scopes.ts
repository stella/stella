import {
  type ChatSourceScope,
  chatSourceScopeKey,
  parseChatSourceScopeHref,
} from "@stll/api-contract";
import { isChatPastedTextPart } from "@stll/api-contract/chat";

import { isChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import { markdownLinkHrefs } from "@/api/handlers/chat/markdown-link-hrefs";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";

/**
 * The source chips (public corpora, registries, connectors) of the thread's
 * latest user message, read back from the links it was persisted with. A turn that continues after a tool approval
 * carries no new user message, so the scope comes from history rather than
 * from the incoming message, and the whole turn stays scoped. Pasted text is
 * the user's verbatim text, not composer chips, so it is not read.
 */
export const sourceScopesOfLatestUserMessage = (
  messages: readonly Pick<PersistableChatMessage, "parts" | "role">[],
): ChatSourceScope[] => {
  const latest = messages.findLast((message) => message.role === "user");
  if (latest === undefined) {
    return [];
  }
  const scopes = new Map<string, ChatSourceScope>();
  for (const part of latest.parts) {
    if (isChatPastedTextPart(part) || !isChatTextPart(part)) {
      continue;
    }
    for (const href of markdownLinkHrefs(part.content)) {
      const scope = parseChatSourceScopeHref(href);
      if (scope !== null) {
        scopes.set(chatSourceScopeKey(scope), scope);
      }
    }
  }
  return [...scopes.values()];
};
