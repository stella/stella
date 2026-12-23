import { Fragment, useRef, ViewTransition } from "react";
import type { FragmentInstance, ReactNode } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { OnboardingProgress } from "@/routes/onboarding/-components/onboarding-progress";

import { OnboardingLayoutShell } from "./onboarding-layout.pending";
import { onboardingGlass, onboardingStepIndex } from "./onboarding-steps.logic";
import type { OnboardingStep } from "./onboarding-steps.logic";

import "./onboarding-layout.css";

export const ONBOARDING_TRANSITION_TYPE = {
  forward: "onboarding-forward",
  backward: "onboarding-backward",
} as const;

const STEP_TRANSITION_CLASS = {
  default: "none",
  [ONBOARDING_TRANSITION_TYPE.forward]: "onboarding-step-forward",
  [ONBOARDING_TRANSITION_TYPE.backward]: "onboarding-step-backward",
} as const satisfies Record<
  | "default"
  | (typeof ONBOARDING_TRANSITION_TYPE)[keyof typeof ONBOARDING_TRANSITION_TYPE],
  string
>;

type OnboardingLayoutProps = {
  children: ReactNode;
  picture: ReactNode;
  step: OnboardingStep;
};

/** One step of the wizard, moving in the direction the person goes. */
export const OnboardingLayout = ({
  children,
  picture,
  step,
}: OnboardingLayoutProps) => {
  const scrolled = useRef<HTMLDivElement>(null);

  // A step starts at its top, wherever the last one was left.
  useLayoutSyncEffect(() => {
    scrolled.current?.scrollTo({ top: 0 });
    scrolled.current?.lastElementChild?.scrollTo({ top: 0 });
  }, [step]);

  return (
    <OnboardingLayoutShell
      glass={onboardingGlass(step)}
      header={<OnboardingProgress currentStep={onboardingStepIndex(step)} />}
      picture={picture}
      scrolledRef={scrolled}
    >
      <Fragment key={step} ref={focusStep}>
        <ViewTransition
          default="none"
          enter={STEP_TRANSITION_CLASS}
          exit={STEP_TRANSITION_CLASS}
        >
          {children}
        </ViewTransition>
      </Fragment>
    </OnboardingLayoutShell>
  );
};

/** Focuses the newly rendered step without moving the current viewport. */
const focusStep = (fragment: FragmentInstance | null) => {
  fragment?.focus({ preventScroll: true });
};
