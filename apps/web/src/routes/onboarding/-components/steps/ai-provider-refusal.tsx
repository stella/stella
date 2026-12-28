import { useTranslations } from "use-intl";

import { Text } from "@stll/ui/text";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { useProviderLabel } from "@/components/use-provider-label";

/** What the provider said no to, in stella's words and its own, beside the
 *  fields that change it. */
export const AIProviderRefusal = ({
  provider,
  refusal,
}: {
  provider: ProviderValue;
  refusal: string | null;
}) => {
  const t = useTranslations("organization.aiConfig");
  const providerLabel = useProviderLabel();
  return (
    <div className="flex flex-col gap-0.5" role="alert">
      <Text variant="error">
        {/* A server is checked on its address and models as well as its key,
            so its failure does not blame the key alone. */}
        {provider === "openai_compatible"
          ? t("openAICompatible.checkFailed")
          : t("providerKeyInvalid", { provider: providerLabel(provider) })}
      </Text>
      {refusal === null ? null : (
        <Text variant="caption">
          <bdi>{refusal}</bdi>
        </Text>
      )}
    </div>
  );
};
