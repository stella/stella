import type { ReactNode } from "react";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { AIConfigCardPending } from "@/routes/_protected.settings/organization/-components/organization/ai-config-card.pending";
import { WhereAIRunsSectionPending } from "@/routes/_protected.settings/organization/-components/organization/where-ai-runs-section.pending";

/*
 * The Models and providers page's one layout, drawn by both phases: its
 * title, the provider settings (providers, other services, instructions, how
 * AI works, document verification), where AI runs, then billing drafts. The
 * page fills the slots with the live sections; the pending phase leaves out
 * billing drafts, which depend on a feature and join once read.
 */

type AIConfigPageShellProps = {
  /** The provider settings' sections and their save bar. */
  providerSettings: ReactNode;
  /** Where AI actions run and what chat may do there. */
  whereAIRuns: ReactNode;
  /** Billing drafts, where time and billing is on. */
  billingDrafts?: ReactNode;
};

/** The Models and providers page's layout, in both phases. */
export const AIConfigPageShell = ({
  billingDrafts,
  providerSettings,
  whereAIRuns,
}: AIConfigPageShellProps) => (
  <>
    <SettingsPageHeader
      layout="sections"
      title={<PendingText id="admin.modelsAndProviders" />}
    />
    {providerSettings}
    {whereAIRuns}
    {billingDrafts}
  </>
);

const AIConfigPendingView = () => (
  <SettingsPagePending area="organization">
    <AIConfigPageShell
      providerSettings={<AIConfigCardPending />}
      whereAIRuns={<WhereAIRunsSectionPending />}
    />
  </SettingsPagePending>
);

export const AIConfigPending = framePendingView(AIConfigPendingView);
