import type { ReactNode } from "react";

import { framePendingView } from "@/routes/-pending-view.logic";

import {
  ONBOARDING_PICTURE_CLASS_NAME,
  OnboardingLayoutShell,
  SetupMain,
} from "./-components/onboarding-layout.pending";
import { OnboardingProgressFace } from "./-components/onboarding-progress.pending";
import {
  onboardingGlass,
  onboardingStepIndex,
} from "./-components/onboarding-steps.logic";
import { OnboardingSidebarFrame } from "./-components/sidebar-preview.pending";
import { OrganizationStepPending } from "./-components/steps/organization-step.pending";

export const OnboardingPageShell = ({ children }: { children: ReactNode }) => (
  <SetupMain>{children}</SetupMain>
);

export const OnboardingPending = framePendingView(() => (
  <OnboardingPageShell>
    <OnboardingLayoutShell
      glass={onboardingGlass("organization")}
      header={
        <OnboardingProgressFace
          currentStep={onboardingStepIndex("organization")}
        />
      }
      picture={
        <div className={ONBOARDING_PICTURE_CLASS_NAME}>
          <OnboardingSidebarFrame />
        </div>
      }
    >
      <OrganizationStepPending />
    </OnboardingLayoutShell>
  </OnboardingPageShell>
));
