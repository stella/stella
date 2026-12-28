import { type ReactNode, useId } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { isTanStackDeploymentAIProvider } from "@stll/ai-catalog";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AIConfigModelRow } from "@/components/ai-config-model-row";
import {
  getModelOptionsForRole,
  getRolePickerRows,
  isSourceRoleSupported,
  providerRoleDefault,
} from "@/components/ai-config-role-models.logic";
import type {
  ModelSelection,
  ProviderDefaultRoleModels,
  ProviderModelSource,
  RoleModelOverrides,
  RoleModelSelections,
  RoleValue,
} from "@/components/ai-config-role-models.logic";
import { isProviderValue } from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";
import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { useProviderLabel } from "@/components/use-provider-label";

type AIConfigRoleModelPickerProps = {
  compact?: boolean;
  disabled?: boolean;
  onModelChange: (role: RoleValue, selection: ModelSelection | null) => void;
  providers: readonly ProviderModelSource[];
  roleModels: RoleModelSelections | null;
  providerDefaultModels: ProviderDefaultRoleModels;
  customization?: {
    overrides: RoleModelOverrides;
    onReset: (role: RoleValue) => void;
  };
  children?: ReactNode;
};

export const AIConfigRoleModelPicker = ({
  compact = false,
  disabled = false,
  onModelChange,
  providers,
  roleModels,
  providerDefaultModels,
  customization,
  children,
}: AIConfigRoleModelPickerProps) => {
  const t = useTranslations("organization");
  const translate = useTranslations();
  const providerLabel = useProviderLabel();
  const descriptionId = useId();
  const rows =
    roleModels === null ? [] : getRolePickerRows({ providers, roleModels });

  return (
    <fieldset
      aria-describedby={compact ? undefined : descriptionId}
      className="flex min-w-0 flex-col gap-2"
    >
      <Label className="mb-1" render={<legend />}>
        {t("aiConfig.modelsPanel")}
      </Label>
      {!compact && (
        <p className="text-muted-foreground text-xs" id={descriptionId}>
          {t("aiConfig.modelsDescription")}
        </p>
      )}

      <div className="w-full overflow-hidden rounded-md border">
        {rows.map((row) => {
          const roleLabel = t(`aiConfig.roles.${row.role}`);
          const selection = row.selection;
          const providerOptions = providers
            .filter((source) => isSourceRoleSupported(source, row.role))
            .map(({ provider }) => provider);
          const unavailableProviders = providers
            .filter((source) => !isSourceRoleSupported(source, row.role))
            .map(({ provider }) => provider);
          const selectedProvider = selection?.provider;
          const selectedSource = providers.find(
            ({ provider }) => provider === selectedProvider,
          );
          const defaultEntry = selectedProvider
            ? providerRoleDefault(selectedProvider, row.role)
            : undefined;
          // Azure's options are the deployments listed on its row, named as
          // in Azure; the catalog's are its model ids.
          const modelOptions = selectedSource
            ? getModelOptionsForRole({
                source: selectedSource,
                role: row.role,
              }).map((modelId) => ({
                modelId,
                provider: selectedSource.provider,
              }))
            : [];
          const selectedModelOption = selection
            ? (modelOptions.find(
                (option) =>
                  option.provider === selection.provider &&
                  option.modelId === selection.modelId,
              ) ?? null)
            : null;

          return (
            <AIConfigModelRow
              key={row.role}
              label={roleLabel}
              compact={compact}
            >
              {providerOptions.length > 0 && (
                <>
                  <Select
                    disabled={disabled || providerOptions.length === 0}
                    onValueChange={(value) => {
                      if (!isProvider(value, providerOptions)) {
                        return;
                      }
                      const source = providers.find(
                        ({ provider }) => provider === value,
                      );
                      if (
                        source !== undefined &&
                        isTanStackDeploymentAIProvider(source.provider)
                      ) {
                        // No default deployment: start from the first listed.
                        const modelId = getModelOptionsForRole({
                          source,
                          role: row.role,
                        }).at(0);
                        onModelChange(
                          row.role,
                          modelId === undefined
                            ? null
                            : { provider: source.provider, modelId },
                        );
                        return;
                      }
                      const providerDefaults = providerDefaultModels.find(
                        ({ provider }) => provider === value,
                      );
                      if (providerDefaults === undefined) {
                        panic(
                          "AI defaults response omitted an offered provider",
                        );
                      }
                      onModelChange(
                        row.role,
                        providerDefaults.defaultModels[row.role],
                      );
                    }}
                    value={selectedProvider}
                  >
                    <SelectTrigger
                      aria-label={t("aiConfig.providerForRole", {
                        role: roleLabel,
                      })}
                      className="min-w-0"
                    >
                      <SelectValue
                        placeholder={t("aiConfig.addProviderFirst")}
                      />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {providerOptions.map((provider) => (
                        <SelectItem key={provider} value={provider}>
                          {providerLabel(provider)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>

                  <Combobox<ModelSelection>
                    autoHighlight
                    disabled={disabled || !selectedProvider}
                    filter={matchesComboboxItem}
                    items={modelOptions}
                    itemToStringLabel={(option) => option.modelId}
                    onInputValueChange={(value) => {
                      if (!value.trim()) {
                        onModelChange(row.role, null);
                      }
                    }}
                    onValueChange={(option) => {
                      if (!option) {
                        return;
                      }

                      onModelChange(row.role, option);
                    }}
                    value={selectedModelOption}
                  >
                    <ComboboxInput
                      aria-invalid={!row.selection}
                      aria-label={t("aiConfig.modelForRole", {
                        role: roleLabel,
                      })}
                      className="min-w-0"
                      placeholder={t("aiConfig.modelIdPlaceholder")}
                      showClear={Boolean(row.selection)}
                      triggerLabel={translate("common.showOptions")}
                      clearLabel={translate("common.clearSelection")}
                    />
                    <ComboboxPopup>
                      <ComboboxList>
                        {(option: ModelSelection) => (
                          <ComboboxItem
                            key={`${option.provider}:${option.modelId}`}
                            value={option}
                          >
                            <TruncatedText>{option.modelId}</TruncatedText>
                          </ComboboxItem>
                        )}
                      </ComboboxList>
                      <ComboboxEmpty>
                        {t("aiConfig.noModelResults")}
                      </ComboboxEmpty>
                    </ComboboxPopup>
                  </Combobox>
                </>
              )}
              {unavailableProviders.map((provider) => (
                <p
                  key={provider}
                  className="text-muted-foreground text-xs wrap-anywhere sm:col-span-3"
                >
                  {t("aiConfig.roleUnavailable", {
                    provider: providerLabel(provider),
                  })}
                </p>
              ))}
              {customization && defaultEntry?.kind === "default" && (
                <div className="flex min-w-0 items-start justify-between gap-2 sm:col-span-3">
                  <div className="min-w-0 text-xs">
                    <p>
                      {Object.hasOwn(customization.overrides, row.role)
                        ? translate("common.custom")
                        : t("aiConfig.usingDefaults")}
                    </p>
                    <p className="text-muted-foreground wrap-anywhere">
                      {translate(defaultEntry.rationaleKey)}
                    </p>
                  </div>
                  {Object.hasOwn(customization.overrides, row.role) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      disabledReason={translate("common.saving")}
                      onClick={() => customization.onReset(row.role)}
                    >
                      {translate("common.resetToDefault")}
                    </Button>
                  )}
                </div>
              )}
            </AIConfigModelRow>
          );
        })}
        {children}
      </div>
    </fieldset>
  );
};

const isProvider = (
  value: string | null,
  providers: readonly ProviderValue[],
): value is ProviderValue =>
  value !== null && isProviderValue(value) && providers.includes(value);
