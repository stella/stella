import type { ReactNode } from "react";

import {
  SignInChoices,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";

/** The step that signs a second device in: as whom, and where. */
export const HandoffShell = ({
  title,
  account,
  confirm,
  cancel,
}: {
  title: ReactNode;
  account: ReactNode;
  confirm: ReactNode;
  cancel: ReactNode;
}) => (
  <SignInStepShell
    heading={
      <SignInHeading
        line={account}
        lineState="visible-reserved"
        title={title}
      />
    }
  >
    {confirm}
    <SignInChoices>{cancel}</SignInChoices>
  </SignInStepShell>
);
