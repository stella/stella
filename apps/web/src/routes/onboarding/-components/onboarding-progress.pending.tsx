import type { ReactNode } from "react";

import { StepProgress } from "@stll/ui/step-progress";

import { PendingText } from "@/components/pending-text";
import { ONBOARDING_PROGRESS_LABELS } from "@/components/setup/onboarding-steps.logic";
import { ThemeLanguagePickerPending } from "@/components/theme-language-picker.pending";

type StepLabel = (typeof ONBOARDING_PROGRESS_LABELS)[number];

const pendingLabel = (id: StepLabel) => (
  <PendingText id={id} barClassName="w-5 max-w-full" />
);

/** The steps, and at the end of their row how the app looks and speaks. */
export const OnboardingProgressFace = ({
  currentStep,
  label = pendingLabel,
  picker,
}: {
  currentStep: number;
  label?: (id: StepLabel) => ReactNode;
  picker?: ReactNode;
}) => (
  <div className="flex items-center gap-3">
    <StepProgress
      className="flex-1"
      currentStep={currentStep}
      steps={ONBOARDING_PROGRESS_LABELS.map((id) => ({
        key: id,
        label: label(id),
      }))}
    />
    {picker ?? <ThemeLanguagePickerPending />}
  </div>
);
