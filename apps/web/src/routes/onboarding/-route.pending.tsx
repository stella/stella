import type { ReactNode } from "react";

import {
  ONBOARDING_PICTURE_CLASS_NAME,
  OnboardingLayoutShell,
  SetupMain,
} from "@/components/setup/onboarding-layout.pending";
import {
  onboardingGlass,
  onboardingStepIndex,
} from "@/components/setup/onboarding-steps.logic";
import { OnboardingSidebarFrame } from "@/components/setup/sidebar-preview.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

import { OnboardingProgressFace } from "./-components/onboarding-progress.pending";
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
