import type { ReactNode } from "react";

import { List, ListGroup, ListItemSkeleton } from "@stll/ui/list-shell";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The organization's connections page in both phases: the heading, then the services. */
export const OrganizationConnectionsPageShell = ({
  children,
}: {
  children: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending title="settings.connections.title" />
    {children}
  </>
);

/**
 * The SharePoint and OneDrive section while the deployment's answer loads:
 * its switch row, which every answer but "not offered" shows.
 */
export const SharepointSectionPending = () => (
  <ListGroup>
    <List aria-hidden="true">
      <ListItemSkeleton index={0} trailing="text" />
    </List>
  </ListGroup>
);

const OrganizationConnectionsPendingView = () => (
  <SettingsPagePending area="organization">
    <OrganizationConnectionsPageShell>
      <SharepointSectionPending />
    </OrganizationConnectionsPageShell>
  </SettingsPagePending>
);

export const OrganizationConnectionsPending = framePendingView(
  OrganizationConnectionsPendingView,
);
