import { useRef } from "react";

import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { SearchField } from "@stll/ui/search-field";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { LawSuggestionsOnComputerGroup } from "@/features/law-suggestions/law-suggestions-on-computer-group";
import { usePermissions } from "@/hooks/use-permissions";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { externalApiOrigin } from "@/lib/api-origins";
import { ConnectionsPageShell } from "@/routes/_protected.settings/-account.connections.pending";
import { AlwaysAllowed } from "@/routes/_protected.settings/-components/account/connections/always-allowed";
import {
  AppsGroup,
  useConnectedApps,
} from "@/routes/_protected.settings/-components/account/connections/apps-group";
import { AssistantRow } from "@/routes/_protected.settings/-components/account/connections/assistant-row";
import { BrowserExtensionGroup } from "@/routes/_protected.settings/-components/account/connections/browser-extension-group";
import {
  BrowserSitesGroup,
  useBrowserSites,
} from "@/routes/_protected.settings/-components/account/connections/browser-sites-group";
import { ClientSetupGroups } from "@/routes/_protected.settings/-components/account/connections/client-setup-groups";
import { DesktopConnectionGroup } from "@/routes/_protected.settings/-components/account/connections/desktop-connection-card";
import {
  IntegrationsGroup,
  useIntegrations,
} from "@/routes/_protected.settings/-components/account/connections/integrations-group";
import {
  SharepointGroup,
  useSharepointConnectionRow,
} from "@/routes/_protected.settings/-components/account/connections/sharepoint-group";
import { usePageFilter } from "@/routes/_protected.settings/-components/settings-shell/use-page-filter";

/** The connections page: its shell (`ConnectionsPageShell`) with the lists. */
export function ConnectionsPage() {
  const t = useTranslations();
  const atPermissions = useRouterState({
    select: ({ location }) =>
      location.hash === "settings.connections.browserSiteAllowed",
  });
  const [typed, setTyped] = usePageFilter();
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const trimmedQuery = toSearchQuery(typed);
  const isSearching = trimmedQuery.length > 0;
  const integrations = useIntegrations(trimmedQuery);
  const apps = useConnectedApps(trimmedQuery);
  const sites = useBrowserSites(trimmedQuery);
  const sharepoint = useSharepointConnectionRow(trimmedQuery);
  const canAdd = usePermissions({ organizationSettings: ["update"] });
  const showIntegrations =
    (!isSearching && canAdd) || integrations.visible.length > 0;
  const showApps =
    apps.connected.length > 0 ||
    apps.standard.length > 0 ||
    (isSearching && apps.developer.length > 0);
  const developerApps = apps.developer.map((brand) => (
    <AssistantRow key={brand} brand={brand} restricted={apps.restricted} />
  ));
  const showSites = sites.visible.length > 0;
  const showPermissions =
    usePermissions({ chat: ["create"] }) &&
    matchesConnectionQuery(trimmedQuery, [
      t("settings.connections.browserSiteAllowed"),
      t("chat.approval.alwaysAllow"),
      t("catalogue.toolNames.webSearch"),
      t("settings.connections.permissions.search"),
    ]);

  return (
    <ConnectionsPageShell
      search={
        <SearchField
          ref={searchFieldRef}
          aria-label={t("settings.connections.searchPlaceholder")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setTyped}
          placeholder={t("settings.connections.searchPlaceholder")}
          value={typed}
        />
      }
    >
      {showApps && (
        <AppsGroup
          apps={apps}
          developerApps={isSearching ? developerApps : null}
        />
      )}
      {sharepoint.visible && (
        <SharepointGroup access={sharepoint.access} state={sharepoint.state} />
      )}
      {showIntegrations && (
        <IntegrationsGroup
          integrations={integrations}
          showAdd={canAdd && !isSearching}
        />
      )}
      {!isSearching && (
        <DesktopConnectionGroup>
          {showPermissions && <AlwaysAllowed defaultOpen={atPermissions} />}
          <LawSuggestionsOnComputerGroup />
          <ClientSetupGroups
            restricted={apps.restricted}
            apiOrigin={externalApiOrigin()}
          >
            {developerApps}
          </ClientSetupGroups>
        </DesktopConnectionGroup>
      )}
      {isSearching && showPermissions && <AlwaysAllowed />}
      {!isSearching && <BrowserExtensionGroup />}
      {showSites && <BrowserSitesGroup sites={sites} />}

      {!showIntegrations &&
        !showApps &&
        !showSites &&
        !showPermissions &&
        !sharepoint.visible && (
          <div className="flex flex-col items-start gap-1 px-1">
            <CollectionEmpty
              filters={null}
              elsewhere={null}
              layout="inline"
              noRecords={t("common.noResults")}
              search={{
                query: trimmedQuery,
                onClear: () => setTyped(""),
                field: searchFieldRef,
              }}
            />
            {canAdd && (
              <Link
                className="text-muted-foreground text-sm underline-offset-4 hover:underline"
                search={{ kind: "mcp" }}
                to="/knowledge/tools"
              >
                {t("settings.connections.browseIntegrations")}
              </Link>
            )}
          </div>
        )}
    </ConnectionsPageShell>
  );
}
