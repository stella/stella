import { useTranslations } from "use-intl";

import { providerLabel } from "@/components/ai-config-role-models.logic";
import type { ProviderValue } from "@/components/ai-config-role-models.logic";

/** Names an AI provider in the reader's language. */
export const useProviderLabel = () => {
  const t = useTranslations("organization.aiConfig");
  return (provider: ProviderValue): string =>
    providerLabel(provider, (key) => t(key));
};
