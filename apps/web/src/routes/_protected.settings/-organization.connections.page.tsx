import { SharepointCard } from "@/routes/_protected.settings/organization/-components/organization/sharepoint-card";

import { OrganizationConnectionsPageShell } from "./-organization.connections.pending";

export function OrganizationConnectionsPage() {
  return (
    <OrganizationConnectionsPageShell>
      <SharepointCard />
    </OrganizationConnectionsPageShell>
  );
}
