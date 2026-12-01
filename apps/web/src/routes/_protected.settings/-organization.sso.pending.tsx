import type { ReactNode } from "react";

import { List, ListGroup, ListItemSkeleton } from "@stll/ui/list-shell";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The SSO page's layout, in both phases: the heading over its content. */
export const OrganizationSsoPageShell = ({
  children,
}: {
  children: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending
      description="settings.organization.sso.intro"
      title="settings.organization.sso.title"
    />
    {children}
  </>
);

const ROW_KEYS = [{ key: "a" }, { key: "b" }, { key: "c" }] as const;

const OrganizationSsoPendingView = () => (
  <SettingsPagePending area="organization">
    <OrganizationSsoPageShell>
      <ListGroup>
        <List aria-hidden="true">
          {ROW_KEYS.map((row, index) => (
            <ListItemSkeleton index={index} key={row.key} />
          ))}
        </List>
      </ListGroup>
    </OrganizationSsoPageShell>
  </SettingsPagePending>
);

export const OrganizationSsoPending = framePendingView(
  OrganizationSsoPendingView,
);
