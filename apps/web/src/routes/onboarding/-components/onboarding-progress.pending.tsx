import type { ReactNode } from "react";

import { PendingText } from "@/components/pending-text";
import { StepProgress } from "@/components/step-progress";

import { ONBOARDING_PROGRESS_LABELS } from "./onboarding-steps.logic";

type StepLabel = (typeof ONBOARDING_PROGRESS_LABELS)[number];

const pendingLabel = (id: StepLabel) => (
  <PendingText id={id} barClassName="w-5 max-w-full" />
);

export const OnboardingProgressFace = ({
  currentStep,
  label = pendingLabel,
}: {
  currentStep: number;
  label?: (id: StepLabel) => ReactNode;
}) => (
  <StepProgress
    className="mb-6 [@media(min-height:700px)]:mb-10"
    currentStep={currentStep}
    steps={ONBOARDING_PROGRESS_LABELS.map((id) => ({
      key: id,
      label: label(id),
    }))}
  />
);
