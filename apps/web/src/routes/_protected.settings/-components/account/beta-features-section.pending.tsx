import type { ReactNode } from "react";

import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { newestCachedData } from "@/components/pending-cache-reads.logic";
import { PendingText, PendingTextBar } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { cachedSessionCaller } from "@/lib/organization/cached-permissions.logic";
import { featureEnrolmentsKey } from "@/queries/feature-enrolments-key.logic";

/** The previews in order, by name and line; the toggles are the page's. */
export const BETA_FEATURES = {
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
  const { title } = BETA_FEATURES[feature];
  return (
    <SettingsRow control="end" title={<PendingText id={title} />}>
      <SwitchFace />
    </SettingsRow>
  );
};

/** The self-serve previews while their enrolment loads. */
export const SelfServeFeaturePanelsPending = () => {
  const client = usePendingCache();
  const caller = client && cachedSessionCaller(client);
  const saved =
    client && caller
      ? newestCachedData(
          client,
          client.getQueriesData<{
            features: { featureId: SelfServeFeatureId }[];
          }>({ queryKey: featureEnrolmentsKey(caller), exact: true }),
        )
      : undefined;
  if (saved === undefined) {
    return (
      <>
        {SELF_SERVE_FEATURE_IDS.map((id) => (
          <SettingsRow
            key={id}
            control="end"
            title={<PendingTextBar className="w-24" />}
          >
            <SwitchFace />
          </SettingsRow>
        ))}
      </>
    );
  }
  const ids = saved.features.map((item) => item.featureId);
  return (
    <>
      {ids.map((featureId) => (
        <BetaFeatureRowPending
          feature={SELF_SERVE_BETA_FEATURES[featureId]}
          key={featureId}
        />
      ))}
    </>
  );
};

type BetaFeaturesSectionShellProps = {
  /** The browser-held preview. */
  inbox: ReactNode;
  /** The previews this deployment offers for self-serve enrolment. */
  selfServe: ReactNode;
};

/** The previews a member can turn on, as a section of the profile page. */
export const BetaFeaturesSectionShell = ({
  inbox,
  selfServe,
}: BetaFeaturesSectionShellProps) => (
  <SettingsSection title={<PendingText id="settings.account.beta" />}>
    {selfServe}
    {inbox}
  </SettingsSection>
);

/** The section while the page mounts: every preview with its switch at rest. */
export const BetaFeaturesSectionPending = () => (
  <BetaFeaturesSectionShell
    inbox={<BetaFeatureRowPending feature="inbox" />}
    selfServe={<SelfServeFeaturePanelsPending />}
  />
);
