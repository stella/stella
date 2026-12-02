import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";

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

import { AIConfigDecisionModel } from "./ai-config-decision-model";

const ADVANCED_ITEM = "advanced";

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
  custom: boolean;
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
  custom,
}: AIConfigAdvancedProps) => {
  const t = useTranslations("organization");
  const common = useTranslations("common");
  // Read once: the accordion is uncontrolled, and the admin opens and
  // closes it from then on.
  const [initiallyOpen] = useState(() => (defaultOpen ? [ADVANCED_ITEM] : []));
  const missingPicks = missingRequiredRolePicks({
    providers,
    overrides: roleModels,
  });
  return (
    <>
      {/* The panel holds the role and decision model pickers; they mount only
        when Advanced is opened, not while it rests closed. */}
      <Accordion defaultValue={initiallyOpen} hiddenUntilFound={false}>
        <AccordionItem value={ADVANCED_ITEM}>
          <AccordionTrigger>
            <span>{common("advanced")}</span>
            {custom && (
              <span className="text-muted-foreground ms-auto">
                {common("custom")}
              </span>
            )}
          </AccordionTrigger>
          <AccordionPanel>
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
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
      {/* Outside the panel, so a closed Advanced still says why saving waits. */}
      {missingPicks.length > 0 && (
        <p className="text-destructive text-xs">
          {t("aiConfig.azure.chooseDeployments")}
        </p>
      )}
    </>
  );
};
