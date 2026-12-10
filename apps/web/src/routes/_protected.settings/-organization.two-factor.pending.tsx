import type { ReactNode } from "react";

import { List, ListGroup, ListItemSkeleton } from "@stll/ui/list-shell";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The two-factor page's layout in both phases: the heading, then content. */
export const OrganizationTwoFactorPageShell = ({
  children,
}: {
  children: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending
      description="settings.organization.twoFactor.intro"
      title="settings.organization.twoFactor.title"
    />
    {children}
  </>
);

const ROW_KEYS = [{ key: "a" }, { key: "b" }] as const;

const OrganizationTwoFactorPendingView = () => (
  <SettingsPagePending area="organization">
    <OrganizationTwoFactorPageShell>
      <ListGroup>
        <List aria-hidden="true">
          {ROW_KEYS.map((row, index) => (
            <ListItemSkeleton index={index} key={row.key} />
          ))}
        </List>
      </ListGroup>
    </OrganizationTwoFactorPageShell>
  </SettingsPagePending>
);

export const OrganizationTwoFactorPending = framePendingView(
  OrganizationTwoFactorPendingView,
);
