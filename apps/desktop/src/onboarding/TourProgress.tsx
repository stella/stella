import { useTranslations } from "use-intl";

import { StepProgress } from "@stll/ui/step-progress";

import type { OnboardingSnapshot, OnboardingStep } from "./onboarding-types";

/** The steps that ask for something; the welcome and the end only frame
 *  them. */
type NamedStep = Exclude<OnboardingStep, "done" | "welcome">;

/** A step is named as the feature it sets up is named elsewhere. */
const STEP_LABELS = {
  activity: "onboarding.howActivity",
  connect: "settings.account",
  dictation: "onboarding.howDictation",
  tryIt: "onboarding.howClipboard",
} as const satisfies Record<NamedStep, string>;

const isNamedStep = (step: OnboardingStep): step is NamedStep =>
  step !== "welcome" && step !== "done";

/** Where the tour is, drawn as setup on the web draws it. */
export const TourProgress = ({
  snapshot: { step, steps },
}: {
  snapshot: OnboardingSnapshot;
}) => {
  const t = useTranslations();
  if (step === "welcome") {
    return null;
  }
  const named = steps.filter(isNamedStep);
  return (
    <StepProgress
      className="mb-8 gap-3"
      currentStep={isNamedStep(step) ? named.indexOf(step) : named.length}
      steps={named.map((name) => ({ key: name, label: t(STEP_LABELS[name]) }))}
    />
  );
};
