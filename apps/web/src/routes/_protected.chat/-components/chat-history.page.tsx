import { useId, useRef, useState } from "react";

import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useNow, useTimeZone, useTranslations } from "use-intl";

import {
  canLeaveThread,
  readerAccessOf,
  splitSharedWithMe,
} from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_PIN_STATE,
  CHAT_THREAD_READ_STATE,
} from "@stll/api-contract/chat-thread-state";
import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { Temporal } from "@stll/time";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button, buttonVariants } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useDebouncedCallback } from "@stll/ui/effects";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import {
  AiActionIcon,
  CheckCheckIcon,
  GitBranchIcon,
  LogOutIcon,
  MailIcon,
  NewChatIcon,
  PinIcon,
  PinOffIcon,
  TrashIcon,
  UsersIcon,
} from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import {
  List,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
} from "@stll/ui/list";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import {
  ChatThreadDecisionLabel,
  drawableChatThreadDecision,
  useOpenChatThreadDecision,
} from "@/components/chat/chat-thread-decision";
import { ChatThreadOriginPrefix } from "@/components/chat/chat-thread-origin-prefix";
import {
  ThreadContextLine,
  ThreadContextTooltip,
} from "@/components/chat/thread-context-line";
import { layoutThreadContext } from "@/components/chat/thread-context-line.logic";
import { CollectionEmpty } from "@/components/collection-empty";
import type {
  CollectionFilters,
  CollectionSearch,
} from "@/components/collection-empty";
import {
  searchQueryParam,
  toSearchQuery,
} from "@/components/collection-empty.logic";
import { CollectionToolbarShell } from "@/components/collection-toolbar.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SearchMissElsewhere } from "@/components/search-miss-elsewhere";
import Tooltip from "@/components/tooltip";
import {
  MatterCombobox,
  toMatterOption,
} from "@/components/workspaces/matter-combobox";
import type { MatterOption } from "@/components/workspaces/matter-combobox";
import {
  ChatTitleRename,
  ChatTitleSuggestButton,
  useChatTitleSuggestion,
} from "@/features/chat/components/chat-title-rename";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import {
  invalidateChatThreadLists,
  listChatHistoryItems,
  mergeGroupedChatThreadPages,
} from "@/features/chat/queries";
import type { ChatHistoryItem } from "@/features/chat/queries";
import {
  useSetChatThreadPinState,
  useSetChatThreadReadState,
} from "@/features/chat/thread-reader-state";
import {
  ChatThreadSharedBy,
  LeaveChatThreadDialog,
} from "@/features/chat/thread-shares/chat-thread-reader";
import { ChatThreadShareDialog } from "@/features/chat/thread-shares/chat-thread-share-dialog";
import {
  THREAD_SHARE_ENTRY,
  threadShareEntry,
} from "@/features/chat/thread-shares/thread-share-dialog.logic";
import { useContinueInOwnChat } from "@/features/chat/thread-shares/use-continue-in-own-chat";
import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { isPlaceholderThreadTitle } from "@/lib/chat-thread-title";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  workspacesNavigationOptions,
  workspacesWithArchivedOptions,
} from "@/lib/workspaces/queries";

import {
  CHAT_HISTORY_PERIOD,
  groupChatHistoryByPeriod,
  initialSearchFieldState,
  isMatterUnavailable,
  isStaleSearchWrite,
  syncSearchField,
} from "./chat-history.logic";
import type {
  ChatHistoryPeriod,
  ChatHistorySearch,
} from "./chat-history.logic";
import {
  CHAT_HISTORY_MATTER_FIELD_CLASS,
  CHAT_HISTORY_SEARCH_FIELD_CLASS,
  CHAT_HISTORY_TOOLBAR_SLOT,
  ChatHistoryBody,
  ChatHistoryGroup,
  ChatHistoryRowsPending,
  ChatHistoryShell,
} from "./chat-history.pending";

const SEARCH_DEBOUNCE_MS = 250;

const PERIOD_LABEL = {
  [CHAT_HISTORY_PERIOD.today]: "common.today",
  [CHAT_HISTORY_PERIOD.previous7Days]: "chat.history.previous7Days",
  [CHAT_HISTORY_PERIOD.older]: "chat.history.older",
} as const satisfies Record<ChatHistoryPeriod, TranslationKey>;

const protectedRouteApi = getRouteApi("/_protected");
const historyRouteApi = getRouteApi("/_protected/chat/history");

/** The page at `/chat/history`, its search and matter filter in the URL. */
export const ChatHistoryRoutePage = () => {
  const q = historyRouteApi.useSearch({ select: (search) => search.q });
  const matter = historyRouteApi.useSearch({
    select: (search) => search.matter,
  });
  const navigate = historyRouteApi.useNavigate();

  const onSearchChange = (search: ChatHistorySearch) => {
    // Refining a filter replaces the entry, so Back leaves the page instead
    // of replaying every keystroke.
    detached(navigate({ search, replace: true }), "chat-history.search");
  };

  return (
    <ChatHistoryPage onSearchChange={onSearchChange} search={{ matter, q }} />
  );
};

type ChatHistoryPageProps = {
  search: ChatHistorySearch;
  onSearchChange: (search: ChatHistorySearch) => void;
};

/** A dialog about one chat; it keeps the last chat while closed, so it closes in place. */
type ThreadDialog = { open: boolean; thread: ChatHistoryItem | null };

type DeleteDialog =
  { type: "closed" } | { type: "confirm"; thread: ChatHistoryItem };

/**
 * Every chat the reader has started: the ones they pinned first, then the
 * rest newest first, grouped by when each was last active. Search (title,
 * matter, pinned matters) and the matter filter (chats that live in that
 * matter) both run on the server, before paging, on both lists.
 */
export const ChatHistoryPage = ({
  search,
  onSearchChange,
}: ChatHistoryPageProps) => {
  const t = useTranslations();
  const phone = useIsMobile();
  const matterFieldId = useId();
  const activeOrganizationId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const userId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.id,
  });
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const [searchField, setSearchField] = useState(() =>
    initialSearchFieldState(search.q),
  );
  // A query that reaches the URL from elsewhere (Back, Forward, a link)
  // replaces the field's text, adjusted during render rather than in an
  // effect; the field's own debounced write is recognised and left alone.
  const syncedSearchField = syncSearchField({
    state: searchField,
    urlQuery: search.q,
  });
  if (syncedSearchField !== searchField) {
    setSearchField(syncedSearchField);
  }
  // Each write remembers how many outside queries the field had seen when it
  // was typed; the debounced callback reads the latest field state, so a
  // write that an outside query has overtaken is dropped instead of undoing
  // that navigation.
  const commitQuery = useDebouncedCallback(
    (q: string, scheduledAfter: number) => {
      if (isStaleSearchWrite({ scheduledAfter, state: syncedSearchField })) {
        return;
      }
      const nextQuery = q.trim().length > 0 ? q : undefined;
      setSearchField((field) => ({
        ...field,
        pending: { status: "sent", query: nextQuery },
      }));
      onSearchChange({ ...search, q: nextQuery });
    },
    SEARCH_DEBOUNCE_MS,
  );
  const [shareDialog, setShareDialog] = useState<ThreadDialog>({
    open: false,
    thread: null,
  });
  const [leaveDialog, setLeaveDialog] = useState<ThreadDialog>({
    open: false,
    thread: null,
  });
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialog>({
    type: "closed",
  });

  // The search the lists are read with and the empty state names; the URL
  // keeps the field's text as typed.
  const query = toSearchQuery(search.q ?? "");
  const pinnedThreadsQuery = useInfiniteQuery({
    ...groupedChatThreadsOptions({
      activeOrganizationId,
      pinState: CHAT_THREAD_PIN_STATE.pinned,
      search: searchQueryParam(query),
      userId,
      workspaceId: search.matter,
    }),
    placeholderData: keepPreviousData,
  });
  const pinnedThreadsView = queryView(pinnedThreadsQuery);
  useQueryViewError(pinnedThreadsView, "ChatHistoryPage:query-pinned");
  // Every chat, the list the sidebar already holds; pinned ones are dropped
  // from it below, since the pinned list above shows them all.
  const threadsQuery = useInfiniteQuery({
    ...groupedChatThreadsOptions({
      activeOrganizationId,
      search: searchQueryParam(query),
      userId,
      workspaceId: search.matter,
    }),
    // Typing refines the list in place instead of blanking it per keystroke.
    placeholderData: keepPreviousData,
  });
  const threadsView = queryView(threadsQuery);
  useQueryViewError(threadsView, "ChatHistoryPage:query");
  const matterUnavailable =
    threadsView.type === "error" &&
    isMatterUnavailable({ error: threadsView.error, matter: search.matter });
  const matterFilter = useMatterFilter({
    activeOrganizationId,
    matterId: search.matter,
    userId,
  });

  const clearSearch = () => {
    commitQuery.cancel();
    setSearchField((field) => ({
      ...field,
      pending: { status: "sent", query: undefined },
      value: "",
    }));
    onSearchChange({ ...search, q: undefined });
  };

  return (
    <>
      <ChatHistoryShell
        toolbar={
          <CollectionToolbarShell
            edge="space"
            create={
              <Link
                aria-label={t("chat.newChat")}
                className={cn(buttonVariants({ size: "sm" }))}
                to="/chat/new"
              >
                <NewChatIcon />
                <span className="hidden @md/collection-toolbar:inline">
                  {t("chat.newChat")}
                </span>
              </Link>
            }
            search={
              <SearchField
                ref={searchFieldRef}
                aria-label={t("chat.history.search")}
                clearLabel={t("common.clearSearch")}
                maxLength={SEARCH_QUERY_MAX_LENGTH}
                groupClassName={CHAT_HISTORY_SEARCH_FIELD_CLASS}
                onValueChange={(value) => {
                  setSearchField((field) => ({ ...field, value }));
                  commitQuery(value, syncedSearchField.externalChanges);
                }}
                placeholder={
                  phone ? t("navigation.search") : t("chat.history.search")
                }
                size="sm"
                value={syncedSearchField.value}
              />
            }
            slot={CHAT_HISTORY_TOOLBAR_SLOT}
            view={
              <div className={CHAT_HISTORY_MATTER_FIELD_CLASS}>
                <Label className="sr-only" htmlFor={matterFieldId}>
                  {t("common.matter")}
                </Label>
                <MatterCombobox
                  activeOrganizationId={activeOrganizationId}
                  id={matterFieldId}
                  // Remounts once the matter named in the URL resolves, so the
                  // field opens showing it.
                  key={matterFilter.isResolving ? "pending" : "ready"}
                  matters={matterFilter.offered}
                  onChange={(matter) => {
                    onSearchChange({ ...search, matter: matter?.id });
                  }}
                  purpose="narrow"
                  userId={userId}
                  value={matterFilter.selected}
                />
              </div>
            }
          />
        }
      >
        <ScrollArea axis="vertical" className="min-h-0 flex-1">
          <ChatHistoryBody>
            {threadsView.type === "pending" ? <ChatHistorySkeleton /> : null}
            {matterUnavailable ? (
              <div
                className="text-muted-foreground flex flex-col items-start gap-2.5 px-1 text-sm"
                role="status"
              >
                {t("chat.history.matterUnavailable")}
                <Button
                  onClick={() =>
                    onSearchChange({ ...search, matter: undefined })
                  }
                  size="sm"
                  variant="outline"
                >
                  {t("workspaces.filters.clear")}
                </Button>
              </div>
            ) : null}
            {threadsView.type !== "pending" && !matterUnavailable ? (
              <QueryViewFeedback view={threadsView} />
            ) : null}
            {/* Both lists fail alike under one filter; one error says so once. */}
            {threadsView.type !== "pending" &&
            threadsView.type !== "error" &&
            !matterUnavailable ? (
              <QueryViewFeedback view={pinnedThreadsView} />
            ) : null}
            {threadsView.type === "items" &&
            pinnedThreadsView.type === "items" ? (
              <ChatHistoryResults
                accessibleMatterCount={matterFilter.accessibleMatterCount}
                filters={{
                  active: search.matter !== undefined,
                  onClear: () =>
                    onSearchChange({ ...search, matter: undefined }),
                }}
                items={listChatHistoryItems(
                  mergeGroupedChatThreadPages(threadsView.items.pages),
                ).filter(
                  (thread) =>
                    thread.pinState === CHAT_THREAD_PIN_STATE.unpinned,
                )}
                search={{
                  query,
                  onClear: clearSearch,
                  field: searchFieldRef,
                }}
                onDelete={(thread) =>
                  setDeleteDialog({ type: "confirm", thread })
                }
                onLeave={(thread) => setLeaveDialog({ open: true, thread })}
                onShare={(thread) => setShareDialog({ open: true, thread })}
                pinnedItems={listChatHistoryItems(
                  mergeGroupedChatThreadPages(pinnedThreadsView.items.pages),
                )}
              />
            ) : null}
            {pinnedThreadsQuery.hasNextPage ? (
              <Button
                className="self-center"
                disabled={pinnedThreadsQuery.isFetchingNextPage}
                disabledReason={t("common.loading")}
                onClick={() => {
                  detached(
                    pinnedThreadsQuery.fetchNextPage(),
                    "chat-history.fetch-next-pinned-page",
                  );
                }}
                variant="ghost"
              >
                {pinnedThreadsQuery.isFetchingNextPage
                  ? t("common.loading")
                  : t("common.loadMore")}
              </Button>
            ) : null}
            {threadsQuery.hasNextPage ? (
              <Button
                className="self-center"
                disabled={threadsQuery.isFetchingNextPage}
                disabledReason={t("common.loading")}
                onClick={() => {
                  detached(
                    threadsQuery.fetchNextPage(),
                    "chat-history.fetch-next-page",
                  );
                }}
                variant="ghost"
              >
                {threadsQuery.isFetchingNextPage
                  ? t("common.loading")
                  : t("common.loadMore")}
              </Button>
            ) : null}
          </ChatHistoryBody>
        </ScrollArea>
      </ChatHistoryShell>
      <DeleteChatDialog
        dialog={deleteDialog}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteDialog({ type: "closed" });
          }
        }}
      />
      {shareDialog.thread === null ? null : (
        <ChatThreadShareDialog
          onOpenChange={(open) => {
            setShareDialog((dialog) => ({ ...dialog, open }));
          }}
          open={shareDialog.open}
          threadRef={chatHistoryThreadRef(shareDialog.thread)}
        />
      )}
      {leaveDialog.thread === null ? null : (
        <LeaveChatThreadDialog
          onOpenChange={(open) => {
            setLeaveDialog((dialog) => ({ ...dialog, open }));
          }}
          open={leaveDialog.open}
          threadRef={chatHistoryThreadRef(leaveDialog.thread)}
        />
      )}
    </>
  );
};

type UseMatterFilterOptions = {
  activeOrganizationId: string;
  /** The matter the URL filters by. */
  matterId: string | undefined;
  userId: string;
};

/**
 * The matter the list is filtered by, named for the combobox. The combobox
 * owns the matter lists' loading and error states; this only resolves the
 * URL's id. A matter archived since still filters the chats, so the filter
 * has to name it: only then are the archived matters read and offered.
 */
function useMatterFilter({
  activeOrganizationId,
  matterId,
  userId,
}: UseMatterFilterOptions) {
  const caller = { organizationId: activeOrganizationId, userId };
  const activeQuery = useQuery(workspacesNavigationOptions(caller));
  const activeView = queryView(activeQuery);
  useQueryViewError(activeView, "ChatHistoryPage:query-2");
  const active =
    activeView.type === "items" ? activeView.items.workspaces : undefined;
  const activeMatter = matterOption(active, matterId);
  const isOtherMatter =
    matterId !== undefined && active !== undefined && activeMatter === null;

  const withArchivedQuery = useQuery({
    ...workspacesWithArchivedOptions(caller),
    enabled: isOtherMatter,
  });
  const withArchivedView = queryView(withArchivedQuery);
  useQueryViewError(withArchivedView, "ChatHistoryPage:query-3");
  const withArchived =
    withArchivedView.type === "items"
      ? withArchivedView.items.workspaces
      : undefined;

  return {
    accessibleMatterCount: active?.length,
    isResolving:
      active === undefined || (isOtherMatter && withArchived === undefined),
    offered: isOtherMatter ? "active-and-archived" : "active",
    // Base UI compares combobox props by identity; hand it one value object
    // per selection rather than a fresh copy on every render.
    selected: activeMatter ?? matterOption(withArchived, matterId),
  } as const;
}

type NavigationMatter = Parameters<typeof toMatterOption>[0];

/** The selected matter as the combobox expects it, from the URL's id. */
function matterOption(
  matters: readonly NavigationMatter[] | undefined,
  matterId: string | undefined,
): MatterOption | null {
  if (matterId === undefined || matters === undefined) {
    return null;
  }
  const matter = matters.find(({ id }) => id === matterId);
  return matter === undefined ? null : toMatterOption(matter);
}

type ChatHistoryResultsProps = {
  /** How many matters the reader can open; unknown while their list loads. */
  accessibleMatterCount: number | undefined;
  /** The search the lists were read with. */
  search: CollectionSearch;
  /** The matter filter the lists were read with. */
  filters: CollectionFilters;
  items: ChatHistoryItem[];
  onDelete: (thread: ChatHistoryItem) => void;
  onLeave: (thread: ChatHistoryItem) => void;
  onShare: (thread: ChatHistoryItem) => void;
  /** The reader's pinned chats, listed above the rest. */
  pinnedItems: ChatHistoryItem[];
};

function ChatHistoryResults({
  accessibleMatterCount,
  filters,
  items,
  onDelete,
  onLeave,
  onShare,
  pinnedItems,
  search,
}: ChatHistoryResultsProps) {
  const t = useTranslations();
  const mobile = useIsMobile();
  const now = useNow();
  const timeZone = useTimeZone() ?? Temporal.Now.timeZoneId();

  if (items.length === 0 && pinnedItems.length === 0) {
    return (
      <div className="px-1">
        <CollectionEmpty
          elsewhere={
            search.query === "" ? null : (
              <SearchMissElsewhere
                field={search.field}
                lead={null}
                own={{ kind: "chat", placement: "omitted" }}
                query={search.query}
              />
            )
          }
          filters={filters}
          layout="inline"
          noRecords={
            <div className="text-muted-foreground flex flex-col items-start gap-2.5 text-sm">
              {t("chat.noThreads")}
            </div>
          }
          search={search}
        />
      </div>
    );
  }

  // Chats others shared with the reader get a group of their own, so their
  // own chats keep reading by when they were last active.
  const { own, sharedWithMe } = splitSharedWithMe(items);
  const groups = groupChatHistoryByPeriod({
    items: own,
    now: Temporal.Instant.fromEpochMilliseconds(now.getTime()),
    timeZone,
  });
  return (
    <div className="flex flex-col gap-6">
      {pinnedItems.length > 0 ? (
        <ChatHistoryGroup>
          <ListGroupHeader className="md:mt-3">
            <ListGroupHeading>
              <ListGroupTitle>{t("navigation.pinned")}</ListGroupTitle>
            </ListGroupHeading>
          </ListGroupHeader>
          <List>
            {pinnedItems.map((thread) => (
              <ChatHistoryRow
                accessibleMatterCount={accessibleMatterCount}
                key={thread.id}
                mobile={mobile}
                onDelete={() => onDelete(thread)}
                onLeave={() => onLeave(thread)}
                onShare={() => onShare(thread)}
                thread={thread}
              />
            ))}
          </List>
        </ChatHistoryGroup>
      ) : null}
      {sharedWithMe.length > 0 ? (
        <ChatHistoryGroup>
          <ListGroupHeader className="md:mt-3">
            <ListGroupHeading>
              <ListGroupTitle>{t("chat.share.sharedWithMe")}</ListGroupTitle>
            </ListGroupHeading>
          </ListGroupHeader>
          <List>
            {sharedWithMe.map((thread) => (
              <ChatHistoryRow
                accessibleMatterCount={accessibleMatterCount}
                key={thread.id}
                mobile={mobile}
                onDelete={() => onDelete(thread)}
                onLeave={() => onLeave(thread)}
                onShare={() => onShare(thread)}
                thread={thread}
              />
            ))}
          </List>
        </ChatHistoryGroup>
      ) : null}
      {groups.map((group) => (
        <ChatHistoryGroup key={group.period}>
          <ListGroupHeader className="md:mt-3">
            <ListGroupHeading>
              <ListGroupTitle>{t(PERIOD_LABEL[group.period])}</ListGroupTitle>
            </ListGroupHeading>
          </ListGroupHeader>
          <List>
            {group.items.map((thread) => (
              <ChatHistoryRow
                accessibleMatterCount={accessibleMatterCount}
                key={thread.id}
                mobile={mobile}
                onDelete={() => onDelete(thread)}
                onLeave={() => onLeave(thread)}
                onShare={() => onShare(thread)}
                thread={thread}
              />
            ))}
          </List>
        </ChatHistoryGroup>
      ))}
    </div>
  );
}

type ChatHistoryRowProps = {
  mobile: boolean;
  accessibleMatterCount: number | undefined;
  onDelete: () => void;
  onLeave: () => void;
  onShare: () => void;
  thread: ChatHistoryItem;
};

/**
 * One chat: the title links to it, the line below names where it came from
 * and what it drew on, and the trailing date says when it was last active.
 * A dot and a stronger title mark an answer the reader has not seen yet.
 * On phones the title suggestion lives in the actions menu. Wider screens
 * show both controls on hover or focus.
 */
function ChatHistoryRow({
  accessibleMatterCount,
  mobile,
  onDelete,
  onLeave,
  onShare,
  thread,
}: ChatHistoryRowProps) {
  const t = useTranslations();
  const setReadState = useSetChatThreadReadState();
  const setPinState = useSetChatThreadPinState();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const openChatThreadDecision = useOpenChatThreadDecision();
  const decision = drawableChatThreadDecision(thread);
  const threadRef = chatHistoryThreadRef(thread);
  // A chat someone else shared with the reader: it names who shared it, and
  // only its owner renames, shares or deletes it.
  const reader = readerAccessOf(thread.access);
  const continueInOwnChat = useContinueInOwnChat(threadRef);
  const hasContext = layoutThreadContext(thread.context).hasContext;
  const committedTitle = isPlaceholderThreadTitle(thread.title)
    ? ""
    : thread.title;
  const updatedAt = new Date(thread.updatedAt);
  // The link spans the row, so its tooltip sits under the chips it explains
  // rather than at the middle of the row.
  const contextLineRef = useRef<HTMLSpanElement>(null);
  const contextLine = (
    <span
      className="text-muted-foreground flex min-w-0 items-center gap-1.5 overflow-hidden text-xs font-normal whitespace-nowrap"
      ref={contextLineRef}
    >
      {reader === null ? null : <ChatThreadSharedBy owner={reader.owner} />}
      <ChatThreadOriginPrefix origin={thread.origin} />
      {decision === null ? null : (
        <ChatThreadDecisionLabel decision={decision} />
      )}
      <ThreadContextLine
        accessibleMatterCount={accessibleMatterCount}
        context={thread.context}
      />
    </span>
  );
  const suggestion = useChatTitleSuggestion({
    hasSentMessages: thread.hasSentMessages,
    usedAnonymization: thread.usedAnonymization,
    isPending: false,
  });
  const revealClass =
    "md:hidden md:group-focus-within:inline-flex md:group-hover:inline-flex";
  const unread = thread.readState === CHAT_THREAD_READ_STATE.unread;
  const pinned = thread.pinState === CHAT_THREAD_PIN_STATE.pinned;
  const actions: EntityAction[] = [
    pinned
      ? {
          icon: <PinOffIcon />,
          label: t("common.unpin"),
          onClick: () =>
            setPinState.mutate({
              pinState: CHAT_THREAD_PIN_STATE.unpinned,
              threadRef,
            }),
        }
      : {
          icon: <PinIcon />,
          label: t("common.pin"),
          onClick: () =>
            setPinState.mutate({
              pinState: CHAT_THREAD_PIN_STATE.pinned,
              threadRef,
            }),
        },
    unread
      ? {
          icon: <CheckCheckIcon />,
          label: t("common.markAsRead"),
          onClick: () =>
            setReadState.mutate({
              readState: CHAT_THREAD_READ_STATE.read,
              threadRef,
            }),
        }
      : {
          icon: <MailIcon />,
          label: t("common.markAsUnread"),
          onClick: () =>
            setReadState.mutate({
              readState: CHAT_THREAD_READ_STATE.unread,
              threadRef,
            }),
        },
    ...(threadShareEntry(thread.access, true) !== THREAD_SHARE_ENTRY.none
      ? [
          {
            icon: <UsersIcon />,
            label: t("chat.share.action"),
            onClick: onShare,
          },
        ]
      : []),
    ...(reader === null
      ? [
          {
            icon: <TrashIcon />,
            label: t("chat.deleteThread"),
            onClick: onDelete,
            separatorBefore: true,
            variant: "destructive" as const,
          },
        ]
      : []),
    ...(reader === null
      ? []
      : [
          {
            disabled: continueInOwnChat.isPending,
            icon: <GitBranchIcon aria-hidden="true" />,
            label: t("chat.share.continueInOwnChat"),
            onClick: () => {
              continueInOwnChat.mutate();
            },
          },
        ]),
    ...(reader !== null && canLeaveThread(reader)
      ? [
          {
            icon: <LogOutIcon />,
            label: t("chat.share.leave"),
            onClick: onLeave,
            separatorBefore: true,
          },
        ]
      : []),
  ];
  const titleView = (displayTitle: string) => (
    <Tooltip
      align="start"
      anchor={hasContext ? contextLineRef : undefined}
      content={
        <div className="flex flex-col gap-1">
          {hasContext ? (
            <ThreadContextTooltip
              accessibleMatterCount={accessibleMatterCount}
              context={thread.context}
            />
          ) : null}
          {format.dateTime(updatedAt, MEDIUM_DATE_SHORT_TIME_FORMAT)}
        </div>
      }
      side="bottom"
      render={
        <Link
          className="focus-visible:ring-ring flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden rounded-md text-start outline-none focus-visible:ring-2"
          onClick={(event) => {
            openChatThreadDecision(event, thread);
          }}
          {...(threadRef.scope === "global"
            ? {
                to: "/chat/$threadId",
                params: { threadId: threadRef.threadId },
              }
            : {
                to: "/chat/workspaces/$workspaceId/$threadId",
                params: {
                  threadId: threadRef.threadId,
                  workspaceId: threadRef.workspaceId,
                },
              })}
        />
      }
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {unread ? (
          <span
            aria-hidden="true"
            className="bg-info size-2 shrink-0 rounded-full"
          />
        ) : null}
        <TruncatedText
          className={cn(
            "text-foreground text-base",
            unread ? "font-semibold" : "font-medium",
          )}
          lines={2}
          render={<BidiText as="span" />}
        >
          {displayTitle}
        </TruncatedText>
        {unread ? <span className="sr-only">{t("common.unread")}</span> : null}
      </span>
      <span className="text-muted-foreground flex min-w-0 items-center gap-2 text-xs">
        {hasContext || reader || decision || thread.origin === "fork"
          ? contextLine
          : null}
        <time
          className="shrink-0 tabular-nums"
          dateTime={updatedAt.toISOString()}
          aria-label={format.dateTime(updatedAt, MEDIUM_DATE_SHORT_TIME_FORMAT)}
        >
          {relativeTime(updatedAt)}
        </time>
      </span>
    </Tooltip>
  );

  const row = (content: React.ReactNode, suggest?: EntityAction) => (
    <EntityActions
      actions={suggest ? [suggest, ...actions] : actions}
      label={t("common.actions")}
    >
      <ListItem className="group max-md:gap-1 max-md:px-3">
        {content}
        <ListItemActions>
          <span className={revealClass}>
            <EntityActionsButton />
          </span>
        </ListItemActions>
      </ListItem>
    </EntityActions>
  );

  if (reader !== null) {
    return row(
      titleView(committedTitle === "" ? t("chat.newChat") : committedTitle),
    );
  }
  return (
    <ChatTitleRename
      editClassName="min-w-0 flex-1 gap-0.5 text-sm font-medium"
      editDescription={contextLine}
      hasSentMessages={thread.hasSentMessages}
      ownsRenameCommand={false}
      renderEdit={row}
      renderView={({
        displayTitle,
        isSuggesting,
        startEditingWithSuggestion,
      }) => {
        if (mobile) {
          return row(titleView(displayTitle), {
            icon: <AiActionIcon />,
            label: isSuggesting ? t("chat.suggestingTitle") : suggestion.label,
            disabled: isSuggesting || suggestion.disabled,
            onClick: startEditingWithSuggestion,
          });
        }
        return row(
          <>
            {titleView(displayTitle)}
            <ChatTitleSuggestButton
              className={revealClass}
              hasSentMessages={thread.hasSentMessages}
              isPending={isSuggesting}
              onTrigger={startEditingWithSuggestion}
              usedAnonymization={thread.usedAnonymization}
            />
          </>,
        );
      }}
      threadRef={threadRef}
      title={committedTitle}
      usedAnonymization={thread.usedAnonymization}
    />
  );
}

function chatHistoryThreadRef(thread: ChatHistoryItem): ChatThreadRef {
  return thread.scope === "workspace"
    ? {
        scope: thread.scope,
        threadId: toChatThreadId(thread.id),
        workspaceId: thread.workspaceId,
      }
    : { scope: thread.scope, threadId: toChatThreadId(thread.id) };
}

type DeleteChatDialogProps = {
  dialog: DeleteDialog;
  onOpenChange: (open: boolean) => void;
};

function DeleteChatDialog({ dialog, onOpenChange }: DeleteChatDialogProps) {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const deleteThread = useMutation({
    mutationFn: async (thread: ChatHistoryItem) => {
      const response = await api.chat
        .threads({ threadId: toChatThreadId(thread.id) })
        .delete(
          {},
          {
            query:
              thread.scope === "workspace"
                ? { workspaceId: toSafeId<"workspace">(thread.workspaceId) }
                : {},
          },
        );
      unwrapApiResponse(response);
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
    onSettled: async (_data, _error, thread) => {
      await invalidateChatThreadLists({
        queryClient,
        workspaceId:
          thread.scope === "workspace" ? thread.workspaceId : undefined,
      });
    },
    onSuccess: () => {
      onOpenChange(false);
    },
  });
  const thread = dialog.type === "confirm" ? dialog.thread : null;
  const name =
    thread === null || isPlaceholderThreadTitle(thread.title)
      ? t("chat.newChat")
      : thread.title;

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open && !deleteThread.isPending) {
          onOpenChange(false);
        }
      }}
      open={thread !== null}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("chat.deleteThread")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("common.deleteConfirmDescription", { name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                disabled={deleteThread.isPending}
                render={
                  <Button
                    disabled={deleteThread.isPending}
                    disabledReason={t("common.deleting")}
                    variant="outline"
                  />
                }
              >
                {t("common.cancel")}
              </AlertDialogClose>
            }
            main={
              <Button
                loading={deleteThread.isPending}
                onClick={() => {
                  if (thread !== null) {
                    deleteThread.mutate(thread);
                  }
                }}
                variant="destructive"
              >
                {t("common.delete")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function ChatHistorySkeleton() {
  const t = useTranslations();
  return (
    <>
      <span className="sr-only" role="status">
        {t("common.loading")}
      </span>
      <ChatHistoryRowsPending />
    </>
  );
}
