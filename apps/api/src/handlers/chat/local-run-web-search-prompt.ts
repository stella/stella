import type { ChatLocalRunWebSearch } from "@stll/api-contract/chat-run-target";

/**
 * What the agent is told about its own web search, which follows the
 * permission level: it must not claim it cannot search when a search only
 * waits for approval, nor search where it cannot.
 */
export const LOCAL_RUN_WEB_SEARCH = {
  unasked: "You can search and read the web with your own web tools.",
  asks: "You can search and read the web with your own web tools; at the current permission setting each web search waits for the member's approval, which shows them your query.",
  off: "Your own web search is off at the current permission setting, because a search there cannot wait for the member's approval. You can still reach the web, for example by fetching a page you have the address of with a command. When a search would help, say that a higher permission setting turns web search on.",
} as const satisfies Record<ChatLocalRunWebSearch, string>;

/**
 * The instructions with the web search the run really has. A turn's prompt is
 * written before a computer is picked, so it tells what the permission level
 * alone gives; whether the member's standing permission applies is known only
 * once the picked computer says it understands one.
 */
export const instructionsWithWebSearch = ({
  instructions,
  now,
  written,
}: {
  instructions: string;
  now: ChatLocalRunWebSearch;
  written: ChatLocalRunWebSearch;
}): string =>
  now === written
    ? instructions
    : // The rule stands ahead of everything a person wrote, so the first match
      // is the rule itself.
      instructions.replace(
        LOCAL_RUN_WEB_SEARCH[written],
        () => LOCAL_RUN_WEB_SEARCH[now],
      );
