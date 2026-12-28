import type { OnboardingSnapshot } from "./onboarding-types";

export type StepProps = {
  /** The first step has none. */
  onBack: (() => void) | undefined;
  onContinue: () => void;
  snapshot: OnboardingSnapshot;
};
