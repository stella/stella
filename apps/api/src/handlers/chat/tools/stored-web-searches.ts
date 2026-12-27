import * as v from "valibot";

import { isServerChatToolCall } from "@stll/api-contract/chat";

import { WEB_SEARCH_TOOL_NAME } from "@/api/handlers/chat/tools/web-search-tools";
import type { ChatPart } from "@/api/handlers/chat/types";
import { webSearchOutputSchema } from "@/api/lib/web-search/types";
import type { WebSearchOutput } from "@/api/lib/web-search/types";

/**
 * What the searches of a stored answer returned. A call the member's computer
 * reported may carry any name and result, so only a call recorded as the
 * server's own counts.
 */
export const storedWebSearches = (
  parts: readonly ChatPart[] = [],
): WebSearchOutput[] =>
  parts.flatMap((part) => {
    if (
      part.type !== "tool-call" ||
      part.name !== WEB_SEARCH_TOOL_NAME ||
      !isServerChatToolCall(part)
    ) {
      return [];
    }
    const output = v.safeParse(webSearchOutputSchema, part.output);
    return output.success ? [output.output] : [];
  });
