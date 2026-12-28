import { ButtonFace } from "@stll/ui/control-face";
import { SetupFooterRow, SetupHeading } from "@stll/ui/setup-frame";

import { PendingText, PendingTextBar } from "@/components/pending-text";
import { SetupPageShell } from "@/components/setup/onboarding-layout.pending";
import type { SetupPageShellProps } from "@/components/setup/onboarding-layout.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

export const JoinedShell = (props: Omit<SetupPageShellProps, "light">) => (
  <SetupPageShell {...props} light="download" />
);

export const JoinedPending = framePendingView(() => (
  <JoinedShell picture={null}>
    <SetupHeading
      reason={<PendingText id="onboarding.appsSubtitle" barClassName="w-64" />}
      title={<PendingText id="onboarding.appsTitle" barClassName="w-48" />}
    />
    <SetupFooterRow>
      {/* What leads depends on the device and on what it has already. */}
      <ButtonFace size="default" variant="default">
        <PendingTextBar className="w-36" />
      </ButtonFace>
    </SetupFooterRow>
  </JoinedShell>
));
