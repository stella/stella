import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  createProviderCredentialDraft,
  getAvailableProviderKeys,
  getNextAvailableProvider,
  isProviderDraftReadyToCheck,
  isProviderValue,
  PROVIDER_KEYS,
} from "@/components/ai-config-role-models.logic";
import type {
  ProviderCredentialDraft,
  ProviderValue,
} from "@/components/ai-config-role-models.logic";
import { OpenAICompatibleFields } from "@/components/ai-provider-openai-compatible-fields";
import { SecretInput } from "@/components/secret-input";
import { useProviderLabel } from "@/components/use-provider-label";

const API_KEY_PLACEHOLDER = {
  google: "AIza...",
  anthropic: "sk-ant-...",
  openai: "sk-proj-...",
  openrouter: "sk-or-v1-...",
  mistral: "...",
  bedrock: "...",
  azure_foundry: "...",
  openai_compatible: "...",
} as const satisfies Record<ProviderValue, string>;

/*
 * The editor offers the catalog providers and an OpenAI-compatible server,
 * whose base URL and models it edits beside the key. An Azure AI Foundry row
 * needs its deployment families, which the organization's AI settings page
 * edits; a stored Azure row still shows here under its own name.
 */
const OFFERED_PROVIDERS = [...PROVIDER_KEYS, "openai_compatible"] as const;

export type ProviderRowStatus =
  "idle" | "checking" | "valid" | "invalid" | "saved";

type AIConfigProvidersEditorProps = {
  compact?: boolean;
  disabled?: boolean;
  onProvidersChange: (providers: ProviderCredentialDraft[]) => void;
  providers: ProviderCredentialDraft[];
  // Optional inline-save UX for the onboarding flow. When supplied,
  // the editor renders a Save button per row so the user explicitly
  // confirms each key before validation/network requests fire.
  onSaveRow?: (index: number) => void;
  rowStatuses?: ProviderRowStatus[];
};

export const AIConfigProvidersEditor = ({
  compact = false,
  disabled = false,
  onProvidersChange,
  providers,
  onSaveRow,
  rowStatuses,
}: AIConfigProvidersEditorProps) => {
  const t = useTranslations("organization");
  const tCommon = useTranslations("common");
  const providerLabel = useProviderLabel();
  const addableProvider = getNextAvailableProvider({
    offered: OFFERED_PROVIDERS,
    providers,
  });
  const canAddProvider = addableProvider !== null;

  const updateProvider = (
    index: number,
    nextProvider: ProviderCredentialDraft,
  ) => {
    onProvidersChange(
      providers.map((provider, providerIndex) =>
        providerIndex === index ? nextProvider : provider,
      ),
    );
  };

  const addProvider = () => {
    if (!addableProvider) {
      return;
    }
    onProvidersChange([
      ...providers,
      createProviderCredentialDraft(addableProvider),
    ]);
  };

  const removeProvider = (index: number) => {
    onProvidersChange(
      providers.filter((_, providerIndex) => providerIndex !== index),
    );
  };

  return (
    <Field>
      <div className="flex w-full items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <FieldLabel>{t("aiConfig.providersPanel")}</FieldLabel>
          {!compact && (
            <FieldDescription>
              {t("aiConfig.providersDescription")}
            </FieldDescription>
          )}
        </div>
        <Button
          disabled={disabled || !canAddProvider}
          disabledReason={
            disabled ? tCommon("saving") : t("aiConfig.allProvidersAdded")
          }
          className="ms-auto shrink-0"
          onClick={addProvider}
          size="sm"
          type="button"
          variant="ghost"
        >
          <PlusIcon className="size-4" />
          {t("aiConfig.addProvider")}
        </Button>
      </div>

      <div className="w-full overflow-hidden rounded-md border">
        {providers.map((providerDraft, index) => {
          const providerOptions = getAvailableProviderKeys({
            currentProvider: providerDraft.provider,
            offered: OFFERED_PROVIDERS,
            providers,
          });
          const savedKey = providerDraft.apiKeyMasked;
          const hasSavedKey = savedKey !== undefined;
          const showKeyInput = providerDraft.replacingKey || !hasSavedKey;

          if (compact) {
            const rowStatus: ProviderRowStatus = rowStatuses?.[index] ?? "idle";
            const showSaveButton =
              onSaveRow !== undefined &&
              isProviderDraftReadyToCheck(providerDraft) &&
              rowStatus !== "saved" &&
              rowStatus !== "valid";
            return (
              <div
                className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 gap-y-1 border-t p-2 first:border-t-0 sm:grid-cols-[minmax(5rem,0.7fr)_minmax(0,1fr)_auto] sm:items-center"
                // oxlint-disable-next-line react/no-array-index-key -- ProviderCredentialDraft (shared across onboarding/settings/require-ai-key) has no id field; rows are fully controlled from the draft object with no uncontrolled local state, so index-assisted keys never mismatch rendered content. Adding an id would require a schema change across every call site.
                key={`${providerDraft.provider}-${index}`}
              >
                <Select
                  disabled={disabled}
                  onValueChange={(value) => {
                    if (!isProviderValue(value)) {
                      return;
                    }

                    updateProvider(index, {
                      ...createProviderCredentialDraft(value),
                      apiKey: "",
                      apiKeyMasked: undefined,
                      replacingKey: true,
                    });
                  }}
                  value={providerDraft.provider}
                >
                  <SelectTrigger
                    aria-label={t("aiConfig.provider")}
                    className="min-w-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {providerOptions.map((provider) => (
                      <SelectItem key={provider} value={provider}>
                        {providerLabel(provider)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>

                <div className="min-w-0">
                  {showKeyInput ? (
                    <SecretInput
                      aria-label={
                        hasSavedKey
                          ? t("aiConfig.newApiKey")
                          : t("aiConfig.apiKey")
                      }
                      autoComplete="off"
                      disabled={disabled}
                      disabledReason={tCommon("saving")}
                      onChange={(event) =>
                        updateProvider(index, {
                          ...providerDraft,
                          apiKey: event.target.value,
                          replacingKey: true,
                        })
                      }
                      placeholder={
                        hasSavedKey
                          ? t("aiConfig.newApiKey")
                          : API_KEY_PLACEHOLDER[providerDraft.provider]
                      }
                      value={providerDraft.apiKey}
                    />
                  ) : (
                    <div className="flex min-w-0 items-center gap-2">
                      <TruncatedText className="bg-muted text-muted-foreground flex-1 rounded-sm border px-2 py-1 font-mono text-xs">
                        {t("aiConfig.apiKeySaved", { key: savedKey })}
                      </TruncatedText>
                      <Button
                        disabled={disabled}
                        disabledReason={tCommon("saving")}
                        onClick={() =>
                          updateProvider(index, {
                            ...providerDraft,
                            apiKey: "",
                            replacingKey: true,
                          })
                        }
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {t("aiConfig.replaceKey")}
                      </Button>
                    </div>
                  )}
                </div>

                {showSaveButton ? (
                  <Button
                    className="justify-self-start"
                    disabled={disabled || rowStatus === "checking"}
                    disabledReason={
                      disabled ? tCommon("saving") : tCommon("verifying")
                    }
                    loading={rowStatus === "checking"}
                    onClick={() => onSaveRow(index)}
                    size="sm"
                    type="button"
                    variant={rowStatus === "invalid" ? "outline" : "default"}
                  >
                    {rowStatus === "invalid"
                      ? tCommon("retry")
                      : tCommon("save")}
                  </Button>
                ) : (
                  <Button
                    aria-label={t("aiConfig.removeProvider")}
                    disabled={disabled || providers.length === 1}
                    disabledReason={
                      disabled
                        ? tCommon("saving")
                        : t("aiConfig.requireProvider")
                    }
                    onClick={() => removeProvider(index)}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2Icon className="size-4" />
                  </Button>
                )}
                {providerDraft.provider === "openai_compatible" && (
                  <div className="col-span-full pt-1">
                    <OpenAICompatibleFields
                      draft={providerDraft}
                      disabled={disabled}
                      onChange={(next) => updateProvider(index, next)}
                    />
                  </div>
                )}
              </div>
            );
          }

          return (
            <div
              className="grid gap-3 border-t p-3 first:border-t-0"
              // oxlint-disable-next-line react/no-array-index-key -- ProviderCredentialDraft (shared across onboarding/settings/require-ai-key) has no id field; rows are fully controlled from the draft object with no uncontrolled local state, so index-assisted keys never mismatch rendered content. Adding an id would require a schema change across every call site.
              key={`${providerDraft.provider}-${index}`}
            >
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(8rem,0.85fr)_minmax(0,1fr)] sm:items-start">
                <Field className="min-w-0">
                  <FieldLabel>{t("aiConfig.provider")}</FieldLabel>
                  <Select
                    disabled={disabled}
                    onValueChange={(value) => {
                      if (!isProviderValue(value)) {
                        return;
                      }

                      updateProvider(index, {
                        ...createProviderCredentialDraft(value),
                        apiKey: "",
                        apiKeyMasked: undefined,
                        replacingKey: true,
                      });
                    }}
                    value={providerDraft.provider}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {providerOptions.map((provider) => (
                        <SelectItem key={provider} value={provider}>
                          {providerLabel(provider)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>

                <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 sm:pt-6">
                  {hasSavedKey && !providerDraft.replacingKey && (
                    <>
                      <TruncatedText className="bg-muted text-muted-foreground rounded-sm border px-2 py-1 font-mono text-xs">
                        {t("aiConfig.apiKeySaved", {
                          key: savedKey,
                        })}
                      </TruncatedText>
                      <Button
                        disabled={disabled}
                        disabledReason={tCommon("saving")}
                        onClick={() =>
                          updateProvider(index, {
                            ...providerDraft,
                            apiKey: "",
                            replacingKey: true,
                          })
                        }
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {t("aiConfig.replaceKey")}
                      </Button>
                    </>
                  )}

                  {hasSavedKey && providerDraft.replacingKey && (
                    <Button
                      disabled={disabled}
                      disabledReason={tCommon("saving")}
                      onClick={() =>
                        updateProvider(index, {
                          ...providerDraft,
                          apiKey: "",
                          replacingKey: false,
                        })
                      }
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {t("aiConfig.keepSavedKey")}
                    </Button>
                  )}

                  <Button
                    disabled={disabled || providers.length === 1}
                    disabledReason={
                      disabled
                        ? tCommon("saving")
                        : t("aiConfig.requireProvider")
                    }
                    onClick={() => removeProvider(index)}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2Icon className="size-4" />
                    {t("aiConfig.removeProvider")}
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {showKeyInput && (
                  <Field>
                    <FieldLabel>
                      {hasSavedKey
                        ? t("aiConfig.newApiKey")
                        : t("aiConfig.apiKey")}
                    </FieldLabel>
                    <SecretInput
                      autoComplete="off"
                      disabled={disabled}
                      disabledReason={tCommon("saving")}
                      onChange={(event) =>
                        updateProvider(index, {
                          ...providerDraft,
                          apiKey: event.target.value,
                          replacingKey: true,
                        })
                      }
                      placeholder={API_KEY_PLACEHOLDER[providerDraft.provider]}
                      value={providerDraft.apiKey}
                    />
                    {hasSavedKey && (
                      <p className="text-muted-foreground text-xs">
                        {t("aiConfig.newApiKeyDescription")}
                      </p>
                    )}
                  </Field>
                )}
              </div>
              {providerDraft.provider === "openai_compatible" && (
                <OpenAICompatibleFields
                  draft={providerDraft}
                  disabled={disabled}
                  onChange={(next) => updateProvider(index, next)}
                />
              )}
            </div>
          );
        })}
      </div>
    </Field>
  );
};
