import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { ChatTitleRename } from "@/features/chat/components/chat-title-rename";
import { useHeldChatRead } from "@/features/chat/hooks/use-held-chat-read";
import type { ChatRead } from "@/features/chat/lib/held-chat-read.logic";
import { chatThreadTitleOptions } from "@/features/chat/queries";
import type { ChatThreadFetched } from "@/features/chat/queries";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
import { isMissingResourceError } from "@/lib/errors/route-resource";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";

type FileChatTitleSlotProps = {
  activeOrganizationId: string;
  hasSentMessages: boolean;
  /** The server's read of the thread; the title is read once it has a row. */
  persistedThread: ChatThreadFetched;
  threadRef: ChatThreadRef;
  usedAnonymization: boolean;
};

// Title area of the floating thread card: resolves the persisted title with
// the bounded by-id read (file threads are not guaranteed to be in the
// grouped-threads window) and mounts the shared rename affordance on it.
export const FileChatTitleSlot = ({
  activeOrganizationId,
  hasSentMessages,
  persistedThread,
  threadRef,
  usedAnonymization,
}: FileChatTitleSlotProps) => {
  const titleQueryOptions = chatThreadTitleOptions({
    activeOrganizationId,
    key: {
      threadId: threadRef.threadId,
      workspaceId:
        threadRef.scope === "workspace" ? threadRef.workspaceId : undefined,
    },
    persistedThread,
  });
  const titleQuery = useQuery(titleQueryOptions);
  const titleView = queryView(titleQuery);
  // Feedback belongs to a read that ran: a first message still being sent
  // has no row to read yet, and its card shows the placeholder title. Once
  // the title shows, that feedback stands beside it, so an open rename editor
  // stays where it is.
  const titleRead = titleQueryOptions.enabled === true;
  const title = useHeldChatRead(
    threadRef,
    fileChatTitleRead(titleView, titleRead),
  );
  switch (title.type) {
    case "gone":
      return <QueryViewFeedback view={titleView} />;
    case "waiting":
      return <QueryViewFeedback view={title.view} />;
    case "settled":
      return (
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold">
          <ChatTitleRename
            hasSentMessages={hasSentMessages}
            ownsRenameCommand
            threadRef={threadRef}
            title={title.value}
            usedAnonymization={usedAnonymization}
          />
          {titleRead && <QueryViewFeedback layout="compact" view={titleView} />}
        </div>
      );
    default:
      title satisfies never;
      return panic("Unhandled file chat title read");
  }
};

const fileChatTitleRead = (
  view: QueryView<string, Error>,
  titleRead: boolean,
): ChatRead<string, typeof view> => {
  if (titleRead && isMissingResourceError(queryViewError(view))) {
    return { type: "gone" };
  }
  if (view.type === "items") {
    return {
      type: "settled",
      value: isPlaceholderThreadTitle(view.items) ? "" : view.items,
    };
  }
  return titleRead ? { type: "waiting", view } : { type: "settled", value: "" };
};
