const LABEL_BY_STEP = {
  organization: "onboarding.stepOrganization",
  jurisdiction: "onboarding.stepCountries",
  ai: "onboarding.stepAi",
  invite: "onboarding.stepTeam",
  download: "onboarding.stepApps",
} as const;

export type OnboardingStep = keyof typeof LABEL_BY_STEP;

const ONBOARDING_STEPS = Object.keys(LABEL_BY_STEP);
export const ONBOARDING_PROGRESS_LABELS = Object.values(LABEL_BY_STEP);

export const onboardingStepIndex = (step: OnboardingStep) =>
  ONBOARDING_STEPS.indexOf(step);

/** The rays run heavy across the picture where setup opens and closes, and
 *  stay at its edges between. */
export const onboardingGlass = (step: OnboardingStep) => {
  const index = onboardingStepIndex(step);
  return {
    placement: index,
    variant:
      index === 0 || index === ONBOARDING_STEPS.length - 1 ? "heavy" : "calm",
  } as const;
};
