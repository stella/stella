import type { ReactNode } from "react";

import { List, ListGroup, ListItemSkeleton } from "@stll/ui/list-shell";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The SharePoint and OneDrive page in both phases: the heading, then its switch. */
export const OrganizationSharepointPageShell = ({
  children,
}: {
  children: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending page="/settings/organization/sharepoint" />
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

const OrganizationSharepointPendingView = () => (
  <SettingsPagePending area="organization">
    <OrganizationSharepointPageShell>
      <SharepointSectionPending />
    </OrganizationSharepointPageShell>
  </SettingsPagePending>
);

export const OrganizationSharepointPending = framePendingView(
  OrganizationSharepointPendingView,
);
