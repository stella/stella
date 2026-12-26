import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { ItemRow, ToggleRow } from "@stll/ui/rows";
import type { RowState } from "@stll/ui/rows";

import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useDevStore } from "@/lib/dev-store";
import { useFeatureEnrolment } from "@/queries/feature-enrolments";
import {
  BETA_FEATURES,
  BetaFeaturesSectionShell,
  SELF_SERVE_BETA_FEATURES,
  SelfServeFeaturePanelsPending,
} from "@/routes/_protected.settings/-components/account/beta-features-section.pending";
import type { BetaFeature } from "@/routes/_protected.settings/-components/account/beta-features-section.pending";

type BetaFeatureToggleProps = {
  feature: BetaFeature;
  checked: boolean;
  state?: RowState | undefined;
  /** A second line under the preview's own, while it applies. */
  note?: string | undefined;
  onChange: (next: boolean) => void;
};

/** A preview's row with its live switch. */
const BetaFeatureToggle = ({
  checked,
  state,
  feature,
  note,
  onChange,
}: BetaFeatureToggleProps) => {
  const t = useTranslations();
  const { description, title } = BETA_FEATURES[feature];
  return (
    <ToggleRow
      checked={checked}
      description={
        note === undefined ? t(description) : `${t(description)}\n${note}`
      }
      title={t(title)}
      state={state}
      onChange={(next) => {
        if (next !== checked) {
          onChange(next);
        }
      }}
    />
  );
};

type FeatureEnrolments = ReturnType<typeof useFeatureEnrolment>;

type FeatureEnrolment = Extract<
  FeatureEnrolments["view"],
  { type: "items" }
>["items"]["features"][number];

type SelfServeFeaturePanelProps = {
  feature: FeatureEnrolment;
  /** Every offered feature, for the ones this one requires and stops. */
  features: readonly FeatureEnrolment[];
  mutation: FeatureEnrolments["mutation"];
};

/** A self-serve feature's toggle. */
function SelfServeFeaturePanel({
  feature,
  features,
  mutation,
}: SelfServeFeaturePanelProps) {
  const t = useTranslations();
  const format = useFormatter();
  const { featureId } = feature;
  const titles = (ids: readonly SelfServeFeatureId[]) =>
    format.list(
      ids.map((id) => t(BETA_FEATURES[SELF_SERVE_BETA_FEATURES[id]].title)),
    );
  const missing = feature.requires.filter(
    (required) =>
      !features.some((other) => other.featureId === required && other.enrolled),
  );
  const stopping = features
    .filter((other) => other.enrolled && other.requires.includes(featureId))
    .map((other) => other.featureId);
  const blocked = !feature.enrolled && missing.length > 0;
  const prerequisiteState = blocked
    ? ({
        type: "disabled",
        reason: t("settings.account.betaRequiresFeatures", {
          features: titles(missing),
        }),
      } as const)
    : undefined;
  // One change can turn several features off, so every toggle waits for it.
  return (
    <BetaFeatureToggle
      checked={feature.enrolled}
      state={mutation.isPending ? { type: "pending" } : prerequisiteState}
      feature={SELF_SERVE_BETA_FEATURES[featureId]}
      note={
        feature.enrolled && stopping.length > 0
          ? t("settings.account.betaTurnsOffFeatures", {
              features: titles(stopping),
            })
          : undefined
      }
      onChange={(enrolled) => mutation.mutate({ featureId, enrolled })}
    />
  );
}

/** Every toggle reads one list, so its loading and its failure show once. */
function SelfServeFeaturePanels() {
  const t = useTranslations();
  const { mutation, view } = useFeatureEnrolment();
  switch (view.type) {
    case "pending":
      return (
        <>
          <li className="sr-only" role="status">
            {t("common.loading")}
          </li>
          <SelfServeFeaturePanelsPending />
        </>
      );
    case "error":
      return (
        <ItemRow
          title={t("common.loadFailed")}
          state={{
            type: "error",
            message: t("errors.actionFailed"),
            recovery: {
              label: t("common.retry"),
              onRecover: () => {
                detached(view.retry(), "feature-enrolments.refetch");
              },
            },
          }}
        />
      );
    case "empty":
      return null;
    case "items":
      return (
        <>
          {view.items.features.map((feature) => (
            <SelfServeFeaturePanel
              feature={feature}
              features={view.items.features}
              key={feature.featureId}
              mutation={mutation}
            />
          ))}
        </>
      );
    default:
      view satisfies never;
      return panic(`Unknown query view: ${String(view)}`);
  }
}

/** The beta features (`BetaFeaturesSectionShell`) with their live toggles. */
export function BetaFeaturesSection() {
  const workflowsPreview = useDevStore((s) => s.workflowsPreview);
  const setWorkflowsPreview = useDevStore((s) => s.setWorkflowsPreview);
  const inboxPreview = useDevStore((s) => s.inboxPreview);
  const setInboxPreview = useDevStore((s) => s.setInboxPreview);

  return (
    <BetaFeaturesSectionShell
      inbox={
        <BetaFeatureToggle
          checked={inboxPreview}
          feature="inbox"
          onChange={setInboxPreview}
        />
      }
      selfServe={<SelfServeFeaturePanels />}
      workflows={
        <BetaFeatureToggle
          checked={workflowsPreview}
          feature="workflows"
          onChange={setWorkflowsPreview}
        />
      }
    />
  );
}
