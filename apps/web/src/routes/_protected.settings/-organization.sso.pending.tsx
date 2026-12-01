import type { ReactNode } from "react";

import { List, ListGroup, ListItemSkeleton } from "@stll/ui/list-shell";
import { InlineSkeleton } from "@stll/ui/skeleton";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The line that names the organization SSO is set up for, while it loads. */
export const SsoOrganizationLinePending = () => (
  <p aria-hidden="true" className="text-sm">
    <InlineSkeleton className="inline-block h-4 w-48 align-middle" />
  </p>
);

/**
 * The SSO page's layout, in both phases: the heading, the organization the
 * settings belong to, then the content.
 */
export const OrganizationSsoPageShell = ({
  children,
  organization,
}: {
  children: ReactNode;
  /** The line naming the organization, or its pending face. */
  organization: ReactNode;
}) => (
  <>
    <SettingsPageHeaderPending
      description="settings.organization.sso.intro"
      title="settings.organization.sso.title"
    />
    {organization}
    {children}
  </>
);

const ROW_KEYS = [{ key: "a" }, { key: "b" }, { key: "c" }] as const;

const OrganizationSsoPendingView = () => (
  <SettingsPagePending area="organization">
    <OrganizationSsoPageShell organization={<SsoOrganizationLinePending />}>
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
