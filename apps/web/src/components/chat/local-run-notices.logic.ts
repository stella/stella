import {
  CHAT_LOCAL_RUN_SILENCE_METADATA_KEY,
  type ChatLocalRunNotice,
  chatLocalRunNoticesOf,
  endedChatLocalRunNotices,
  isChatLocalRunNoticeShown,
  isChatLocalRunSilent,
} from "@stll/api-contract/chat-local-run-notice";

import type { ChatMessageMetadata } from "@/components/chat/chat-ui-tools-types";

/**
 * The notices an answer shows: a retry that ended with its turn says
 * nothing, and once the turn no longer runs, one still under way (a stop cut
 * its stream off) has ended too. Whether an answer draws anything goes by
 * the same list.
 */
export const shownLocalRunNotices = (
  metadata: ChatMessageMetadata | undefined,
  isTurnActive: boolean,
): readonly ChatLocalRunNotice[] => {
  const reported = chatLocalRunNoticesOf(metadata);
  const settled = isTurnActive
    ? reported
    : (endedChatLocalRunNotices(reported) ?? reported);
  return settled.filter(isChatLocalRunNoticeShown);
};

/**
 * `messages` with the latest answer's agent no longer read as silent: while
 * the page has lost the stream, or a Stop is on its way, what it last heard
 * of the run no longer holds, and the word that it is over may never come.
 */
export const withoutLocalRunSilence = <
  T extends { metadata?: ChatMessageMetadata | undefined },
>(
  messages: T[],
): T[] => {
  const latest = messages.at(-1);
  return latest === undefined || !isChatLocalRunSilent(latest.metadata)
    ? messages
    : [
        ...messages.slice(0, -1),
        {
          ...latest,
          metadata: {
            ...latest.metadata,
            [CHAT_LOCAL_RUN_SILENCE_METADATA_KEY]: null,
          },
        },
      ];
};
