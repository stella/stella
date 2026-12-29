import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  NOTIFICATION_CHANNEL,
  NOTIFICATION_CHANNELS,
} from "@stll/api-contract/notification-preferences";
import type {
  NotificationChannel,
  NotificationChannelSet,
  NotificationPreferencesResponse,
} from "@stll/api-contract/notification-preferences";
import {
  listedNotificationKinds,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import type { NotificationKind } from "@stll/api-contract/notifications";
import { GridRow, RowsGrid, RowsSection } from "@stll/ui/rows";
import type { RowsGridColumn } from "@stll/ui/rows";

import { useInboxPreviewEnabled } from "@/hooks/use-inbox-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  NOTIFICATION_CHANNEL_LABELS,
  NOTIFICATION_KIND_LABELS,
} from "@/lib/notifications/notification-kind-labels.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { NotificationsPageShell } from "@/routes/_protected.settings/-account.notifications.pending";
import { ChatNotificationsRow } from "@/routes/_protected.settings/-components/account/chat-notifications-row";
import {
  notificationPreferencesOptions,
  saveNotificationPreference,
} from "@/routes/_protected.settings/-queries/notification-preferences";

const usePreferencesQuery = () => {
  const user = useAuthenticatedUser();
  return notificationPreferencesOptions({
    organizationId: user.activeOrganizationId,
    userId: user.id,
  });
};

/** One kind of notification, with a box per channel. */
const KindRow = ({
  channels,
  kind,
}: {
  channels: NotificationChannelSet;
  kind: NotificationKind;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const options = usePreferencesQuery();
  const savePreference = resourceMutation({
    mutation: "saveNotificationPreference",
    queryClient,
    scope: { type: "organization" },
    mutationFn: saveNotificationPreference,
  });
  const save = useMutation({
    mutationFn: savePreference,
    // Take only the saved box from the answer: boxes save independently,
    // and an answer that arrives late must not undo a newer change.
    onSuccess: ({ preferences }, { channel }) => {
      queryClient.setQueryData(options.queryKey, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              preferences: {
                ...current.preferences,
                [kind]: {
                  ...current.preferences[kind],
                  [channel]: preferences[kind][channel],
                },
              },
            },
      );
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const pending = save.isPending ? save.variables : undefined;
  return (
    <GridRow
      checked={NOTIFICATION_CHANNELS.map((channel) =>
        pending?.channel === channel ? pending.enabled : channels[channel],
      )}
      description={
        kind === NOTIFICATION_KIND.TASK_ASSIGNED ||
        kind === NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON
          ? undefined
          : t(NOTIFICATION_KIND_LABELS[kind].description)
      }
      onChange={(column, enabled) => {
        const channel =
          NOTIFICATION_CHANNELS[column] ??
          panic("A notification box names a channel");
        save.mutate({ kind, channel, enabled });
      }}
      state={save.isPending ? { type: "pending" } : { type: "ready" }}
      title={t(NOTIFICATION_KIND_LABELS[kind].title)}
    />
  );
};

const ChannelGrid = ({
  preferences,
  pushDeviceRegistered,
}: NotificationPreferencesResponse) => {
  const t = useTranslations();
  const column = (channel: NotificationChannel): RowsGridColumn => ({
    label: t(NOTIFICATION_CHANNEL_LABELS[channel]),
    disabledReason:
      channel === NOTIFICATION_CHANNEL.PUSH && !pushDeviceRegistered
        ? t("notifications.preferences.pushUnavailable")
        : undefined,
  });
  const [inApp, push, email] = NOTIFICATION_CHANNELS;
  const inbox = useInboxPreviewEnabled();
  return (
    <RowsGrid columns={[column(inApp), column(push), column(email)]}>
      {listedNotificationKinds({ inbox }).map((kind) => (
        <KindRow channels={preferences[kind]} key={kind} kind={kind} />
      ))}
    </RowsGrid>
  );
};

/** Settings › Account › Notifications. */
export function NotificationsPage() {
  const t = useTranslations();
  const { data } = useSuspenseQuery(usePreferencesQuery());
  return (
    <NotificationsPageShell
      browser={
        <RowsSection title={t("notifications.preferences.thisBrowser")}>
          <ChatNotificationsRow />
        </RowsSection>
      }
      channels={<ChannelGrid {...data} />}
    />
  );
}
