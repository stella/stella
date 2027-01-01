import { isSameClass } from "@/state/dictation-fallback";
import type { KeptView, TriedModel } from "@/state/kept-dictations";

/**
 * The way on a recording offers openly, its main button last. A model no
 * longer offered cannot succeed, so there only another one leads on, until
 * the person has picked one.
 */
export type WayOn = "retry" | "model-or-retry" | "model";

export const wayOnOf = (
  {
    refusedAgain,
    status,
    triedModel,
  }: Pick<KeptView, "refusedAgain" | "status" | "triedModel">,
  picked: TriedModel | undefined,
): WayOn => {
  if (status === "needs-model") {
    return picked !== undefined &&
      (picked.modelId !== triedModel.modelId ||
        !isSameClass(picked.modelClass, triedModel.modelClass))
      ? "retry"
      : "model";
  }
  return status === "unanswered" && refusedAgain ? "model-or-retry" : "retry";
};
