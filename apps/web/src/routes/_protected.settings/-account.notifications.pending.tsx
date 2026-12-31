import type { ReactNode } from "react";

import { listedNotificationKinds } from "@stll/api-contract/notifications";
import { RowsGridSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import { env } from "@/env";
import {
  NOTIFICATION_CHANNEL_LABELS,
  NOTIFICATION_KIND_LABELS,
  notificationKindDescription,
} from "@/lib/notifications/notification-kind-labels.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The notifications page's layout, in both phases: the heading, how each
 *  kind reaches the person, then this browser's own switch. */
export const NotificationsPageShell = ({
  channels,
  browser,
}: {
  channels: ReactNode;
  browser: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending page="/settings/account/notifications" />
    {channels}
    {browser}
  </>
);

const ChannelGridPending = () => {
  const label = useRowsLabel();
  // A browser's own preview of the Inbox is known once the page loads.
  const inbox = env.VITE_FEATURE_INBOX;
  return (
    <RowsGridSkeleton
      columns={Object.values(NOTIFICATION_CHANNEL_LABELS).map((id) =>
        label(id),
      )}
      rows={listedNotificationKinds({ inbox }).map((kind) => {
        const description = notificationKindDescription(kind);
        return {
          description:
            description === undefined ? undefined : label(description),
          title: label(NOTIFICATION_KIND_LABELS[kind].title),
        };
      })}
    />
  );
};

/** Whether the account has a phone for push, and so whether a line under the
 *  grid says why it has none, is not known yet: this browser's section, under
 *  that line, arrives with the page. */
const NotificationsPendingView = () => (
  <SettingsPagePending area="account">
    <NotificationsPageShell browser={null} channels={<ChannelGridPending />} />
  </SettingsPagePending>
);

export const NotificationsPending = framePendingView(NotificationsPendingView);
