import { use, useState, useTransition } from "react";
import type { ReactNode } from "react";

import { panic, Result } from "better-result";
import { useRouter } from "expo-router";
import { FlatList, RefreshControl, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_MUTE_STATE,
} from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import {
  LIST_ITEM_MEDIA_SIZE,
  ListItem,
  ListItemContent,
  ListItemMedia,
  listPlace,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { Text } from "@stll/ui/text";

import { EmptyCard } from "@/components/empty-state-screen";
import { LoadFailedCard } from "@/components/load-failure";
import { PushOffer } from "@/components/push-offer";
import { PagingFooter } from "@/components/retry-button";
import type { PagingState } from "@/components/retry-button";
import { listContentStyle } from "@/components/screen-content";
import { useSettleNotificationRead } from "@/components/settle-notification-read";
import { useTaskMute } from "@/components/task-mute";
import { UserAvatar } from "@/components/user-avatar";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { BellIcon, BellOffIcon } from "@/icons.gen";
import { getPhonePush } from "@/native/push-device";
import type { Load } from "@/state/api-request";
import {
  appendNotifications,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/state/notifications";
import type {
  NotificationsPage,
  NotificationSummary,
} from "@/state/notifications";
import { routeForNotification } from "@/state/push-route";
import { useAppColors, useUiColors } from "@/theme";

export type NotificationsLoad = Load<NotificationsPage>;

/** The rows one load has shown so far, and where it continues. */
type Timeline = {
  readonly loadedAt: number;
  readonly items: readonly NotificationSummary[];
  readonly more: PagingState;
  readonly nextCursor: string | null;
};

/** The first page, or why it could not load, with pull to refresh either way. */
export const LoadedNotifications = ({
  load,
  onReload,
  refreshing,
  source,
}: {
  load: Promise<NotificationsLoad>;
  onReload: () => void;
  refreshing: boolean;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("notifications");
  const errors = useTranslations("errors");
  const colors = useAppColors();
  const { end } = useSession();
  const settle = useSettleNotificationRead();
  const { loadedAt, result } = use(load);
  const firstPage = Result.isOk(result) ? result.value : undefined;
  // The pages read past the first belong to its load, as in the chats list.
  const [paged, setPaged] = useState<Timeline | null>(null);
  const [markingAll, startMarkingAll] = useTransition();

  // The session provider is already returning to sign-in.
  if (Result.isError(result) && result.error._tag === "SignedOutError") {
    return null;
  }

  const timeline: Timeline =
    paged?.loadedAt === loadedAt
      ? paged
      : {
          items: firstPage?.items ?? [],
          loadedAt,
          more: "idle",
          nextCursor: firstPage?.nextCursor ?? null,
        };
  const update = (change: (current: Timeline) => Timeline) => {
    setPaged((current) => {
      if (current !== null && current.loadedAt > loadedAt) {
        return current;
      }
      return change(current?.loadedAt === loadedAt ? current : timeline);
    });
  };

  const loadMore = async () => {
    const { more, nextCursor } = timeline;
    if (nextCursor === null || more === "loading") {
      return;
    }
    update((current) => ({ ...current, more: "loading" }));
    const next = await listNotifications({ cursor: nextCursor, fetch, source });
    if (Result.isOk(next)) {
      update((current) => ({
        items: appendNotifications(current.items, next.value.items),
        loadedAt: current.loadedAt,
        more: "idle",
        nextCursor: next.value.nextCursor,
      }));
      return;
    }
    if (next.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    update((current) => ({ ...current, more: "failed" }));
  };

  return (
    <FlatList
      contentContainerStyle={listContentStyle(timeline.items.length === 0)}
      contentInsetAdjustmentBehavior="automatic"
      data={timeline.items}
      keyExtractor={(notification) => notification.id}
      ListEmptyComponent={
        Result.isOk(result) ? (
          <EmptyCard title={t("empty")} />
        ) : (
          <LoadFailedCard
            error={result.error}
            onRetry={onReload}
            retryLabel={errors("reload")}
            title={t("loadFailed")}
          />
        )
      }
      ListFooterComponent={
        <PagingFooter
          label={errors("reload")}
          onRetry={() => {
            void loadMore();
          }}
          state={timeline.more}
        />
      }
      ListHeaderComponent={
        <>
          <PushOffer phonePush={getPhonePush()} />
          {firstPage === undefined || firstPage.unreadCount === 0 ? null : (
            <Button
              className="self-end"
              disabled={markingAll}
              loading={markingAll}
              onPress={() => {
                startMarkingAll(async () => {
                  await settle(
                    source,
                    markAllNotificationsRead({ fetch, source }),
                  );
                });
              }}
              size="sm"
              variant="ghost"
            >
              {t("markAllRead")}
            </Button>
          )}
        </>
      }
      onEndReached={() => {
        void loadMore();
      }}
      onEndReachedThreshold={0.5}
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
      renderItem={({ index, item }) => (
        <NotificationRow
          loadedAt={loadedAt}
          notification={item}
          onRead={() => {
            void settle(
              source,
              markNotificationRead({ fetch, notificationId: item.id, source }),
            );
          }}
          place={listPlace(index, timeline.items.length)}
          source={source}
        />
      )}
    />
  );
};

/**
 * One item with its newest news, as the web's bell shows it: the item's name
 * leads and the news stands under it. An item without a name of its own is
 * its news alone, and one that cannot be opened any more says so.
 */
const NotificationRow = ({
  loadedAt,
  notification,
  onRead,
  place,
  source,
}: {
  loadedAt: number;
  notification: NotificationSummary;
  onRead: () => void;
  place: ListPlace;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("notifications");
  const chat = useTranslations("chat");
  const mute = useTranslations("notifications.mute");
  const format = useFormatter();
  const ui = useUiColors();
  const router = useRouter();
  const { failure, saving, setMuteState } = useTaskMute({ source });
  const { item, unreadEventCount } = notification;
  const unread = notification.readAt === null;
  const mutable = canMute(notification);
  const unavailable = item.status === "unavailable";
  const href = routeForNotification(notification);
  const name = item.status === "available" ? item.name : null;
  // Under a name the news is a quiet line; without one it is the row's title.
  const news = useNotificationMessage(
    notification,
    name === null ? "rowTitle" : "caption",
  );
  const message = unavailable ? t("cannotOpen") : news;
  const detail = name === null ? null : message;
  const actor = notification.metadata["actorName"];
  const day = { day: "numeric", month: "short", year: "numeric" } as const;
  const at = new Date(notification.createdAt);
  const when = format.dateTime(
    at,
    format.dateTime(at, day) === format.dateTime(new Date(loadedAt), day)
      ? { hour: "numeric", minute: "2-digit" }
      : { day: "numeric", month: "short" },
  );

  return (
    <ListSurface place={place}>
      <View>
        <ListItem
          accessibilityValue={unread ? { text: chat("unread") } : undefined}
          disabled={href === null && !unread}
          media={
            typeof actor === "string" ? (
              <UserAvatar
                size={LIST_ITEM_MEDIA_SIZE}
                user={{ email: null, image: null, name: actor }}
              />
            ) : (
              <ListItemMedia>
                <BellIcon color={ui.mutedForeground} size={16} />
              </ListItemMedia>
            )
          }
          onPress={() => {
            if (unread) {
              onRead();
            }
            if (href !== null) {
              router.push(href);
            }
          }}
        >
          <ListItemContent
            title={
              <Text numberOfLines={name === null ? 3 : 2} variant="rowTitle">
                {name ?? message ?? t("title")}
              </Text>
            }
            trailing={when}
            unread={unread}
          >
            {/* The switch stands at the end of the last line, under the
                time, so a row that has one keeps a line free for it. */}
            {detail !== null || mutable || unreadEventCount > 1 ? (
              <View className={mutable ? "min-h-5 gap-0.5 pe-7" : "gap-0.5"}>
                {detail === null ? null : (
                  <Text variant="caption">{detail}</Text>
                )}
                {unreadEventCount > 1 ? (
                  <Text variant="caption">
                    {t("newCount", { count: unreadEventCount })}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </ListItemContent>
        </ListItem>
        {/* As high as the space under the time, so a press on the time is the
            row's. It stays a view of its own on Android: while the switch
            saves and answers nothing, it keeps presses from the row below. */}
        <View
          className="absolute end-0.5 bottom-0 h-8.5 justify-end overflow-hidden"
          collapsable={false}
        >
          <NotificationMute
            notification={notification}
            onMute={setMuteState}
            saving={saving}
          />
        </View>
      </View>
      <WriteFailureNotice failure={failure} message={mute("failed")} />
    </ListSurface>
  );
};

const canMute = ({ entityId, muteState, workspaceId }: NotificationSummary) =>
  muteState !== null && entityId !== null && workspaceId !== null;

/** A row's switch; nothing where the item cannot be muted. */
const NotificationMute = ({
  notification: { entityId, muteState, workspaceId },
  onMute,
  saving,
}: {
  notification: NotificationSummary;
  onMute: ReturnType<typeof useTaskMute>["setMuteState"];
  saving: boolean;
}) => {
  const t = useTranslations("notifications.mute");
  const ui = useUiColors();
  if (muteState === null || entityId === null || workspaceId === null) {
    return null;
  }
  const muted = muteState === NOTIFICATION_MUTE_STATE.muted;
  const Icon = muted ? BellOffIcon : BellIcon;
  return (
    <Button
      accessibilityLabel={muted ? t("unmute") : t("mute")}
      disabled={saving}
      loading={saving}
      onPress={() => {
        onMute(
          { matterId: workspaceId, taskId: entityId },
          muted
            ? NOTIFICATION_MUTE_STATE.unmuted
            : NOTIFICATION_MUTE_STATE.muted,
        );
      }}
      size="icon"
      variant="ghost"
    >
      <Icon color={ui.mutedForeground} size={16} />
    </Button>
  );
};

const KEPT_UNTIL_FORMAT = { dateStyle: "medium" } as const;

/** What the news says, in the words of the web's bell; null for a kind this build does not know. */
const useNotificationMessage = (
  { kind, metadata }: NotificationSummary,
  /** The text the news stands in, whose size a name in it keeps. */
  variant: "caption" | "rowTitle",
): ReactNode => {
  const t = useTranslations("notifications.kind");
  const format = useFormatter();
  // Somebody's name in a sentence of the reader's language:
  // isolated, so its direction does not move the words around it.
  const parameter = (key: string) => isolatedText(String(metadata[key] ?? ""));
  const bdi = (chunks: ReactNode) => (
    <Text className="font-medium" variant={variant}>
      {chunks}
    </Text>
  );
  switch (kind) {
    case null:
      return null;
    case NOTIFICATION_KIND.MENTION:
      return t.rich("mention", { actorName: parameter("actorName"), bdi });
    case NOTIFICATION_KIND.COMMENT:
      return t.rich("comment", { actorName: parameter("actorName"), bdi });
    case NOTIFICATION_KIND.CHAT_COMMENT:
      return t.rich("chatComment", { actorName: parameter("actorName"), bdi });
    case NOTIFICATION_KIND.CHAT_SHARED:
      return t.rich("chatShared", { actorName: parameter("actorName"), bdi });
    case NOTIFICATION_KIND.TASK_ASSIGNED:
      return t.rich("taskAssigned", { actorName: parameter("actorName"), bdi });
    case NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON:
      return t.rich("inboxItemPassedOn", {
        actorName: parameter("actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED:
      return t.rich("inboundEmailRefused", {
        actorName: parameter("actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_ACCEPTED:
      return t.rich("requestAccepted", {
        actorName: parameter("actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_DECLINED:
      return t.rich("requestDeclined", {
        actorName: parameter("actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REQUEST_REOPENED:
      return t.rich("requestReopened", {
        actorName: parameter("actorName"),
        bdi,
      });
    case NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED:
      return t("reportExportSucceeded");
    case NOTIFICATION_KIND.REPORT_EXPORT_FAILED:
      return t("reportExportFailed");
    case NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET:
      return t("localRunLimitReset");
    case NOTIFICATION_KIND.DRAFT_KEPT:
      return t.rich("draftKept", {
        actorName: parameter("actorName"),
        bdi,
        keptUntil: format.dateTime(
          new Date(metadata["keptUntil"] ?? ""),
          KEPT_UNTIL_FORMAT,
        ),
      });
    case NOTIFICATION_KIND.ANNOUNCEMENT:
      return t.rich("announcement", { bdi, title: parameter("title") });
    default:
      kind satisfies never;
      return panic("Unknown notification kind");
  }
};
