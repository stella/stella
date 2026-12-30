/**
 * The link an answer cites a saved memory by. The model copies the id it was
 * given with the memory; a surface draws a chip only once the viewer's own
 * read of that memory succeeds, so an invented, forgotten or walled memory
 * reads as the plain words it was written with.
 */
import { isUuid } from "@stll/uuid-codec";

import { toSafeId } from "./safe-id";
import type { SafeId } from "./safe-id";

export const CHAT_MEMORY_CITATION_HREF_PREFIX = "#stella-memory=";

export const toChatMemoryCitationHref = (memoryId: string): string =>
  `${CHAT_MEMORY_CITATION_HREF_PREFIX}${memoryId}`;

export const isChatMemoryCitationHref = (href: string): boolean =>
  href.startsWith(CHAT_MEMORY_CITATION_HREF_PREFIX);

/** The memory `href` cites, or null when it names none. */
export const parseChatMemoryCitationHref = (
  href: string,
): SafeId<"aiMemory"> | null => {
  if (!isChatMemoryCitationHref(href)) {
    return null;
  }
  const memoryId = href.slice(CHAT_MEMORY_CITATION_HREF_PREFIX.length);
  return isUuid(memoryId) ? toSafeId<"aiMemory">(memoryId) : null;
};
