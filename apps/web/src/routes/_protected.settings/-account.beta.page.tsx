import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { Button } from "@stll/ui/button";
import { SettingsPanel, settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useDevStore } from "@/lib/dev-store";
import { useFeatureEnrolment } from "@/queries/feature-enrolments";
import {
  BETA_FEATURES,
  BetaFeatureRow,
  betaFeatureRowId,
  BetaPageShell,
  SELF_SERVE_BETA_FEATURES,
  SelfServeFeaturePanelsPending,
} from "@/routes/_protected.settings/-account.beta.pending";
import type { BetaFeature } from "@/routes/_protected.settings/-account.beta.pending";

type BetaFeatureToggleProps = {
  feature: BetaFeature;
  checked: boolean;
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  /** A second line under the preview's own, while it applies. */
  note?: string | undefined;
  onCheckedChange: (next: boolean) => void;
};

/** A preview's row with its live switch. */
const BetaFeatureToggle = ({
  checked,
  disabled,
  disabledReason,
  feature,
  note,
  onCheckedChange,
}: BetaFeatureToggleProps) => {
  const t = useTranslations();
  const ids = settingsRowIds(betaFeatureRowId(feature));
  const { description, title } = BETA_FEATURES[feature];
  return (
    <BetaFeatureRow
      description={
        note === undefined ? (
          t(description)
        ) : (
          <>
            {t(description)}
            <span className="block">{note}</span>
          </>
        )
      }
      feature={feature}
      title={t(title)}
    >
      <Switch
        aria-describedby={ids.description}
        aria-labelledby={ids.label}
        id={ids.control}
        checked={checked}
        disabled={disabled}
        disabledReason={disabledReason}
        onCheckedChange={(next) => {
          if (next === checked) {
            return;
          }
          onCheckedChange(next);
        }}
      />
    </BetaFeatureRow>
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
  // One change can turn several features off, so every toggle waits for it.
  return (
    <BetaFeatureToggle
      checked={feature.enrolled}
      disabled={mutation.isPending || blocked}
      disabledReason={
        blocked && !mutation.isPending
          ? t("settings.account.betaRequiresFeatures", {
              features: titles(missing),
            })
          : t("common.saving")
      }
      feature={SELF_SERVE_BETA_FEATURES[featureId]}
      note={
        feature.enrolled && stopping.length > 0
          ? t("settings.account.betaTurnsOffFeatures", {
              features: titles(stopping),
            })
          : undefined
      }
      onCheckedChange={(enrolled) => mutation.mutate({ featureId, enrolled })}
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
          <span className="sr-only" role="status">
            {t("common.loading")}
          </span>
          <SelfServeFeaturePanelsPending />
        </>
      );
    case "error":
      return (
        <SettingsPanel>
          <RecoverableErrorStatus
            actions={
              <Button
                className="mt-3"
                variant="ghost"
                onClick={() => {
                  detached(view.retry(), "feature-enrolments.refetch");
                }}
              >
                {t("common.retry")}
              </Button>
            }
            className="flex flex-col items-start"
            message={t("errors.actionFailed")}
            messageClassName="text-muted-foreground text-sm"
          />
        </SettingsPanel>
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

/** The beta page: its shell (`BetaPageShell`) with the live toggles. */
export function BetaFeaturesPage() {
  const workflowsPreview = useDevStore((s) => s.workflowsPreview);
  const setWorkflowsPreview = useDevStore((s) => s.setWorkflowsPreview);
  const inboxPreview = useDevStore((s) => s.inboxPreview);
  const setInboxPreview = useDevStore((s) => s.setInboxPreview);

  return (
    <BetaPageShell
      inbox={
        <BetaFeatureToggle
          checked={inboxPreview}
          feature="inbox"
          onCheckedChange={setInboxPreview}
        />
      }
      selfServe={<SelfServeFeaturePanels />}
      workflows={
        <BetaFeatureToggle
          checked={workflowsPreview}
          feature="workflows"
          onCheckedChange={setWorkflowsPreview}
        />
      }
    />
  );
}
