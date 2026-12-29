import type { ReactNode } from "react";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import {
  AIConfigCardPending,
  HowAIWorksSection,
} from "@/routes/_protected.settings/organization/-components/organization/ai-config-card.pending";

// These two rules are independent of provider configuration. Keep them
// mounted when admission to the provider controls changes during a refresh.
type AIConfigPageShellProps = {
  /** The provider settings' sections and their save bar. */
  providerSettings: ReactNode;
  /** Billing drafts, where time and billing is on. */
  billingDrafts?: ReactNode;
  providerRules?: ReactNode;
  /** Where AI runs, or its pending row. */
  whereAIRuns?: ReactNode;
};

/** The Models and providers page's layout, in both phases. */
export const AIConfigPageShell = ({
  billingDrafts,
  providerRules,
  whereAIRuns,
  providerSettings,
}: AIConfigPageShellProps) => (
  <>
    <SettingsPageHeader page="/settings/organization/models" />
    {providerSettings}
    {providerRules !== undefined ? (
      <HowAIWorksSection>
        {providerRules}
        {billingDrafts}
        {whereAIRuns}
      </HowAIWorksSection>
    ) : null}
  </>
);

const AIConfigPendingView = () => (
  <SettingsPagePending area="organization">
    <AIConfigPageShell providerSettings={<AIConfigCardPending />} />
  </SettingsPagePending>
);

export const AIConfigPending = framePendingView(AIConfigPendingView);
