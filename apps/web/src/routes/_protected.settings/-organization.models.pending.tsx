import type { ReactNode } from "react";

import { SettingsSection } from "@stll/ui/settings";

import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { AIConfigCardPending } from "@/routes/_protected.settings/organization/-components/organization/ai-config-card.pending";

/*
 * The Models and providers page's one layout, drawn by both phases: its
 * title, the provider settings (providers, other services, instructions, how
 * AI works and where it runs, document verification), billing drafts, then the
 * full wording behind the short lines, closed. The page fills the slots with
 * the live sections; the pending phase leaves out billing drafts, which
 * depend on a feature and join once read.
 */

type AIConfigPageShellProps = {
  /** The provider settings' sections and their save bar. */
  providerSettings: ReactNode;
  /** Billing drafts, where time and billing is on. */
  billingDrafts?: ReactNode;
  /** The page's closed details, or their face. */
  details: ReactNode;
};

/** The Models and providers page's layout, in both phases. */
export const AIConfigPageShell = ({
  billingDrafts,
  details,
  providerSettings,
}: AIConfigPageShellProps) => (
  <>
    <SettingsPageHeader page="/settings/organization/models" />
    {providerSettings}
    {billingDrafts}
    <SettingsSection>{details}</SettingsSection>
  </>
);

const AIConfigPendingView = () => (
  <SettingsPagePending area="organization">
    <AIConfigPageShell
      details={<SettingsFoldPending />}
      providerSettings={<AIConfigCardPending />}
    />
  </SettingsPagePending>
);

export const AIConfigPending = framePendingView(AIConfigPendingView);
