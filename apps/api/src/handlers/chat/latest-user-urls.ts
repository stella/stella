import { isChatPastedTextPart } from "@stll/api-contract/chat";

import { isChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import { markdownLinkHrefs } from "@/api/handlers/chat/markdown-link-hrefs";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "http:"]);

/**
 * The web addresses the user wrote in the thread's latest user message: its
 * links and bare URLs, as the renderer reads them, in order and deduplicated.
 * Read from history, like the message's source scopes, so a turn continuing
 * after an approval keeps them. Pasted text is a document the user shared,
 * not an address they asked for, so its links are not read.
 */
export const urlsOfLatestUserMessage = (
  messages: readonly Pick<PersistableChatMessage, "parts" | "role">[],
): string[] => {
  const latest = messages.findLast((message) => message.role === "user");
  if (latest === undefined) {
    return [];
  }
  const urls = new Set<string>();
  for (const part of latest.parts) {
    if (isChatPastedTextPart(part) || !isChatTextPart(part)) {
      continue;
    }
    for (const href of markdownLinkHrefs(part.content)) {
      const url = URL.parse(href);
      if (url !== null && WEB_PROTOCOLS.has(url.protocol)) {
        urls.add(url.href);
      }
    }
  }
  return [...urls];
};
