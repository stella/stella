import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { readerAccessOf } from "@stll/api-contract/chat-thread-seat";
import { BidiText } from "@stll/ui/bidi-text";
import { BreadcrumbItem, BreadcrumbPage } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  chatCrumbThreadRead,
  chatCrumbTitleRead,
  shouldFetchChatThreadTitle,
} from "@/components/breadcrumbs/chat-breadcrumb.logic";
import type { ChatCrumbThread } from "@/components/breadcrumbs/chat-breadcrumb.logic";
import { ChatSwitcher } from "@/components/breadcrumbs/chat-switcher";
import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { ChatTitleRename } from "@/features/chat/components/chat-title-rename";
import {
  chatThreadOptions,
  chatThreadTitleOptions,
  groupedChatThreadsOptions,
  mergeGroupedChatThreadPages,
} from "@/features/chat/queries";
import { useHeldRead } from "@/hooks/use-held-read";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import { queryView } from "@/lib/query-view.logic";

// Thread-title crumb for chat routes. Reuses the grouped-threads list already
// primed by the sidebar / chat history (a lightweight query that never
// instantiates the chat runtime), narrowed with `select` to this thread's
// title. When the thread is not in the loaded pages (an older thread scrolled
// out of the window), a bounded by-id title read fills the gap instead of
// paging the whole list. Both queries use `useQuery`/`useInfiniteQuery` (not
// Suspense) so a cache miss cannot suspend the header. Falls back to the
// localized "New chat" while the thread is still untitled; the crumb updates
// once the list query invalidates.
//
// The crumb doubles as the chat route's rename affordance. Because this crumb
// IS the current route, clicking it has no navigation meaning, so a click
// activates in-place editing instead. The editing itself (InlineEdit, the
// suggest wand, the rename mutation, the `/rename-chat` subscription) lives
// in the shared `ChatTitleRename`; this file only resolves the title.
export const ChatBreadcrumb = ({
  threadId,
  workspaceId,
}: {
  threadId: string;
  workspaceId?: string | undefined;
}) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const groupedQuery = useInfiniteQuery({
    ...groupedChatThreadsOptions({ activeOrganizationId, userId }),
    select: (data) => selectThreadTitleSummary(data.pages, threadId),
  });
  const groupedView = queryView(groupedQuery);
  const groupedThread =
    groupedView.type === "items" ? groupedView.items : undefined;

  // The route loader already primes this allow-missing query. Use its
  // activity timestamp as the existence signal for the title fallback: a
  // newly generated route id has no row yet, so issuing GET /title for it
  // would produce an expected but noisy 404. Once the first message exists,
  // the by-id title read is safe. Keep the query disabled when the grouped
  // list already supplied the title, preserving the no-extra-request path.
  const threadRef = workspaceId
    ? {
        scope: "workspace" as const,
        threadId: toChatThreadId(threadId),
        workspaceId,
      }
    : { scope: "global" as const, threadId: toChatThreadId(threadId) };
  const threadOptions = chatThreadOptions({
    activeOrganizationId,
    context: { allowMissingThread: true },
    key: threadRef,
  });
  const threadQuery = useQuery({
    ...threadOptions,
    enabled: groupedThread === null,
  });
  const threadView = queryView(threadQuery);
  const threadData = threadView.type === "items" ? threadView.items : undefined;

  // The grouped list only holds its first loaded pages, so an older thread that
  // has scrolled out of that window is absent (`groupedThread === null`). Fall
  // back to a bounded by-id title read, enabled only on that miss so a thread
  // already in the list never triggers a redundant fetch.
  const titleEnabled = shouldFetchChatThreadTitle({
    groupedTitle: groupedThread?.title ?? null,
    threadExists: threadData?.threadExists,
  });
  const titleOptions = chatThreadTitleOptions({
    activeOrganizationId,
    key: { threadId, workspaceId },
    needed: titleEnabled,
    persistedThread: threadData,
  });
  const titleQuery = useQuery(titleOptions);
  const titleView = queryView(titleQuery);
  // Once this thread has its crumb, a read that waits or fails later shows
  // beside it: the title keeps its place, and with it an open rename editor.
  const threadKey = getChatThreadKey(threadRef);
  const reads = { grouped: groupedView, thread: threadView, title: titleView };
  const thread = useHeldRead(threadKey, chatCrumbThreadRead(reads));
  const title = useHeldRead(threadKey, chatCrumbTitleRead(reads));

  if (thread.type === "waiting") {
    return <BreadcrumbQueryContent view={thread.view} />;
  }
  if (title.type === "waiting") {
    return <BreadcrumbQueryContent view={title.view} />;
  }

  // Threads are created on first send, so a title from the server means
  // messages too, even where the thread read is from before that send.
  const hasMessages = thread.value.threadExists || titleView.type === "items";

  return (
    <>
      <BreadcrumbQueryContent view={groupedView} />
      {groupedThread === null && <BreadcrumbQueryContent view={threadView} />}
      {titleEnabled && <BreadcrumbQueryContent view={titleView} />}
      {/* The rename button's hover chrome reaches past its text; the end
          margin keeps it inside the trail, which clips its overflow. The
          title is the current page, which the trail's `BreadcrumbPage` marks
          and colours as every other page's last crumb; the caret beside it
          switches to another chat, as the matter crumb's does. */}
      <BreadcrumbItem className="me-1 min-w-0 flex-1">
        <BreadcrumbPage className="flex min-w-0 items-center">
          <ChatBreadcrumbTitle
            access={thread.value.access}
            hasMessages={hasMessages}
            threadRef={threadRef}
            title={title.value}
            usedAnonymization={thread.value.usedAnonymization}
          />
          <ChatSwitcher threadId={threadId} />
        </BreadcrumbPage>
      </BreadcrumbItem>
    </>
  );
};

type ChatBreadcrumbTitleProps = Pick<
  Parameters<typeof ChatTitleRename>[0],
  "hasMessages" | "threadRef" | "title" | "usedAnonymization"
> &
  Pick<ChatCrumbThread, "access">;

/**
 * The chat's title in the trail: the owner's rename affordance, or for a
 * reader of a shared chat its plain title, since only the owner renames it.
 * Until a read says otherwise the chat is the reader's own: a draft has no
 * row yet, and the lists hold every chat shared with the reader.
 */
const ChatBreadcrumbTitle = ({
  access,
  hasMessages,
  threadRef,
  title,
  usedAnonymization,
}: ChatBreadcrumbTitleProps) => {
  const t = useTranslations();
  if (access === undefined || readerAccessOf(access) === null) {
    return (
      <ChatTitleRename
        hasMessages={hasMessages}
        editClassName="w-full"
        ownsRenameCommand
        threadRef={threadRef}
        title={title}
        usedAnonymization={usedAnonymization}
      />
    );
  }
  return (
    <TruncatedText
      className="text-sm font-medium"
      render={<BidiText as="span" />}
    >
      {title === "" ? t("chat.newChat") : title}
    </TruncatedText>
  );
};

type GroupedThreadsPages = Parameters<typeof mergeGroupedChatThreadPages>[0];
type ThreadTitleSummary = Pick<
  ReturnType<typeof mergeGroupedChatThreadPages>["global"][number],
  "access" | "title" | "usedAnonymization"
> & {
  /** The list holds saved threads only. */
  threadExists: true;
};

const selectThreadTitleSummary = (
  pages: GroupedThreadsPages,
  threadId: string,
): ThreadTitleSummary | null => {
  const { global, workspaces } = mergeGroupedChatThreadPages(pages);
  const globalMatch = global.find((thread) => thread.id === threadId);
  if (globalMatch) {
    return {
      access: globalMatch.access,
      threadExists: true,
      title: globalMatch.title,
      usedAnonymization: globalMatch.usedAnonymization,
    };
  }
  for (const workspace of workspaces) {
    const match = workspace.threads.find((thread) => thread.id === threadId);
    if (match) {
      return {
        access: match.access,
        threadExists: true,
        title: match.title,
        usedAnonymization: match.usedAnonymization,
      };
    }
  }
  return null;
};
