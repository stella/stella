import { useTranslations } from "use-intl";

import { providerLabel } from "@/components/ai-providers.logic";
import type { ProviderValue } from "@/components/ai-providers.logic";

/** Names an AI provider in the reader's language. */
export const useProviderLabel = () => {
  const t = useTranslations("organization.aiConfig");
  return (provider: ProviderValue): string =>
    providerLabel(provider, (key) => t(key));
};
