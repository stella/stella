import { useRef } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { SearchField } from "@stll/ui/search-field";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { DesktopConnectionGroup } from "@/features/desktop/desktop-connection-card";
import { LawSuggestionsOnComputerGroup } from "@/features/law-suggestions/law-suggestions-on-computer-group";
import { externalApiOrigin } from "@/lib/api-origins";
import { ConnectionsPageShell } from "@/routes/_protected.settings/-account.connections.pending";
import {
  AppsGroup,
  useConnectedApps,
} from "@/routes/_protected.settings/-components/account/connections/apps-group";
import { BrowserExtensionGroup } from "@/routes/_protected.settings/-components/account/connections/browser-extension-group";
import {
  BrowserSitesGroup,
  useBrowserSites,
} from "@/routes/_protected.settings/-components/account/connections/browser-sites-group";
import { ClientSetupGroups } from "@/routes/_protected.settings/-components/account/connections/client-setup-groups";
import {
  IntegrationsGroup,
  useIntegrations,
} from "@/routes/_protected.settings/-components/account/connections/integrations-group";
import {
  SharepointGroup,
  useSharepointConnectionRow,
} from "@/routes/_protected.settings/-components/account/connections/sharepoint-group";
import { AssistantSetup } from "@/routes/_protected.settings/-components/assistant-setup";
import { usePageFilter } from "@/routes/_protected.settings/-components/settings-shell/use-page-filter";

/** The connections page: its shell (`ConnectionsPageShell`) with the lists. */
export function ConnectionsPage() {
  const t = useTranslations();
  const [typed, setTyped] = usePageFilter();
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const trimmedQuery = toSearchQuery(typed);
  const isSearching = trimmedQuery.length > 0;
  const integrations = useIntegrations(trimmedQuery);
  const apps = useConnectedApps(trimmedQuery);
  const sites = useBrowserSites(trimmedQuery);
  const sharepoint = useSharepointConnectionRow(trimmedQuery);
  const showIntegrations = !isSearching || integrations.visible.length > 0;
  const showApps = !isSearching || apps.visible.length > 0;
  const showSites = sites.visible.length > 0;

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
      {!isSearching && <AssistantSetup />}
      {showIntegrations && <IntegrationsGroup integrations={integrations} />}
      {sharepoint.visible && (
        <SharepointGroup access={sharepoint.access} state={sharepoint.state} />
      )}
      {showApps && <AppsGroup apps={apps} />}
      {!isSearching && <DesktopConnectionGroup />}
      {!isSearching && <LawSuggestionsOnComputerGroup />}
      {!isSearching && <BrowserExtensionGroup />}
      {showSites && <BrowserSitesGroup sites={sites} />}
      {!isSearching && <ClientSetupGroups apiOrigin={externalApiOrigin()} />}
      {!showIntegrations && !showApps && !showSites && !sharepoint.visible && (
        <div className="flex flex-col items-start gap-1 px-1">
          <CollectionEmpty
            filters={null}
            elsewhere={null}
            layout="inline"
            // Unreachable: with no search, the integrations group always shows.
            noRecords={t("common.noResults")}
            search={{
              query: trimmedQuery,
              onClear: () => setTyped(""),
              field: searchFieldRef,
            }}
          />
          <Link
            className="text-muted-foreground text-sm underline-offset-4 hover:underline"
            search={{ kind: "mcp" }}
            to="/knowledge/tools"
          >
            {t("settings.connections.browseIntegrations")}
          </Link>
        </div>
      )}
    </ConnectionsPageShell>
  );
}
