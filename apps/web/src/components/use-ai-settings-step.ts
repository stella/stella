import { useTranslations } from "use-intl";

import type { AISettingsFailureKind } from "@stll/api-contract/ai-errors";

import { aiSettingsFailureMessage } from "@/components/ai-settings-failure.logic";
import { useMayChangeAISettings } from "@/components/require-ai-key";
import { useProviderLabel } from "@/components/use-provider-label";

type AISettingsStepOptions = {
  /** What the AI settings fix, if they fix the failure. */
  kind: AISettingsFailureKind | null | undefined;
  provider: string | undefined;
};

/** What the reader is told to do in the AI settings, or null where the
 *  failure's own text stands: another failure, or a member who may not change
 *  them. */
export const useAISettingsStep = ({
  kind,
  provider,
}: AISettingsStepOptions): string | null => {
  const t = useTranslations();
  const labelProvider = useProviderLabel();
  const mayChangeAISettings = useMayChangeAISettings();
  if (!mayChangeAISettings || kind === null || kind === undefined) {
    return null;
  }
  const step = aiSettingsFailureMessage({ kind, labelProvider, provider });
  return step === null ? null : t(step.key, step.values);
};
