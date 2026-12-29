import type { ReactNode } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import type {
  LinkComponentProps,
  RegisteredRouter,
} from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
  NOTIFICATION_MUTE_STATE,
  notificationItemKey,
} from "@stll/api-contract/notifications";
import type {
  NotificationEntityType,
  NotificationKind,
  NotificationMuteState,
} from "@stll/api-contract/notifications";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  AtSignIcon,
  BellIcon,
  BellOffIcon,
  CircleCheckIcon,
  CircleOffIcon,
  FileCheckIcon,
  InboxIcon,
  LaptopIcon,
  MegaphoneIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  SquareCheckIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { notificationSnapshot } from "@stll/ui/notification-history";
import {
  NotificationBellTrigger,
  NotificationPanel as HistoryPanel,
} from "@stll/ui/notification-panel";
import type { NotificationBellPlacement } from "@stll/ui/notification-panel";
import { Popover, PopoverClose } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { openEntityInInspector } from "@/components/chat/entity-open";
import { openTaskTarget, taskLink } from "@/components/inspector/task-link";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { useInboxPreviewEnabled } from "@/hooks/use-inbox-preview";
import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { chatThreadRoute } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  notificationsOptions,
  refetchFirstNotificationsPage,
} from "@/lib/notifications/notification-queries";
import type { Notification } from "@/lib/notifications/notification-queries";
import { useSetTaskMuteState } from "@/lib/notifications/task-mute";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useUnreadFaviconDot } from "@/lib/unread-favicon-dot";
import { useQueryViewError } from "@/lib/use-query-view";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { selectAvailableWorkspaceViews } from "@/lib/workspaces/queries/views.logic";
import { navigateToWorkspaceReveal } from "@/lib/workspaces/reveal-navigation";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";
import {
  correspondenceViewId,
  UNFILED_EMAILS_ANCHOR,
} from "@/lib/workspaces/view-layout";

/**
 * Unread awareness for the signed-in person: mentions, task assignments,
 * finished exports and announcements, read or unread and nothing else.
 * Deliberately not a work surface — anything with a deadline or an owner
 * belongs to My Work, not here.
 */
export const NotificationBell = ({
  placement,
}: {
  placement: NotificationBellPlacement;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();

  const {
    data,
    error: listError,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery(notificationsOptions({ organizationId, userId }));

  // The count travels with every page and is computed server-side, so it stays
  // right no matter how little history this client holds. A failed read is not
  // "nothing unread": the badge stays dark either way, so the error has to be
  // said out loud rather than rendered as the calm empty state.
  const snapshot =
    data === undefined
      ? null
      : notificationSnapshot(data.pages, (row) =>
          row.kind === null ? row.groupKey : notificationItemKey(row),
        );
  const unreadCount = snapshot?.unreadCount ?? 0;

  useUnreadFaviconDot(unreadCount > 0);

  useExternalSyncEffect(() => {
    if (listError === null) {
      return;
    }
    analytics.captureError(listError, {
      fingerprintKey: "NotificationBell:listError",
      scope: { type: "handler", handlerId: "NotificationBell:listError" },
    });
    notifyUserError(listError, t("common.unexpectedError"));
  }, [analytics, listError, t]);

  const setTaskMuteState = useSetTaskMuteState();

  const reportFailure = (error: unknown) => {
    notifyUserError(error, t("errors.actionFailed"));
  };

  const markRead = async (notification: Notification) => {
    if (notification.readAt !== null) {
      return;
    }
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(
        await api
          .notifications({
            notificationId: toSafeId<"notification">(notification.id),
          })
          .read.patch(),
      ),
    );
    if (Result.isError(requested)) {
      reportFailure(requested.error);
      return;
    }
    await refetchFirstNotificationsPage({
      organizationId,
      queryClient,
      userId,
    });
  };

  const markAllRead = async () => {
    const requested = await Result.tryPromise(async () =>
      unwrapApiResponse(await api.notifications["read-all"].post()),
    );
    if (Result.isError(requested)) {
      reportFailure(requested.error);
      return;
    }
    await refetchFirstNotificationsPage({
      organizationId,
      queryClient,
      userId,
    });
  };

  return (
    <Popover>
      <NotificationBellTrigger
        placement={placement}
        title={t("notifications.title")}
        unreadLabel={
          unreadCount > 0
            ? t("notifications.unreadLabel", { count: unreadCount })
            : null
        }
      />
      <NotificationPanel
        isFetchingOlder={isFetchingNextPage}
        hasOlder={hasNextPage}
        items={snapshot?.items ?? null}
        listError={listError}
        onLoadOlder={() => {
          detached(fetchNextPage(), "notification-bell.next-page");
        }}
        onMarkAllRead={() => {
          detached(markAllRead(), "notification-bell.mark-all-read");
        }}
        onMute={(task) => {
          setTaskMuteState.mutate(task);
        }}
        onRead={(notification) => {
          detached(markRead(notification), "notification-bell.mark-read");
        }}
        onRetry={() => {
          detached(refetch(), "notification-bell.retry");
        }}
        placement={placement}
        unreadCount={unreadCount}
      />
    </Popover>
  );
};

/** What the bell's row asks for: one task's news on or off. */
type TaskMuteRequest = {
  muteState: NotificationMuteState;
  taskId: string;
  workspaceId: string;
};

type NotificationPanelProps = {
  hasOlder: boolean;
  isFetchingOlder: boolean;
  items: Notification[] | null;
  listError: Error | null;
  onLoadOlder: () => void;
  onMarkAllRead: () => void;
  onMute: (task: TaskMuteRequest) => void;
  onRead: (notification: Notification) => void;
  onRetry: () => void;
  placement: NotificationBellPlacement;
  unreadCount: number;
};

/**
 * The bell's popup: a header with the mark-all action, All / Unread, and the
 * history. It holds no data of its own, so the `/dev` visual registry renders
 * it from fixture rows inside an open popover.
 */
export const NotificationPanel = ({
  hasOlder,
  isFetchingOlder,
  items,
  listError,
  onLoadOlder,
  onMarkAllRead,
  onMute,
  onRead,
  onRetry,
  placement,
  unreadCount,
}: NotificationPanelProps) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <HistoryPanel
      placement={placement}
      hasOlder={hasOlder}
      isFetchingOlder={isFetchingOlder}
      items={items}
      errorMessage={
        listError === null
          ? null
          : userErrorFromThrown(listError, t("common.unexpectedError"))
      }
      labels={{
        title: t("notifications.title"),
        markAllRead: t("notifications.markAllRead"),
        all: t("common.all"),
        unread: t("common.unread"),
        loading: t("common.loading"),
        loadingMore: t("caseLaw.loadingMore"),
        loadOlder: t("notifications.loadOlder"),
        retry: t("common.retry"),
        emptyUnread: t("notifications.emptyUnread"),
        empty: t("notifications.empty"),
      }}
      onLoadOlder={onLoadOlder}
      onMarkAllRead={onMarkAllRead}
      onRetry={onRetry}
      renderRow={(notification) => (
        <NotificationRow
          notification={notification}
          onMute={onMute}
          onRead={() => onRead(notification)}
        />
      )}
      unreadBadgeText={unreadCount > 0 ? format.number(unreadCount) : null}
    />
  );
};

type NotificationRowProps = {
  notification: Notification;
  onMute: (task: TaskMuteRequest) => void;
  onRead: () => void;
};

/**
 * One item with its newest news: the item's name leads and the news stands
 * under it. An item without a name of its own is its news alone, and one that
 * cannot be opened any more says only that, in place of a link.
 */
const NotificationRow = ({
  notification,
  onMute,
  onRead,
}: NotificationRowProps) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  const { item, unreadEventCount } = notification;
  const unread = notification.readAt === null;
  const message =
    item.status === "unavailable" ? (
      t("notifications.cannotOpen")
    ) : (
      <NotificationMessage notification={notification} />
    );
  const name = item.status === "available" ? item.name : null;
  // The dot already says that one thing is new.
  const hasMore = unreadEventCount > 1;
  const rowClassName =
    "hover:bg-muted focus-visible:ring-ring ms-1.5 flex items-start gap-3 rounded-lg px-2.5 py-2.5 text-start text-sm outline-none focus-visible:ring-2";
  const body = (
    <>
      <NotificationAvatar notification={notification} />
      <span className="min-w-0 flex-1 leading-snug">
        <span className="flex items-start gap-2">
          {name === null ? (
            <span
              className={cn(
                "min-w-0 flex-1",
                unread ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {message}
            </span>
          ) : (
            <TruncatedText
              className={cn("min-w-0 flex-1", unread && "font-medium")}
            >
              <BidiText>{name}</BidiText>
            </TruncatedText>
          )}
          <time
            className="text-muted-foreground shrink-0 text-xs leading-5 tabular-nums"
            dateTime={notification.createdAt}
          >
            {relativeTime(notification.createdAt)}
          </time>
          <span
            aria-label={unread ? t("common.unread") : undefined}
            className={cn(
              "mt-1.5 size-2 shrink-0 rounded-full",
              unread ? "bg-primary" : "bg-transparent",
            )}
            role={unread ? "img" : undefined}
          />
        </span>
        {(name !== null || hasMore) && (
          <span className="text-muted-foreground flex gap-2 pe-4 text-xs">
            <span className="min-w-0 flex-1">
              {name === null ? null : message}
            </span>
            {hasMore && (
              <span className="shrink-0 tabular-nums">
                {t("notifications.newCount", { count: unreadEventCount })}
              </span>
            )}
          </span>
        )}
      </span>
    </>
  );
  const target = notificationTarget(notification);

  return (
    <li className="group/notification flex items-start">
      <div className="flex min-w-0 flex-1 flex-col">
        {target === null ? (
          <MarkReadButton className={rowClassName} onRead={onRead}>
            {body}
          </MarkReadButton>
        ) : (
          <NotificationLink
            className={rowClassName}
            commentId={notification.commentId}
            onRead={onRead}
            target={target}
          >
            {body}
          </NotificationLink>
        )}
      </div>
      {/* Kept for every row, so their times line up. */}
      <div className="me-1.5 flex w-7 shrink-0 justify-center pt-2">
        <NotificationMuteButton notification={notification} onMute={onMute} />
      </div>
    </li>
  );
};

/** Beside the row it silences; nothing where the item cannot be muted. */
const NotificationMuteButton = ({
  notification: { entityId, muteState, workspaceId },
  onMute,
}: Pick<NotificationRowProps, "notification" | "onMute">) => {
  const t = useTranslations();
  if (muteState === null || entityId === null || workspaceId === null) {
    return null;
  }
  const task = { taskId: entityId, workspaceId };
  return muteState === NOTIFICATION_MUTE_STATE.muted ? (
    <Button
      aria-label={t("notifications.mute.unmute")}
      onClick={() =>
        onMute({ ...task, muteState: NOTIFICATION_MUTE_STATE.unmuted })
      }
      size="icon-xs"
      variant="ghost"
    >
      <BellOffIcon />
    </Button>
  ) : (
    <Button
      aria-label={t("notifications.mute.mute")}
      className="opacity-0 group-hover/notification:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      onClick={() =>
        onMute({ ...task, muteState: NOTIFICATION_MUTE_STATE.muted })
      }
      size="icon-xs"
      variant="ghost"
    >
      <BellIcon />
    </Button>
  );
};

/**
 * Each kind's mark. A person's own action shows the person (their initials)
 * with the kind as a small badge on the avatar; what the system reports shows
 * the kind alone. Total over `NotificationKind`, so a new kind picks a mark.
 */
const NOTIFICATION_MARK = {
  [NOTIFICATION_KIND.MENTION]: { icon: AtSignIcon, tone: null },
  [NOTIFICATION_KIND.COMMENT]: { icon: MessageSquareIcon, tone: null },
  [NOTIFICATION_KIND.CHAT_COMMENT]: { icon: MessageSquareIcon, tone: null },
  [NOTIFICATION_KIND.CHAT_SHARED]: { icon: UsersIcon, tone: null },
  [NOTIFICATION_KIND.TASK_ASSIGNED]: { icon: SquareCheckIcon, tone: null },
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]: { icon: InboxIcon, tone: null },
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]: {
    icon: TriangleAlertIcon,
    tone: "text-destructive",
  },
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: { icon: CircleCheckIcon, tone: null },
  [NOTIFICATION_KIND.REQUEST_DECLINED]: { icon: CircleOffIcon, tone: null },
  [NOTIFICATION_KIND.REQUEST_REOPENED]: { icon: RotateCcwIcon, tone: null },
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: {
    icon: FileCheckIcon,
    tone: null,
  },
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: {
    icon: TriangleAlertIcon,
    tone: "text-destructive",
  },
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: { icon: LaptopIcon, tone: null },
  [NOTIFICATION_KIND.DRAFT_KEPT]: { icon: FileCheckIcon, tone: null },
  [NOTIFICATION_KIND.ANNOUNCEMENT]: { icon: MegaphoneIcon, tone: null },
} as const satisfies Record<
  NotificationKind,
  { icon: LucideIcon; tone: string | null }
>;

/** The person behind a notification, for the kinds a person caused. */
const notificationActor = ({ kind, metadata }: Notification): string | null => {
  if (
    kind !== NOTIFICATION_KIND.MENTION &&
    kind !== NOTIFICATION_KIND.COMMENT &&
    kind !== NOTIFICATION_KIND.CHAT_COMMENT &&
    kind !== NOTIFICATION_KIND.CHAT_SHARED &&
    kind !== NOTIFICATION_KIND.TASK_ASSIGNED &&
    kind !== NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON &&
    kind !== NOTIFICATION_KIND.REQUEST_ACCEPTED &&
    kind !== NOTIFICATION_KIND.REQUEST_DECLINED &&
    kind !== NOTIFICATION_KIND.REQUEST_REOPENED &&
    kind !== NOTIFICATION_KIND.DRAFT_KEPT
  ) {
    return null;
  }
  const actorName = parameter(metadata, "actorName").trim();
  return actorName === "" ? null : actorName;
};

const NotificationAvatar = ({
  notification,
}: {
  notification: Notification;
}) => {
  const { icon: Icon, tone } =
    notification.kind === null
      ? { icon: BellIcon, tone: null }
      : NOTIFICATION_MARK[notification.kind];
  const actorName = notificationActor(notification);
  if (actorName === null) {
    return (
      <span
        aria-hidden
        className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-full"
      >
        <Icon className={cn("size-4", tone ?? "text-muted-foreground")} />
      </span>
    );
  }
  return (
    <span aria-hidden className="relative shrink-0">
      <UserIdentityAvatar className="text-2xs size-8" name={actorName} />
      <span className="bg-popover ring-popover absolute -end-1 -bottom-1 flex size-4 items-center justify-center rounded-full ring-2">
        <Icon className={cn("size-3", tone ?? "text-muted-foreground")} />
      </span>
    </span>
  );
};

type NotificationTarget =
  | {
      commentId: string | null;
      entityId: string;
      entityType: typeof NOTIFICATION_ENTITY_TYPE.CHAT_THREAD;
      workspaceId: string | null;
    }
  | { entityType: typeof NOTIFICATION_ENTITY_TYPE.SIGNAL }
  | {
      /** The comment to show, where a document was opened for one. */
      documentComment: Notification["documentComment"];
      entityId: string;
      entityType: Exclude<
        NotificationEntityType,
        | typeof NOTIFICATION_ENTITY_TYPE.CHAT_THREAD
        | typeof NOTIFICATION_ENTITY_TYPE.SIGNAL
      >;
      workspaceId: string;
    };

/**
 * The deep link this row can offer, or `null` when it cannot: an announcement
 * points at nothing, and what a pointer names may be deleted, alone or with
 * its matter. Every matter target route is
 * `/workspaces/$workspaceId/...`, so all three parts are required — a row
 * missing any of them renders as text rather than as a link that dead-ends.
 * A chat opens by its id alone, inside or outside a matter, and an item of the
 * Inbox opens there.
 */
const notificationTarget = ({
  commentId,
  documentComment,
  entityId,
  entityType,
  item,
  workspaceId,
}: Notification): NotificationTarget | null => {
  if (
    entityType === null ||
    entityId === null ||
    item.status === "unavailable"
  ) {
    return null;
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return { commentId, entityId, entityType, workspaceId };
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.SIGNAL) {
    return { entityType };
  }
  return workspaceId === null
    ? null
    : { documentComment, entityId, entityType, workspaceId };
};

// PopoverClose supplies button semantics for a custom trigger. Keep its Space
// handling and ref, but let the anchor expose its native role.
const TaskNotificationLink = ({
  role: _buttonRole,
  ...props
}: LinkComponentProps<
  "a",
  RegisteredRouter,
  string,
  "/workspaces/$workspaceId"
>) => <Link {...props} />;

type NotificationLinkProps = {
  children: ReactNode;
  className: string;
  /** The comment the row tells of; null opens the target itself. */
  commentId: string | null;
  onRead: () => void;
  target: NotificationTarget;
};

/**
 * An email that was not filed: the matter's correspondence lists it. Until the
 * matter's views are read, or where they cannot be, the matter itself opens.
 */
const UnfiledEmailLink = ({
  children,
  className,
  onRead,
  workspaceId,
}: Pick<NotificationLinkProps, "children" | "className" | "onRead"> & {
  workspaceId: string;
}) => {
  const navigate = useNavigate();
  const viewIdQuery = useQuery({
    ...viewsOptions(workspaceId),
    select: (views) =>
      correspondenceViewId(selectAvailableWorkspaceViews(views)),
  });
  const view = queryView(viewIdQuery);
  useQueryViewError(view, "UnfiledEmailLink:query");
  const viewId = view.type === "items" ? view.items : null;
  if (viewId === null) {
    return (
      <PopoverClose
        className="block w-full"
        onClick={() => {
          onRead();
          detached(
            navigate({
              to: "/workspaces/$workspaceId",
              params: { workspaceId },
            }),
            "notifications.open-unfiled-email",
          );
        }}
      >
        <span className={className}>{children}</span>
      </PopoverClose>
    );
  }
  return (
    <PopoverClose
      render={
        <Link
          className={className}
          hash={UNFILED_EMAILS_ANCHOR}
          onClick={onRead}
          params={{ viewId, workspaceId }}
          to="/workspaces/$workspaceId/$viewId"
        />
      }
    >
      {children}
    </PopoverClose>
  );
};

/** A notification without an available destination can still be marked read. */
const MarkReadButton = ({
  children,
  className,
  onRead,
}: Pick<NotificationLinkProps, "children" | "className" | "onRead">) => (
  <Button className="block w-full" onClick={onRead} variant="plain">
    <span className={className}>{children}</span>
  </Button>
);

/**
 * Where each entity type opens. The switch is exhaustive over
 * `NotificationEntityType`, so a pointer shape added on the backend fails to
 * compile here instead of rendering an unclickable row.
 *
 * `PopoverClose` closes the panel as it navigates: the reader lands on the
 * target rather than on the target behind an open panel. Marking the row read
 * rides the same click, so following a notification is one gesture.
 */
const NotificationLink = ({
  children,
  className,
  commentId,
  onRead,
  target,
}: NotificationLinkProps) => {
  const legalListsEnabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);
  const inboxEnabled = useInboxPreviewEnabled();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const router = useRouter();
  const markRead = (
    <MarkReadButton className={className} onRead={onRead}>
      {children}
    </MarkReadButton>
  );
  if (target.entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return (
      <PopoverClose
        render={
          <Link
            className={className}
            onClick={onRead}
            {...chatThreadRoute({
              commentId: target.commentId,
              threadId: target.entityId,
              workspaceId: target.workspaceId,
            })}
          />
        }
      >
        {children}
      </PopoverClose>
    );
  }
  if (target.entityType === NOTIFICATION_ENTITY_TYPE.SIGNAL) {
    if (!inboxEnabled) {
      return markRead;
    }
    return (
      <PopoverClose
        render={<Link className={className} onClick={onRead} to="/inbox" />}
      >
        {children}
      </PopoverClose>
    );
  }
  const { documentComment, entityId, entityType, workspaceId } = target;
  // The tree reveals the document first, so the inspector opens over its
  // matter, as a document found in search does.
  const openDocument = async () => {
    const outcome = await navigateToWorkspaceReveal({
      entityId,
      fallbackFolderId: null,
      navigate,
      queryClient,
      router,
      targetWorkspaceId: workspaceId,
    });
    if (outcome === "superseded") {
      return;
    }
    await openEntityInInspector({
      comment: documentComment ?? undefined,
      documentOnScreen: getCurrentWorkspaceDocument(router.state.matches),
      entityId,
      // The pointer carries no name; the tab takes the one the entity read
      // returns.
      label: "",
      workspaceId,
    });
  };
  switch (entityType) {
    case NOTIFICATION_ENTITY_TYPE.DOCUMENT:
      return (
        <PopoverClose
          className="block w-full"
          onClick={() => {
            onRead();
            detached(openDocument(), "notifications.open-document");
          }}
        >
          <span className={className}>{children}</span>
        </PopoverClose>
      );
    // A mention on a list item, whose own id addresses no route: Lists is the
    // surface the comment lives on.
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
      if (!legalListsEnabled) {
        return markRead;
      }
      return (
        <PopoverClose
          render={
            <Link
              className={className}
              onClick={onRead}
              params={{ workspaceId }}
              to="/workspaces/$workspaceId/lists"
            />
          }
        >
          {children}
        </PopoverClose>
      );
    case NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP:
      return (
        <UnfiledEmailLink
          className={className}
          onRead={onRead}
          workspaceId={workspaceId}
        >
          {children}
        </UnfiledEmailLink>
      );
    // Its document may be gone, so it opens in the matter's list of drafts.
    case NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT:
      return (
        <PopoverClose
          render={
            <Link
              className={className}
              onClick={onRead}
              params={{ workspaceId }}
              to="/workspaces/$workspaceId/saved-drafts"
            />
          }
        >
          {children}
        </PopoverClose>
      );
    case NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT:
      return (
        <PopoverClose
          render={
            <Link
              className={className}
              onClick={onRead}
              params={{ exportId: entityId, workspaceId }}
              to="/workspaces/$workspaceId/reports/$exportId"
            />
          }
        >
          {children}
        </PopoverClose>
      );
    // A task opens in the inspector over its matter, as it does from the agenda.
    case NOTIFICATION_ENTITY_TYPE.TASK: {
      const task = { workspaceId, taskId: entityId, commentId };
      const location = taskLink(task, () => {
        openTaskTarget(task);
        detached(
          navigate({
            to: "/workspaces/$workspaceId",
            params: { workspaceId },
          }),
          "notifications.open-task",
        );
      });
      return (
        <PopoverClose
          nativeButton={false}
          render={
            <TaskNotificationLink
              className={className}
              {...location}
              onClick={(event) => {
                if (!event.defaultPrevented) {
                  onRead();
                  location.onClick(event);
                }
              }}
              onAuxClick={(event) => {
                if (event.button === 1 && !event.defaultPrevented) {
                  onRead();
                }
              }}
            />
          }
        >
          {children}
        </PopoverClose>
      );
    }
    default:
      entityType satisfies never;
      return panic(`Unhandled entity type: ${String(entityType)}`);
  }
};

/**
 * Kind to message. Total over `NotificationKind`, so a kind added on the
 * backend fails to compile here rather than rendering a raw enum value; and
 * every key is a literal, so the i18n extractor sees all of them.
 *
 * The message's ICU parameters are exactly the fields the kind's metadata
 * carries — that pairing is fixed in `@stll/api-contract/notifications`, so a
 * producer cannot send a parameter this message does not render.
 */
const NOTIFICATION_MESSAGE_KEY = {
  [NOTIFICATION_KIND.MENTION]: "notifications.kind.mention",
  [NOTIFICATION_KIND.COMMENT]: "notifications.kind.comment",
  [NOTIFICATION_KIND.CHAT_COMMENT]: "notifications.kind.chatComment",
  [NOTIFICATION_KIND.CHAT_SHARED]: "notifications.kind.chatShared",
  [NOTIFICATION_KIND.TASK_ASSIGNED]: "notifications.kind.taskAssigned",
  [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON]:
    "notifications.kind.inboxItemPassedOn",
  [NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED]:
    "notifications.kind.inboundEmailRefused",
  [NOTIFICATION_KIND.REQUEST_ACCEPTED]: "notifications.kind.requestAccepted",
  [NOTIFICATION_KIND.REQUEST_DECLINED]: "notifications.kind.requestDeclined",
  [NOTIFICATION_KIND.REQUEST_REOPENED]: "notifications.kind.requestReopened",
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]:
    "notifications.kind.reportExportSucceeded",
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]:
    "notifications.kind.reportExportFailed",
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]:
    "notifications.kind.localRunLimitReset",
  [NOTIFICATION_KIND.DRAFT_KEPT]: "notifications.kind.draftKept",
  [NOTIFICATION_KIND.ANNOUNCEMENT]: "notifications.kind.announcement",
} as const satisfies Record<NotificationKind, TranslationKey>;

/**
 * The stored metadata reaches the client as a plain string map: the wire type
 * cannot carry the per-kind shape the producer wrote against. Read each
 * parameter by the name its message uses and coerce, so a row written by an
 * older or newer server renders a slightly emptier sentence instead of
 * throwing in the header.
 */
const parameter = (
  metadata: Notification["metadata"],
  name: string,
): string => {
  const value = metadata[name];
  return value === undefined ? "" : String(value);
};

/**
 * Render one notification. The switch is exhaustive over `NotificationKind`,
 * and every branch takes its key from the map above, so a new kind fails to
 * compile here as well as there.
 */
// A component rather than a helper taking `t`: annotating a parameter as
// `ReturnType<typeof useTranslations>` re-instantiates the whole message-tree
// generic per call and exceeds TypeScript's instantiation depth; the hook's
// inferred `t` does not. Parameterised branches pass literal keys for the
// same reason; NOTIFICATION_MESSAGE_KEY stays the totality gate.
// The return type is annotated, not inferred: React 19's `ReactNode` admits a
// promise, so `t.rich`'s inferred return reads as a maybe-async function.
const NotificationMessage = ({
  notification: { kind, metadata },
}: {
  notification: Notification;
}): ReactNode => {
  const t = useTranslations();
  const format = useFormatter();
  // Every dynamic fragment below is somebody's name or an operator's title:
  // user-authored text of unknown direction dropped into a sentence whose
  // direction comes from the UI locale. Without the isolate, a Latin name
  // inside an Arabic sentence drags neighbouring punctuation across it. `bdi`
  // is the tag the message declares; `BidiText` renders it.
  // Names carry the row's weight; the verbs around them stay regular.
  const bdi = (chunks: ReactNode) => (
    <BidiText className="font-medium">{chunks}</BidiText>
  );
  switch (kind) {
    case null:
      return t("notifications.cannotOpen");
    case NOTIFICATION_KIND.MENTION:
      return t.rich("notifications.kind.mention", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.COMMENT:
      return t.rich("notifications.kind.comment", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.CHAT_COMMENT:
      return t.rich("notifications.kind.chatComment", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.CHAT_SHARED:
      return t.rich("notifications.kind.chatShared", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.TASK_ASSIGNED:
      return t.rich("notifications.kind.taskAssigned", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON:
      return t.rich("notifications.kind.inboxItemPassedOn", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED:
      return t.rich("notifications.kind.inboundEmailRefused", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_ACCEPTED:
      return t.rich("notifications.kind.requestAccepted", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_DECLINED:
      return t.rich("notifications.kind.requestDeclined", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_REOPENED:
      return t.rich("notifications.kind.requestReopened", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED:
      return t(
        NOTIFICATION_MESSAGE_KEY[NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED],
      );
    case NOTIFICATION_KIND.REPORT_EXPORT_FAILED:
      return t(
        NOTIFICATION_MESSAGE_KEY[NOTIFICATION_KIND.REPORT_EXPORT_FAILED],
      );
    case NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET:
      return t(
        NOTIFICATION_MESSAGE_KEY[NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET],
      );
    case NOTIFICATION_KIND.DRAFT_KEPT:
      return t.rich("notifications.kind.draftKept", {
        actorName: parameter(metadata, "actorName"),
        bdi,
        keptUntil: format.dateTime(new Date(metadata["keptUntil"] ?? ""), {
          dateStyle: "medium",
        }),
      });
    case NOTIFICATION_KIND.ANNOUNCEMENT:
      return t.rich("notifications.kind.announcement", {
        bdi,
        title: parameter(metadata, "title"),
      });
    default:
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
  }
};
