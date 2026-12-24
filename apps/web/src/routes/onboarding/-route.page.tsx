import { OnboardingWizard } from "./-components/onboarding-wizard";
import { OnboardingPageShell } from "./-route.pending";

export function OnboardingPage() {
  return (
    <OnboardingPageShell>
      <OnboardingWizard />
    </OnboardingPageShell>
  );
}
