import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { AIConfigCard } from "@/routes/_protected.settings/organization/-components/organization/ai-config-card";
import { useProviderRules } from "@/routes/_protected.settings/organization/-components/organization/ai-provider-rules";
import { BillingDraftsCard } from "@/routes/_protected.settings/organization/-components/organization/billing-drafts-card";
import { WhereAIRunsRows } from "@/routes/_protected.settings/organization/-components/organization/where-ai-runs-rows";

import { AIConfigPageShell } from "./-organization.models.pending";

export function AIConfigPage() {
  const timeBillingEnabled = useTimeBillingPreviewEnabled();
  const slots = useProviderRules(<AIConfigCard />);
  return (
    <AIConfigPageShell
      {...slots}
      billingDrafts={timeBillingEnabled ? <BillingDraftsCard /> : undefined}
      whereAIRuns={<WhereAIRunsRows />}
    />
  );
}
