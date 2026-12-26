import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";

import { AUTHENTICATOR_CODE_LENGTH } from "@/components/auth/code-length.logic";
import {
  CodeEntryPending,
  CodeStepLayout,
} from "@/components/auth/code-verification-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The second step: a code from the app, or a backup code in its place. */
export const TwoFactorShell = ({
  address,
  alternate,
  ...step
}: {
  title: ReactNode;
  line: ReactNode;
  entry: ReactNode;
  /** Back to the address this sign-in began with. */
  address: ReactNode;
  /** The other kind of code. */
  alternate: ReactNode;
}) => (
  <CodeStepLayout
    {...step}
    level={1}
    choices={
      <>
        {address}
        {alternate}
      </>
    }
  />
);

const TwoFactorPendingView = () => (
  <TwoFactorShell
    address={
      <ButtonFace size="default" variant="ghost">
        <PendingText barClassName="w-28" id="auth.useDifferentEmail" />
      </ButtonFace>
    }
    alternate={
      <ButtonFace size="default" variant="ghost">
        <PendingText barClassName="w-28" id="auth.twoFactor.useBackupCode" />
      </ButtonFace>
    }
    entry={<CodeEntryPending length={AUTHENTICATOR_CODE_LENGTH} />}
    line={
      <PendingText
        barClassName="w-64 max-w-full"
        id="auth.twoFactor.enterAuthenticatorCode"
      />
    }
    title={<PendingText barClassName="w-52" id="settings.account.enterOtp" />}
  />
);

export const TwoFactorPending = framePendingView(TwoFactorPendingView);
