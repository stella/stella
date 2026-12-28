import { useTranslations } from "use-intl";

import { Text } from "@stll/ui/text";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import type { ProviderRefusal } from "@/components/ai-provider-refusal.logic";
import { ProviderSetupGuidanceNotice } from "@/components/provider-diagnostic-content";
import { useProviderLabel } from "@/components/use-provider-label";

/** Providers checked on an address and models as well as on their key, so a
 *  failure does not blame the key alone. */
const IS_CHECKED_ON_ADDRESS = {
  anthropic: false,
  azure_foundry: true,
  bedrock: false,
  google: false,
  mistral: false,
  openai: false,
  openai_compatible: true,
  openrouter: false,
} as const satisfies Record<ProviderValue, boolean>;

/**
 * What a provider said no to when its settings were checked or saved, in
 * stella's words and its own. Every place that takes a key shows it beside
 * the fields that change it. Phrasing elements only, so a toast can hold it.
 */
export const AIProviderRefusal = ({
  code,
  id,
  message,
  provider,
}: ProviderRefusal & {
  /** `providerRefusalId`, where a key field on the page points here. */
  id?: string;
}) => {
  const t = useTranslations("organization.aiConfig");
  const providerLabel = useProviderLabel();
  return (
    <span className="flex min-w-0 flex-col gap-0.5" id={id} role="alert">
      {code === null ? (
        <Text variant="error">
          {IS_CHECKED_ON_ADDRESS[provider]
            ? t("openAICompatible.checkFailed")
            : t("providerKeyInvalid", { provider: providerLabel(provider) })}
        </Text>
      ) : (
        <ProviderSetupGuidanceNotice code={code} />
      )}
      {message === null ? null : (
        <Text className="wrap-anywhere whitespace-pre-wrap" variant="caption">
          <bdi>{message}</bdi>
        </Text>
      )}
    </span>
  );
};
