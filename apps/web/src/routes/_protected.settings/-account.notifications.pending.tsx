import type { ReactNode } from "react";

import { listedNotificationKinds } from "@stll/api-contract/notifications";
import { CheckboxFace } from "@stll/ui/control-face";
import { RowsSection } from "@stll/ui/rows-shell";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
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

// The lines of `RowsGrid`, on the surface both phases share.
const LINE_CLASS =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-(--rows-inset-x)";
const CELLS_CLASS =
  "grid auto-cols-(--rows-grid-cell) grid-flow-col justify-items-center";

const ChannelGridPending = () => {
  // A browser's own preview of the Inbox is known once the page loads.
  const inbox = env.VITE_FEATURE_INBOX;
  return (
    <RowsSection>
      <li aria-hidden="true" className={cn(LINE_CLASS, "py-2")}>
        <span />
        <span className={CELLS_CLASS}>
          {Object.values(NOTIFICATION_CHANNEL_LABELS).map((label) => (
            <span
              className="text-muted-foreground text-xs leading-tight font-medium"
              key={label}
            >
              <PendingText barClassName="w-10" id={label} />
            </span>
          ))}
        </span>
      </li>
      {listedNotificationKinds({ inbox }).map((kind) => {
        const description = notificationKindDescription(kind);
        return (
          <li
            aria-hidden="true"
            className={cn(
              LINE_CLASS,
              "min-h-(--rows-min-height) gap-y-2 py-(--rows-inset-y)",
            )}
            data-slot="grid-row"
            key={kind}
          >
            <span className="flex min-w-0 flex-col justify-center gap-0.5">
              <span className="text-sm font-medium">
                <PendingText
                  barClassName="w-36"
                  id={NOTIFICATION_KIND_LABELS[kind].title}
                />
              </span>
              {description !== undefined && (
                <span className="text-muted-foreground text-desc text-pretty">
                  <PendingText
                    barClassName="w-56 max-w-full"
                    id={description}
                  />
                </span>
              )}
            </span>
            <span className={CELLS_CLASS}>
              <CheckboxFace />
              <CheckboxFace />
              <CheckboxFace />
            </span>
          </li>
        );
      })}
    </RowsSection>
  );
};

/** Whether the account has a phone for push, and so whether the grid says why
 *  it has none, is not known yet: this browser's section, under the grid,
 *  arrives with the page. */
const NotificationsPendingView = () => (
  <SettingsPagePending area="account">
    <NotificationsPageShell browser={null} channels={<ChannelGridPending />} />
  </SettingsPagePending>
);

export const NotificationsPending = framePendingView(NotificationsPendingView);
