import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { AIConfigCard } from "@/routes/_protected.settings/organization/-components/organization/ai-config-card";
import { AIPageDetails } from "@/routes/_protected.settings/organization/-components/organization/ai-page-details";
import { BillingDraftsCard } from "@/routes/_protected.settings/organization/-components/organization/billing-drafts-card";

import { AIConfigPageShell } from "./-organization.models.pending";

export function AIConfigPage() {
  const timeBillingEnabled = useTimeBillingPreviewEnabled();
  return (
    <AIConfigPageShell
      billingDrafts={timeBillingEnabled ? <BillingDraftsCard /> : undefined}
      details={<AIPageDetails billingDrafts={timeBillingEnabled} />}
      providerSettings={<AIConfigCard />}
    />
  );
}
