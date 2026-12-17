import { useTranslations } from "use-intl";

import { SettingsPanel, SettingsSection } from "@stll/ui/settings";

import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
import { useSharepointAccess } from "@/features/sharepoint/sharepoint-hooks";
import { SharepointCard } from "@/routes/_protected.settings/organization/-components/organization/sharepoint-card";

import {
  OrganizationConnectionsPageShell,
  SharepointSectionPending,
} from "./-organization.connections.pending";

export function OrganizationConnectionsPage() {
  return (
    <OrganizationConnectionsPageShell>
      <OrganizationConnections />
    </OrganizationConnectionsPageShell>
  );
}

/**
 * SharePoint is the page's only service. The card draws nothing where the
 * deployment does not offer it, so the page says so instead of showing a
 * heading over nothing.
 */
const OrganizationConnections = () => {
  const t = useTranslations();
  const access = useSharepointAccess();
  if (access.type === "pending") {
    return <SharepointSectionPending />;
  }
  if (
    access.type === "items" &&
    access.items.type === SHAREPOINT_ACCESS.unavailable
  ) {
    return (
      <SettingsSection>
        <SettingsPanel>
          <p className="text-muted-foreground text-sm">
            {t("settings.organization.connections.noneOffered")}
          </p>
        </SettingsPanel>
      </SettingsSection>
    );
  }
  return <SharepointCard />;
};
