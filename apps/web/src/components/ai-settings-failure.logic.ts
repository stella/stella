import type { AISettingsFailureKind } from "@stll/api-contract/ai-errors";

import { isProviderValue } from "@/components/ai-config-role-models.logic";
import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import type { TranslationKey } from "@/i18n/types";

/** What someone who may change the AI settings is told to do there. */
const AI_SETTINGS_FAILURE_KEYS = {
  provider_billing: "ai.accountFailure.billing",
  provider_credentials_rejected: "ai.accountFailure.key",
} as const satisfies Record<AISettingsFailureKind, TranslationKey>;

type AISettingsFailureMessageOptions = {
  kind: AISettingsFailureKind;
  labelProvider: (provider: ProviderValue) => string;
  /** The provider the failure names, if it names one. */
  provider: string | undefined;
};

/**
 * The next step for someone who may change the AI settings, or null where the
 * failure names no provider they could look for there: its general text says
 * more than a sentence without a name.
 */
export const aiSettingsFailureMessage = ({
  kind,
  labelProvider,
  provider,
}: AISettingsFailureMessageOptions) =>
  provider !== undefined && isProviderValue(provider)
    ? {
        key: AI_SETTINGS_FAILURE_KEYS[kind],
        values: { provider: labelProvider(provider) },
      }
    : null;
