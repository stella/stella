import type { DesktopDictationModels } from "@stll/api-contract/desktop-dictation-transcription";

import { classOf } from "@/state/dictation-fallback";
import type { DictationPreferences } from "@/state/dictation-preferences";

type Model = DesktopDictationModels["models"][number];
export type ModelChoice = Pick<
  DictationPreferences,
  "modelId" | "modelClass" | "modelNotice"
>;

// A missing provider must never qualify another model for fallback. Keep
// the disclosure separately so withdrawal cannot erase it either.
export const modelChoice = (model: Model | null): ModelChoice => {
  const modelClass = model ? classOf(model) : null;
  return {
    modelId: model?.id ?? null,
    modelClass,
    modelNotice:
      model && !modelClass
        ? {
            retainsData: model.retainsData === true,
            outsideRegion: model.outsideRegion === true,
          }
        : undefined,
  };
};

export const modelDisclosure = (
  model: Model | undefined,
  saved: ModelChoice | null,
  unknownProvider: string,
) => {
  const notice = model ?? saved?.modelClass ?? saved?.modelNotice;
  const name =
    model?.provider ??
    model?.displayName ??
    saved?.modelClass?.provider ??
    unknownProvider;
  return {
    retention: notice?.retainsData ? name : undefined,
    outsideRegion: notice?.outsideRegion === true,
  };
};
