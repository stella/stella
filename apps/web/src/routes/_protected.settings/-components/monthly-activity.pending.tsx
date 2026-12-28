import type { ReactNode } from "react";

import { framePendingView } from "@/routes/-pending-view.logic";

import { SettingsPageHeader } from "./settings-page-header.pending";
import { SettingsPagePending } from "./settings-shell/settings-shell.pending";

export function ActivityShell({
  firm = false,
  children,
}: {
  firm?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-settings-layout={firm ? "table" : "sections"}
      className="flex min-w-0 flex-col gap-8"
    >
      {children}
    </div>
  );
}

export const PersonalActivityPending = framePendingView(() => (
  <SettingsPagePending area="account">
    <ActivityShell>
      <SettingsPageHeader page="/settings/account/activity" />
    </ActivityShell>
  </SettingsPagePending>
));
export const FirmActivityPending = framePendingView(() => (
  <SettingsPagePending area="organization">
    <ActivityShell firm>
      <SettingsPageHeader page="/settings/organization/activity" />
    </ActivityShell>
  </SettingsPagePending>
));
