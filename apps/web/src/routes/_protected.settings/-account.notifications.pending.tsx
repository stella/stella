import type { ReactNode } from "react";

import { listedNotificationKinds } from "@stll/api-contract/notifications";
import {
  CheckboxFace,
  FaceLabelPending,
  SwitchFace,
} from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";

import { PendingText } from "@/components/pending-text";
import { env } from "@/env";
import {
  NOTIFICATION_CHANNEL_LABELS,
  NOTIFICATION_KIND_LABELS,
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

// The rows surface's own look, until the grid it waits for loads.
const SURFACE_CLASS =
  "bg-card ring-border divide-border flex flex-col divide-y overflow-hidden rounded-xl shadow-xs/5 ring-1";

const ChannelGridPending = () => {
  // A browser's own preview of the Inbox is known once the page loads.
  const inbox = env.VITE_FEATURE_INBOX;
  return (
    <ul aria-hidden="true" className={SURFACE_CLASS}>
      <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2">
        <span />
        <span className="grid auto-cols-[56px] grid-flow-col justify-items-center">
          {Object.values(NOTIFICATION_CHANNEL_LABELS).map((label) => (
            <span className="text-xs font-medium" key={label}>
              <PendingText barClassName="w-10" id={label} />
            </span>
          ))}
        </span>
        <FaceLabelPending className="col-span-2 mt-1 w-64 max-w-full" />
      </li>
      {listedNotificationKinds({ inbox }).map((kind) => (
        <li
          className="grid min-h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-3"
          key={kind}
        >
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-sm font-medium">
              <PendingText
                barClassName="w-36"
                id={NOTIFICATION_KIND_LABELS[kind].title}
              />
            </span>
            <FaceLabelPending className="w-56 max-w-full" />
          </span>
          <span className="grid auto-cols-[56px] grid-flow-col justify-items-center">
            <CheckboxFace />
            <CheckboxFace />
            <CheckboxFace />
          </span>
        </li>
      ))}
    </ul>
  );
};

// This browser's section, as the rows section it waits for draws it.
const BrowserSectionPending = () => (
  <section aria-hidden="true" className="flex min-w-0 flex-col gap-2">
    <Heading level={2} variant="label">
      <PendingText
        barClassName="w-24"
        id="notifications.preferences.thisBrowser"
      />
    </Heading>
    <ul className={SURFACE_CLASS}>
      <li className="flex min-h-14 items-center gap-3 px-4 py-3">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-sm font-medium">
            <PendingText
              barClassName="w-40"
              id="settings.account.chatNotifications"
            />
          </span>
          <FaceLabelPending className="w-72 max-w-full" />
        </span>
        <SwitchFace />
      </li>
    </ul>
  </section>
);

const NotificationsPendingView = () => (
  <SettingsPagePending area="account">
    <NotificationsPageShell
      browser={<BrowserSectionPending />}
      channels={<ChannelGridPending />}
    />
  </SettingsPagePending>
);

export const NotificationsPending = framePendingView(NotificationsPendingView);
