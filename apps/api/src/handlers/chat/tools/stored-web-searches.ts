import * as v from "valibot";

import { isServerChatToolCall } from "@stll/api-contract/chat";

import { WEB_SEARCH_TOOL_NAME } from "@/api/handlers/chat/tools/web-search-tools";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { arrayOrEmpty } from "@/api/lib/array";
import { webSearchOutputSchema } from "@/api/lib/web-search/types";
import type { WebSearchOutput } from "@/api/lib/web-search/types";

/** An answer as its thread stores it. */
export type StoredAnswer = Pick<ChatMessage, "metadata" | "parts">;

/**
 * What the searches of a stored answer returned. A call the member's computer
 * reported may carry any name and result, so only a call recorded as the
 * server's own counts.
 *
 * Restoring an anonymized answer writes one spelling for every alias of a
 * name, so an address holding a restored text may not be the one the search
 * returned. Such a result is left out.
 */
export const storedWebSearches = (
  answer: StoredAnswer | undefined,
): WebSearchOutput[] => {
  const restorations = arrayOrEmpty(answer?.metadata?.anonRestorations?.pairs);
  const isAsReturned = ({ url }: WebSearchOutput["results"][number]) =>
    !restorations.some(({ original }) => url.includes(original));
  return arrayOrEmpty(answer?.parts).flatMap((part) => {
    if (
      part.type !== "tool-call" ||
      part.name !== WEB_SEARCH_TOOL_NAME ||
      !isServerChatToolCall(part)
    ) {
      return [];
    }
    const output = v.safeParse(webSearchOutputSchema, part.output);
    return output.success
      ? [
          {
            ...output.output,
            results: output.output.results.filter(isAsReturned),
          },
        ]
      : [];
  });
};
