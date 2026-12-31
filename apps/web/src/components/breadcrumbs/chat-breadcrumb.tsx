import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { readerAccessOf } from "@stll/api-contract/chat-thread-seat";
import { BidiText } from "@stll/ui/bidi-text";
import { BreadcrumbItem, BreadcrumbPage } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  chatCrumbFeedbackView,
  chatCrumbThreadRead,
  chatCrumbTitleRead,
  shouldFetchChatThreadTitle,
} from "@/components/breadcrumbs/chat-breadcrumb.logic";
import type { ChatCrumbThread } from "@/components/breadcrumbs/chat-breadcrumb.logic";
import { ChatSwitcher } from "@/components/breadcrumbs/chat-switcher";
import { NameWithSwitcher } from "@/components/breadcrumbs/name-with-switcher";
import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { ChatTitleRename } from "@/features/chat/components/chat-title-rename";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { useHeldChatRead } from "@/features/chat/hooks/use-held-chat-read";
import {
  chatThreadOptions,
  chatThreadTitleOptions,
  mergeGroupedChatThreadPages,
} from "@/features/chat/queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { toChatThreadId } from "@/lib/chat-thread-ref";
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
    groupedTitle: groupedThread === null ? null : groupedThread?.title,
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
  // Once this chat has its crumb, a read that waits or fails later shows
  // beside the title, which keeps its place and with it an open rename editor.
  const reads = { grouped: groupedView, thread: threadView, title: titleView };
  const thread = useHeldChatRead(threadRef, chatCrumbThreadRead(reads));
  const title = useHeldChatRead(threadRef, chatCrumbTitleRead(reads));

  // The page body explains a missing chat; the trail adds nothing.
  if (thread.type === "gone" || title.type === "gone") {
    return null;
  }
  if (thread.type === "waiting") {
    return <BreadcrumbQueryContent view={thread.view} />;
  }
  if (title.type === "waiting") {
    return <BreadcrumbQueryContent view={title.view} />;
  }

  const feedbackView = chatCrumbFeedbackView(reads);

  return (
    // The rename button's hover chrome reaches past its text; the end margin
    // keeps it inside the trail, which clips its overflow. The title is the
    // current page, which the trail's `BreadcrumbPage` marks and colours as
    // every other page's last crumb; the caret beside it switches to another
    // chat, as the matter crumb's does. The feedback shares the title's item:
    // a phone shows only the trail's last one.
    <BreadcrumbItem className="me-1 min-w-0 flex-1">
      <BreadcrumbPage className={CHAT_CRUMB_PAGE_CLASS}>
        <ChatBreadcrumbTitle
          access={thread.value.access}
          hasSentMessages={thread.value.hasSentMessages}
          switcher={<ChatSwitcher threadId={threadId} />}
          threadRef={threadRef}
          title={title.value}
          usedAnonymization={thread.value.usedAnonymization}
        />
      </BreadcrumbPage>
      {feedbackView !== null && (
        <QueryViewFeedback layout="compact" view={feedbackView} />
      )}
    </BreadcrumbItem>
  );
};

// On a phone an open rename editor takes the switcher's room, so its field,
// its suggest button and the feedback beside them fit the bar side by side.
const CHAT_CRUMB_PAGE_CLASS = cn(
  "flex min-w-0 items-center",
  "max-md:has-[[data-slot=inline-rename]]:[&_[data-slot=popover-trigger]]:hidden",
);

type ChatBreadcrumbTitleProps = Pick<
  Parameters<typeof ChatTitleRename>[0],
  "hasSentMessages" | "threadRef" | "title" | "usedAnonymization"
> &
  Pick<ChatCrumbThread, "access"> &
  Pick<Parameters<typeof NameWithSwitcher>[0], "switcher">;

/**
 * The chat's title in the trail: the owner's rename affordance, or for a
 * reader of a shared chat its plain title, since only the owner renames it.
 * Until a read says otherwise the chat is the reader's own: a draft has no
 * row yet, and the lists hold every chat shared with the reader.
 */
const ChatBreadcrumbTitle = ({
  access,
  hasSentMessages,
  switcher,
  threadRef,
  title,
  usedAnonymization,
}: ChatBreadcrumbTitleProps) => {
  const t = useTranslations();
  if (access === undefined || readerAccessOf(access) === null) {
    return (
      <NameWithSwitcher switcher={switcher}>
        <ChatTitleRename
          hasSentMessages={hasSentMessages}
          editClassName="w-full"
          ownsRenameCommand
          threadRef={threadRef}
          title={title}
          usedAnonymization={usedAnonymization}
        />
      </NameWithSwitcher>
    );
  }
  return (
    <NameWithSwitcher switcher={switcher}>
      <TruncatedText
        className="text-sm font-medium"
        render={<BidiText as="span" />}
      >
        {title === "" ? t("chat.newChat") : title}
      </TruncatedText>
    </NameWithSwitcher>
  );
};

type GroupedThreadsPages = Parameters<typeof mergeGroupedChatThreadPages>[0];
type ThreadTitleSummary = Pick<
  ReturnType<typeof mergeGroupedChatThreadPages>["global"][number],
  "access" | "hasSentMessages" | "title" | "usedAnonymization"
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
      hasSentMessages: globalMatch.hasSentMessages,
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
        hasSentMessages: match.hasSentMessages,
        threadExists: true,
        title: match.title,
        usedAnonymization: match.usedAnonymization,
      };
    }
  }
  return null;
};
