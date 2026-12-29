import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { SettingsPanel } from "@stll/ui/settings";

import { AIConfigRoleModelPicker } from "@/components/ai-config-role-model-picker";
import {
  hasUsableDecisionModel,
  missingRequiredRolePicks,
  roleModelsFromOverrideModels,
} from "@/components/ai-config-role-models.logic";
import type {
  DecisionModelState,
  ModelSelection,
  ProviderDefaultRoleModels,
  ProviderModelSource,
  RoleModelOverrides,
  RoleModelSelections,
  RoleValue,
  StoredDecisionModel,
} from "@/components/ai-config-role-models.logic";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

import { AIConfigDecisionModel } from "./ai-config-decision-model";

type AIConfigAdvancedProps = {
  disabled: boolean;
  /** Open on mount, for a configuration that cannot save without a pick. */
  defaultOpen: boolean;
  hasOpenAIKey: boolean;
  providers: readonly ProviderModelSource[];
  roleModels: RoleModelOverrides;
  defaultModels: RoleModelSelections | null;
  providerDefaultModels: ProviderDefaultRoleModels;
  defaultsFeedback: ReactNode;
  onRoleChange: (role: RoleValue, selection: ModelSelection | null) => void;
  onRoleReset: (role: RoleValue) => void;
  decisionState: DecisionModelState;
  storedDecision: StoredDecisionModel | null;
  onDecisionChange: (state: DecisionModelState) => void;
  decisionInstanceProvisioned: boolean;
  changed: number;
};

export const AIConfigAdvanced = ({
  disabled,
  defaultOpen,
  hasOpenAIKey,
  providers,
  roleModels,
  defaultModels,
  providerDefaultModels,
  defaultsFeedback,
  onRoleChange,
  onRoleReset,
  decisionState,
  storedDecision,
  onDecisionChange,
  decisionInstanceProvisioned,
  changed,
}: AIConfigAdvancedProps) => {
  const t = useTranslations("organization");
  const appearance = useTranslations("appearance");
  const missingPicks = missingRequiredRolePicks({
    providers,
    overrides: roleModels,
  });
  return (
    <>
      {/* The role and decision model pickers mount only when Advanced is
        opened, not while it rests closed. */}
      <SettingsFold
        defaultOpen={defaultOpen}
        label={t("aiConfig.modelsByTask")}
        status={
          <span>
            {changed
              ? t("aiConfig.changedModels", { count: changed })
              : appearance("regionalFormatAuto")}
          </span>
        }
        whenClosed="unmount"
      >
        <div className="flex flex-col gap-4">
          {defaultsFeedback}
          <AIConfigRoleModelPicker
            disabled={disabled}
            providers={providers}
            providerDefaultModels={providerDefaultModels}
            roleModels={
              defaultModels === null
                ? null
                : roleModelsFromOverrideModels({
                    overrideModels: roleModels,
                    defaultModels,
                    providers,
                  })
            }
            customization={{ overrides: roleModels, onReset: onRoleReset }}
            onModelChange={onRoleChange}
          >
            <AIConfigDecisionModel
              disabled={disabled}
              hasOpenAIKey={hasOpenAIKey}
              instanceProvisioned={decisionInstanceProvisioned}
              onStateChange={onDecisionChange}
              state={decisionState}
              stored={storedDecision}
            />
          </AIConfigRoleModelPicker>

          {!hasUsableDecisionModel({
            state: decisionState,
            stored: storedDecision,
            hasOpenAIKey,
          }) && (
            <p className="text-destructive text-xs">
              {t("aiConfig.decision.incomplete")}
            </p>
          )}
        </div>
      </SettingsFold>
      {/* Outside the panel, so a closed Advanced still says why saving waits. */}
      {missingPicks.length > 0 && (
        <SettingsPanel>
          <p className="text-destructive text-xs">
            {t("aiConfig.azure.chooseDeployments")}
          </p>
        </SettingsPanel>
      )}
    </>
  );
};
