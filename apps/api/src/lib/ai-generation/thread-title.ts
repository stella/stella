import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";

import { CHAT_TITLE_SOURCE, CHAT_TITLE_SOURCES } from "@/api/db/schema";
import type { ChatTitleSource } from "@/api/db/schema";

/**
 * Whether background AI title generation may replace a thread's current title.
 * Only a still-default placeholder ("default") is replaceable: a user rename
 * ("user"), one that came with a copy ("copied") and a title the generator
 * already wrote ("ai") are left untouched, so a rename that races the
 * fire-and-forget generator always wins.
 */
export const aiTitlingMayReplace = (source: ChatTitleSource): boolean =>
  source === CHAT_TITLE_SOURCE.DEFAULT;

const TYPED_BY_A_PERSON = {
  default: false,
  user: true,
  ai: false,
  copied: true,
} as const satisfies Record<ChatTitleSource, boolean>;

/** The sources of a title a person typed, here or in the chat it was copied
 *  from. */
export const TYPED_TITLE_SOURCES = CHAT_TITLE_SOURCES.filter(
  (source) => TYPED_BY_A_PERSON[source],
);

/** Takes a stored value as a raw query returns it. */
export const titleWasTyped = (source: unknown): boolean =>
  TYPED_TITLE_SOURCES.some((typed) => typed === source);

const isPlaceholderThreadTitle = (title: string) =>
  title === CHAT_THREAD_PLACEHOLDER_TITLE;

type ShouldRefreshEmptyThreadTitleProps = {
  messageCount: number;
  title: string;
};

export const shouldRefreshEmptyThreadTitle = ({
  messageCount,
  title,
}: ShouldRefreshEmptyThreadTitleProps) =>
  messageCount === 0 && isPlaceholderThreadTitle(title);
