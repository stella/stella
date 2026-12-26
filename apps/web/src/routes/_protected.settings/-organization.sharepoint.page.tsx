import { SharepointCard } from "@/routes/_protected.settings/organization/-components/organization/sharepoint-card";

import { OrganizationSharepointPageShell } from "./-organization.sharepoint.pending";

export function OrganizationSharepointPage() {
  return (
    <OrganizationSharepointPageShell>
      <SharepointCard />
    </OrganizationSharepointPageShell>
  );
}
