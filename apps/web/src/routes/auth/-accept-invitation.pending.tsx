import { ButtonFace } from "@stll/ui/control-face";
import { SETUP_FOOTER_CLASS_NAME, SetupHeading } from "@stll/ui/setup-frame";
import { cn } from "@stll/ui/utils";

import { PendingTextBar } from "@/components/pending-text";
import { SetupPageShell } from "@/components/setup/onboarding-layout.pending";
import type { SetupPageShellProps } from "@/components/setup/onboarding-layout.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

export const InvitationShell = (props: Omit<SetupPageShellProps, "light">) => (
  <SetupPageShell {...props} light="organization" />
);

/** The invitation's answer decides every word, so none is shown before it. */
export const InvitationPending = framePendingView(() => (
  <InvitationShell picture={null}>
    <SetupHeading
      reason={<PendingTextBar className="w-52" />}
      title={<PendingTextBar className="w-48" />}
    />
    <div className={cn(SETUP_FOOTER_CLASS_NAME, "justify-end")}>
      <ButtonFace size="default" variant="default">
        <PendingTextBar className="w-11" />
      </ButtonFace>
    </div>
  </InvitationShell>
));
