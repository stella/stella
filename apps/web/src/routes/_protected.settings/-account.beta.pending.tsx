import type { ReactNode } from "react";

import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { RowsPage, RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The previews in order, by name and line; the toggles are the page's. */
export const BETA_FEATURES = {
  workflows: {
    title: "common.workflows",
    description: "knowledge.sections.workflows.description",
  },
  timeBilling: {
    title: "common.timeBilling",
    description: "settings.account.betaTimeBillingDescription",
  },
  activity: {
    title: "settings.account.betaActivity",
    description: "settings.account.betaActivityDescription",
  },
  localAgents: {
    title: "settings.account.betaLocalAgents",
    description: "settings.account.betaLocalAgentsDescription",
  },
  inbox: {
    title: "settings.account.betaInbox",
    description: "settings.account.betaInboxDescription",
  },
} as const satisfies Record<
  string,
  { title: PendingTextKey; description: PendingTextKey }
>;

export type BetaFeature = keyof typeof BETA_FEATURES;

/** The preview each self-serve feature shows as; a new one needs a row here. */
export const SELF_SERVE_BETA_FEATURES = {
  "time-billing": "timeBilling",
  "activity-timeline": "activity",
  "local-agents": "localAgents",
} as const satisfies Record<SelfServeFeatureId, BetaFeature>;

const BetaFeatureRowPending = ({ feature }: { feature: BetaFeature }) => {
  const label = useRowsLabel();
  const { description, title } = BETA_FEATURES[feature];
  return (
    <RowsSkeleton
      control="toggle"
      description={label(description)}
      title={label(title)}
    />
  );
};

/** The self-serve previews while their enrolment loads. */
export const SelfServeFeaturePanelsPending = () => (
  <>
    {SELF_SERVE_FEATURE_IDS.map((featureId) => (
      <BetaFeatureRowPending
        feature={SELF_SERVE_BETA_FEATURES[featureId]}
        key={featureId}
      />
    ))}
  </>
);

type BetaPageShellProps = {
  /** The browser-held previews: workflows, then the inbox. */
  workflows: ReactNode;
  inbox: ReactNode;
  /** The previews this deployment offers for self-serve enrolment. */
  selfServe: ReactNode;
};

/** The beta page's layout, in both phases. */
export const BetaPageShell = ({
  inbox,
  selfServe,
  workflows,
}: BetaPageShellProps) => {
  const label = useRowsLabel();
  return (
    <RowsPage title={label("settings.account.beta")}>
      <RowsSection>
        {workflows}
        {selfServe}
        {inbox}
      </RowsSection>
    </RowsPage>
  );
};

const BetaPendingView = () => (
  <SettingsPagePending area="account">
    <BetaPageShell
      inbox={<BetaFeatureRowPending feature="inbox" />}
      selfServe={<SelfServeFeaturePanelsPending />}
      workflows={<BetaFeatureRowPending feature="workflows" />}
    />
  </SettingsPagePending>
);

export const BetaPending = framePendingView(BetaPendingView);
