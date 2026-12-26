import type { ReactNode } from "react";

import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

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

type BetaFeaturesSectionShellProps = {
  /** The browser-held previews: workflows, then the inbox. */
  workflows: ReactNode;
  inbox: ReactNode;
  /** The previews this deployment offers for self-serve enrolment. */
  selfServe: ReactNode;
};

/** The previews a member can turn on, as a section of the profile page. */
export const BetaFeaturesSectionShell = ({
  inbox,
  selfServe,
  workflows,
}: BetaFeaturesSectionShellProps) => {
  const label = useRowsLabel();
  return (
    <RowsSection title={label("settings.account.beta")}>
      {workflows}
      {selfServe}
      {inbox}
    </RowsSection>
  );
};

/** The section while the page mounts: every preview with its switch at rest. */
export const BetaFeaturesSectionPending = () => (
  <BetaFeaturesSectionShell
    inbox={<BetaFeatureRowPending feature="inbox" />}
    selfServe={<SelfServeFeaturePanelsPending />}
    workflows={<BetaFeatureRowPending feature="workflows" />}
  />
);
