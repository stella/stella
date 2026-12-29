import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  asksForKey,
  canKeepSavedKey,
  createProviderCredentialDraft,
  needsKeyRetyped,
  withSavedKey,
} from "@/components/ai-config-role-models.logic";
import type { ProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import { isProviderValue } from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";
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

type AIProviderKeyFieldsProps = {
  disabled?: boolean;
  draft: ProviderCredentialDraft;
  /** The element that says why the provider turned the key down, if it did. */
  refusalId?: string | undefined;
  onChange: (draft: ProviderCredentialDraft) => void;
  /** The providers to pick from, the draft's own among them. */
  options: readonly ProviderValue[];
};

/** A provider and its key as two cells of one row, which the caller lays
 *  out. What a provider needs beyond a key comes after them. */
export const AIProviderKeyFields = ({
  disabled = false,
  draft,
  refusalId,
  onChange,
  options,
}: AIProviderKeyFieldsProps) => {
  const t = useTranslations("organization");
  const tCommon = useTranslations("common");
  const providerLabel = useProviderLabel();
  const savedKey = draft.apiKeyMasked;
  const hasSavedKey = savedKey !== undefined;

  return (
    <>
      <Select
        disabled={disabled}
        onValueChange={(value) => {
          if (!isProviderValue(value)) {
            return;
          }

          onChange({
            ...createProviderCredentialDraft(value),
            apiKey: "",
            apiKeyMasked: undefined,
            replacingKey: true,
          });
        }}
        value={draft.provider}
      >
        <SelectTrigger aria-label={t("aiConfig.provider")} className="min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {options.map((provider) => (
            <SelectItem key={provider} value={provider}>
              {providerLabel(provider)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>

      <div className="min-w-0">
        {asksForKey(draft) || !hasSavedKey ? (
          <div className="flex min-w-0 items-center gap-2">
            <SecretInput
              aria-describedby={refusalId}
              aria-invalid={refusalId !== undefined || needsKeyRetyped(draft)}
              aria-label={
                hasSavedKey ? t("aiConfig.newApiKey") : t("aiConfig.apiKey")
              }
              autoComplete="off"
              disabled={disabled}
              disabledReason={tCommon("saving")}
              onChange={(event) =>
                onChange({
                  ...draft,
                  apiKey: event.target.value,
                  replacingKey: true,
                  keyEntry: undefined,
                })
              }
              placeholder={
                hasSavedKey
                  ? t("aiConfig.newApiKey")
                  : API_KEY_PLACEHOLDER[draft.provider]
              }
              value={draft.apiKey}
            />
            {canKeepSavedKey(draft) && (
              <Button
                disabled={disabled}
                disabledReason={tCommon("saving")}
                onClick={() => onChange(withSavedKey(draft))}
                size="sm"
                type="button"
                variant="ghost"
              >
                {tCommon("cancel")}
              </Button>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <TruncatedText className="bg-muted text-muted-foreground flex-1 rounded-sm border px-2 py-1 font-mono text-xs">
              {t("aiConfig.apiKeySaved", { key: savedKey })}
            </TruncatedText>
            <Button
              disabled={disabled}
              disabledReason={tCommon("saving")}
              onClick={() =>
                onChange({ ...draft, apiKey: "", replacingKey: true })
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
    </>
  );
};
