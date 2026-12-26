import type { ReactNode } from "react";

import { InputFace } from "@stll/ui/control-face";
import { SearchIcon } from "@stll/ui/icons";
import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { PendingText, useRowsLabel } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { AssistantSetupPending } from "@/routes/_protected.settings/-components/assistant-setup.pending";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/*
 * The connections page's one layout, drawn by both phases: the heading and
 * the search field, then the groups. The page fills the search slot with
 * the live field and the groups with the live lists; the pending phase with
 * the field's face, the assistant setup in its pending phase and each
 * group's real heading over placeholder rows, in the page's order.
 */

type ConnectionsPageShellProps = {
  /** The search field. */
  search: ReactNode;
  /** The groups, or what stands in for them. */
  children: ReactNode;
};

/** The connections page's layout, in both phases. */
export const ConnectionsPageShell = ({
  children,
  search,
}: ConnectionsPageShellProps) => (
  <>
    <SettingsPageHeaderPending page="/settings/account/connections" />
    {search}
    {children}
  </>
);

const CONNECTION_GROUPS_PENDING = [
  {
    title: "settings.connections.integrationsTitle",
    description: "settings.connections.integrationsDescription",
  },
  {
    title: "settings.connections.connectedAppsTitle",
    description: "settings.connections.connectedAppsDescription",
  },
] as const satisfies readonly {
  title: PendingTextKey;
  description: PendingTextKey;
}[];

const ConnectionsPendingView = () => {
  const label = useRowsLabel();
  return (
    <SettingsPagePending area="account">
      <ConnectionsPageShell
        search={
          <InputFace icon={<SearchIcon />}>
            <PendingText
              barClassName="w-32"
              id="settings.connections.searchPlaceholder"
            />
          </InputFace>
        }
      >
        <AssistantSetupPending />
        {CONNECTION_GROUPS_PENDING.map(({ title, description }) => (
          <RowsSection
            key={title}
            title={label(title)}
            description={label(description)}
          >
            <RowsSkeleton
              media
              description={{ type: "skeleton" }}
              control="button"
            />
          </RowsSection>
        ))}
        <RowsSection title={label("settings.account.security.desktopApp")}>
          <RowsSkeleton description={{ type: "skeleton" }} control="button" />
          <RowsSkeleton title={label("common.download")} control="button" />
        </RowsSection>
      </ConnectionsPageShell>
    </SettingsPagePending>
  );
};

export const ConnectionsPending = framePendingView(ConnectionsPendingView);
