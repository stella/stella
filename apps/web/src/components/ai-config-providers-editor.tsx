import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Field, FieldLabel } from "@stll/ui/field";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import {
  createProviderCredentialDraft,
  getAvailableProviderKeys,
  getNextAvailableProvider,
} from "@/components/ai-config-role-models.logic";
import type { ProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import { AzureEndpointField } from "@/components/ai-provider-azure-endpoint-field";
import { AIProviderKeyFields } from "@/components/ai-provider-key-fields";
import { OpenAICompatibleFields } from "@/components/ai-provider-openai-compatible-fields";
import { KEY_ROW_PROVIDER_KEYS } from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";

type AIConfigProvidersEditorProps = {
  disabled?: boolean;
  onProvidersChange: (providers: ProviderCredentialDraft[]) => void;
  providers: ProviderCredentialDraft[];
  /** The element that says why a provider turned its key down, if it did. */
  refusalIdOf: (provider: ProviderValue) => string | undefined;
};

export const AIConfigProvidersEditor = ({
  disabled = false,
  onProvidersChange,
  providers,
  refusalIdOf,
}: AIConfigProvidersEditorProps) => {
  const t = useTranslations("organization");
  const tCommon = useTranslations("common");
  const addableProvider = getNextAvailableProvider({
    offered: KEY_ROW_PROVIDER_KEYS,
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
      <div className="flex w-full items-center gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <FieldLabel>{t("aiConfig.providersPanel")}</FieldLabel>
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
            offered: KEY_ROW_PROVIDER_KEYS,
            providers,
          });
          return (
            <div
              className={cn(
                "grid items-center gap-x-2 gap-y-1 border-t p-2 first:border-t-0",
                providers.length > 1
                  ? "grid-cols-[minmax(5rem,0.7fr)_minmax(0,1fr)_auto]"
                  : "grid-cols-[minmax(5rem,0.7fr)_minmax(0,1fr)]",
              )}
              // oxlint-disable-next-line react/no-array-index-key -- ProviderCredentialDraft (shared across onboarding/settings/require-ai-key) has no id field; rows are fully controlled from the draft object with no uncontrolled local state, so index-assisted keys never mismatch rendered content. Adding an id would require a schema change across every call site.
              key={`${providerDraft.provider}-${index}`}
            >
              <AIProviderKeyFields
                disabled={disabled}
                draft={providerDraft}
                refusalId={refusalIdOf(providerDraft.provider)}
                onChange={(next) => updateProvider(index, next)}
                options={providerOptions}
              />

              {providers.length > 1 && (
                <Button
                  aria-label={t("aiConfig.removeProvider")}
                  disabled={disabled}
                  disabledReason={tCommon("saving")}
                  onClick={() => removeProvider(index)}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <Trash2Icon className="size-4" />
                </Button>
              )}
              <ProviderAddressFields
                draft={providerDraft}
                disabled={disabled}
                onChange={(next) => updateProvider(index, next)}
              />
            </div>
          );
        })}
      </div>
    </Field>
  );
};

type ProviderAddressFieldsProps = {
  draft: ProviderCredentialDraft;
  disabled: boolean;
  onChange: (draft: ProviderCredentialDraft) => void;
};

/** Where a key goes, for a provider the organization addresses itself. */
const ProviderAddressFields = ({
  draft,
  disabled,
  onChange,
}: ProviderAddressFieldsProps) => {
  switch (draft.provider) {
    case "azure_foundry":
      return (
        <div className="col-span-full pt-1">
          <AzureEndpointField
            draft={draft}
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      );
    case "openai_compatible":
      return (
        <div className="col-span-full pt-1">
          <OpenAICompatibleFields
            draft={draft}
            disabled={disabled}
            onChange={onChange}
          />
        </div>
      );
    case "anthropic":
    case "bedrock":
    case "google":
    case "mistral":
    case "openai":
    case "openrouter":
      return null;
    default:
      draft satisfies never;
      return panic("Unhandled provider row");
  }
};
