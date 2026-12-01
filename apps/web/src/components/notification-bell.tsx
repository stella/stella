import { useState } from "react";
import type { ReactNode } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import type {
  NotificationEntityType,
  NotificationKind,
} from "@stll/api-contract/notifications";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import {
  AtSignIcon,
  BellIcon,
  CheckCheckIcon,
  CircleAlertIcon,
  FileCheckIcon,
  LaptopIcon,
  MegaphoneIcon,
  SquareCheckIcon,
  TriangleAlertIcon,
  WorkflowIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { Separator } from "@stll/ui/separator";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { cn } from "@stll/ui/utils";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { MatterRefLink } from "@/components/matter-ref-link";
import { UserIdentityAvatar } from "@/components/user-avatar";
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
} from "@/lib/notification-queries";
import type { Notification } from "@/lib/notification-queries";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { toSafeId } from "@/lib/safe-id";
import { useUnreadFaviconDot } from "@/lib/unread-favicon-dot";

/**
 * Unread awareness for the signed-in person: mentions, task assignments,
 * finished exports, flow-run outcomes and announcements, read or unread and
 * nothing else.
 * Deliberately not a work surface — anything with a deadline or an owner
 * belongs to My Work, not here.
 */
export const NotificationBell = () => {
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
  const unreadCount = data?.pages.at(0)?.unreadCount ?? 0;
  const items = data ? data.pages.flatMap((page) => page.items) : [];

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
      <PopoverTrigger
        render={
          <Button
            aria-label={
              unreadCount > 0
                ? t("notifications.unreadLabel", { count: unreadCount })
                : t("notifications.title")
            }
            className="relative"
            size="icon-sm"
            title={t("notifications.title")}
            variant="ghost"
          />
        }
      >
        <BellIcon className="size-4" />
        {unreadCount > 0 && (
          <span
            aria-hidden
            className="bg-primary absolute end-1 top-1 size-1.5 rounded-full"
          />
        )}
      </PopoverTrigger>
      <NotificationPanel
        isFetchingOlder={isFetchingNextPage}
        hasOlder={hasNextPage}
        items={items}
        listError={listError}
        onLoadOlder={() => {
          detached(fetchNextPage(), "notification-bell.next-page");
        }}
        onMarkAllRead={() => {
          detached(markAllRead(), "notification-bell.mark-all-read");
        }}
        onRead={(notification) => {
          detached(markRead(notification), "notification-bell.mark-read");
        }}
        onRetry={() => {
          detached(refetch(), "notification-bell.retry");
        }}
        unreadCount={unreadCount}
      />
    </Popover>
  );
};

type NotificationFilter = "all" | "unread";

type NotificationPanelProps = {
  hasOlder: boolean;
  isFetchingOlder: boolean;
  items: Notification[];
  listError: Error | null;
  onLoadOlder: () => void;
  onMarkAllRead: () => void;
  onRead: (notification: Notification) => void;
  onRetry: () => void;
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
  onRead,
  onRetry,
  unreadCount,
}: NotificationPanelProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [filter, setFilter] = useState<NotificationFilter>("all");
  // Unread filters the history this client holds; "Load older" stays below it,
  // so an unread row on a page not yet loaded is one click away rather than
  // hidden behind an empty state.
  const visibleItems =
    filter === "unread"
      ? items.filter((notification) => notification.readAt === null)
      : items;

  return (
    <PopoverPopup align="end" className="w-96" padding="none" side="bottom">
      <div className="flex flex-col gap-3 px-4 pt-3.5 pb-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-base font-semibold">
            {t("notifications.title")}
          </span>
          {unreadCount > 0 && (
            <Button
              aria-label={t("notifications.markAllRead")}
              className="-me-1.5"
              onClick={onMarkAllRead}
              size="icon-sm"
              title={t("notifications.markAllRead")}
              variant="ghost"
            >
              <CheckCheckIcon className="size-4" />
            </Button>
          )}
        </div>
        <Tabs
          onValueChange={(value: NotificationFilter) => {
            setFilter(value);
          }}
          value={filter}
        >
          <TabsList>
            <TabsTab value="all">{t("common.all")}</TabsTab>
            <TabsTab value="unread">
              {t("common.unread")}
              {unreadCount > 0 && (
                <span className="text-muted-foreground tabular-nums">
                  {format.number(unreadCount)}
                </span>
              )}
            </TabsTab>
          </TabsList>
        </Tabs>
      </div>
      <Separator />
      <div className="max-h-[min(32rem,70dvh)] overflow-y-auto py-1.5">
        <NotificationPanelBody
          filter={filter}
          hasOlder={hasOlder}
          items={visibleItems}
          listError={listError}
          onRead={onRead}
          onRetry={onRetry}
        />
        {hasOlder && (
          <div className="px-3 py-1.5">
            <Button
              className="w-full"
              disabled={isFetchingOlder}
              disabledReason={t("caseLaw.loadingMore")}
              onClick={onLoadOlder}
              size="sm"
              variant="ghost"
            >
              {t("notifications.loadOlder")}
            </Button>
          </div>
        )}
      </div>
    </PopoverPopup>
  );
};

type NotificationPanelBodyProps = {
  filter: NotificationFilter;
  hasOlder: boolean;
  items: Notification[];
  listError: Error | null;
  onRead: (notification: Notification) => void;
  onRetry: () => void;
};

/**
 * The panel's three states, kept apart on purpose. A failed read renders as a
 * failure with a way out, never as the "you are all caught up" copy: the
 * reader would otherwise be told there is nothing waiting when the truth is
 * that nobody could look.
 */
const NotificationPanelBody = ({
  filter,
  hasOlder,
  items,
  listError,
  onRead,
  onRetry,
}: NotificationPanelBodyProps) => {
  const t = useTranslations();

  if (listError !== null) {
    return (
      <div className="text-muted-foreground flex flex-col items-center gap-3 px-3 py-6 text-center text-sm">
        <p>{userErrorFromThrown(listError, t("common.unexpectedError"))}</p>
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  if (items.length === 0) {
    // With older pages still unloaded, "Load older" below is the next step and
    // an empty-state line would claim more than this client knows.
    if (hasOlder) {
      return null;
    }
    return (
      <p className="text-muted-foreground px-4 py-8 text-center text-sm">
        {filter === "unread"
          ? t("notifications.emptyUnread")
          : t("notifications.empty")}
      </p>
    );
  }

  return (
    <ul className="flex flex-col">
      {items.map((notification) => (
        <NotificationRow
          key={notification.id}
          notification={notification}
          onRead={() => {
            onRead(notification);
          }}
        />
      ))}
    </ul>
  );
};

type NotificationRowProps = {
  notification: Notification;
  onRead: () => void;
};

const NotificationRow = ({ notification, onRead }: NotificationRowProps) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  const unread = notification.readAt === null;
  const rowClassName =
    "hover:bg-muted focus-visible:ring-ring mx-1.5 flex items-start gap-3 rounded-lg px-2.5 py-2.5 text-start text-sm outline-none focus-visible:ring-2";
  const body = (
    <>
      <NotificationAvatar notification={notification} />
      <span
        className={cn(
          "min-w-0 flex-1 leading-snug",
          unread ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <NotificationMessage notification={notification} />
      </span>
      <span className="flex shrink-0 items-center gap-2 pt-px">
        <time
          className="text-muted-foreground text-xs tabular-nums"
          dateTime={notification.createdAt}
        >
          {relativeTime(notification.createdAt)}
        </time>
        <span
          aria-label={unread ? t("common.unread") : undefined}
          className={cn(
            "size-2 rounded-full",
            unread ? "bg-primary" : "bg-transparent",
          )}
          role={unread ? "img" : undefined}
        />
      </span>
    </>
  );
  const target = notificationTarget(notification);

  return (
    <li className="flex flex-col">
      {target === null ? (
        <Button className="block w-full" onClick={onRead} variant="plain">
          <span className={rowClassName}>{body}</span>
        </Button>
      ) : (
        <NotificationLink
          className={rowClassName}
          onRead={onRead}
          target={target}
        >
          {body}
        </NotificationLink>
      )}
    </li>
  );
};

/**
 * Each kind's mark. A person's own action shows the person (their initials)
 * with the kind as a small badge on the avatar; what the system reports shows
 * the kind alone. Total over `NotificationKind`, so a new kind picks a mark.
 */
const NOTIFICATION_MARK = {
  [NOTIFICATION_KIND.MENTION]: { icon: AtSignIcon, tone: null },
  [NOTIFICATION_KIND.TASK_ASSIGNED]: { icon: SquareCheckIcon, tone: null },
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]: {
    icon: FileCheckIcon,
    tone: null,
  },
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]: {
    icon: TriangleAlertIcon,
    tone: "text-destructive",
  },
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: { icon: WorkflowIcon, tone: null },
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: {
    icon: TriangleAlertIcon,
    tone: "text-destructive",
  },
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]: {
    icon: CircleAlertIcon,
    tone: "text-warning-foreground",
  },
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]: { icon: LaptopIcon, tone: null },
  [NOTIFICATION_KIND.ANNOUNCEMENT]: { icon: MegaphoneIcon, tone: null },
} as const satisfies Record<
  NotificationKind,
  { icon: LucideIcon; tone: string | null }
>;

/** The person behind a notification, for the kinds a person caused. */
const notificationActor = ({ kind, metadata }: Notification): string | null => {
  if (
    kind !== NOTIFICATION_KIND.MENTION &&
    kind !== NOTIFICATION_KIND.TASK_ASSIGNED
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
  const { icon: Icon, tone } = NOTIFICATION_MARK[notification.kind];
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
      entityId: string;
      entityType: typeof NOTIFICATION_ENTITY_TYPE.CHAT_THREAD;
      workspaceId: string | null;
    }
  | {
      entityId: string;
      entityType: Exclude<
        NotificationEntityType,
        typeof NOTIFICATION_ENTITY_TYPE.CHAT_THREAD
      >;
      workspaceId: string;
    };

/**
 * The deep link this row can offer, or `null` when it cannot: an announcement
 * points at nothing, and a pointer whose matter has been deleted keeps its
 * message but loses its workspace. Every matter target route is
 * `/workspaces/$workspaceId/...`, so all three parts are required — a row
 * missing any of them renders as text rather than as a link that dead-ends.
 * A chat opens by its id alone, inside or outside a matter.
 */
const notificationTarget = ({
  entityId,
  entityType,
  workspaceId,
}: Notification): NotificationTarget | null => {
  if (entityType === null || entityId === null) {
    return null;
  }
  if (entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return { entityId, entityType, workspaceId };
  }
  return workspaceId === null ? null : { entityId, entityType, workspaceId };
};

type NotificationLinkProps = {
  children: ReactNode;
  className: string;
  onRead: () => void;
  target: NotificationTarget;
};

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
  onRead,
  target,
}: NotificationLinkProps) => {
  const legalListsEnabled = useCallerFeatureEnabled(CALLER_FEATURE.legalLists);
  const openTask = useInspectorTabsStore((state) => state.openTask);
  if (target.entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD) {
    return (
      <PopoverClose
        render={
          <Link
            className={className}
            onClick={onRead}
            {...chatThreadRoute({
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
  const { entityId, entityType, workspaceId } = target;
  switch (entityType) {
    // Today's only producer is a mention on a list item, and the item's own
    // id addresses no route: Lists is the surface the comment lives on.
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
      if (!legalListsEnabled) {
        return <span className={className}>{children}</span>;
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
    // A task has no route of its own: the link opens its matter, and the task
    // opens in the inspector over it, the way the matter's own agenda opens one.
    case NOTIFICATION_ENTITY_TYPE.TASK:
      return (
        <PopoverClose
          render={
            <MatterRefLink
              className={className}
              onClick={() => {
                onRead();
                openTask({ taskId: entityId, workspaceId });
              }}
              workspaceId={workspaceId}
            >
              {children}
            </MatterRefLink>
          }
        >
          {children}
        </PopoverClose>
      );
    case NOTIFICATION_ENTITY_TYPE.FLOW_RUN:
      return (
        <PopoverClose
          render={
            <Link
              className={className}
              onClick={onRead}
              params={{ workspaceId }}
              search={{ run: entityId }}
              to="/workspaces/$workspaceId/workflows"
            />
          }
        >
          {children}
        </PopoverClose>
      );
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
  [NOTIFICATION_KIND.TASK_ASSIGNED]: "notifications.kind.taskAssigned",
  [NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED]:
    "notifications.kind.reportExportSucceeded",
  [NOTIFICATION_KIND.REPORT_EXPORT_FAILED]:
    "notifications.kind.reportExportFailed",
  [NOTIFICATION_KIND.FLOW_RUN_COMPLETED]: "notifications.kind.flowRunCompleted",
  [NOTIFICATION_KIND.FLOW_RUN_FAILED]: "notifications.kind.flowRunFailed",
  [NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL]:
    "notifications.kind.flowRunAwaitingApproval",
  [NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET]:
    "notifications.kind.localRunLimitReset",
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
  // Every dynamic fragment below is somebody's name, a flow's name, or an
  // operator's title: user-authored text of unknown direction dropped into a
  // sentence whose direction comes from the UI locale. Without the isolate,
  // a Latin name inside an Arabic sentence drags neighbouring punctuation
  // across it. `bdi` is the tag the message declares; `BidiText` renders it.
  // Names carry the row's weight; the verbs around them stay regular.
  const bdi = (chunks: ReactNode) => (
    <BidiText className="font-medium">{chunks}</BidiText>
  );
  switch (kind) {
    case NOTIFICATION_KIND.MENTION:
      return t.rich("notifications.kind.mention", {
        actorName: parameter(metadata, "actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.TASK_ASSIGNED:
      return t.rich("notifications.kind.taskAssigned", {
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
    case NOTIFICATION_KIND.FLOW_RUN_COMPLETED:
      return t.rich("notifications.kind.flowRunCompleted", {
        bdi,
        flowName: parameter(metadata, "flowName"),
      });
    case NOTIFICATION_KIND.FLOW_RUN_FAILED:
      return t.rich("notifications.kind.flowRunFailed", {
        bdi,
        flowName: parameter(metadata, "flowName"),
      });
    case NOTIFICATION_KIND.FLOW_RUN_AWAITING_APPROVAL:
      return t.rich("notifications.kind.flowRunAwaitingApproval", {
        bdi,
        flowName: parameter(metadata, "flowName"),
      });
    case NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET:
      return t(
        NOTIFICATION_MESSAGE_KEY[NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET],
      );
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
