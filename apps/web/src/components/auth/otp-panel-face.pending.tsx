import type { PropsWithChildren } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";

import { InboxQuickJumpPending } from "@/components/auth/inbox-quick-jump-face";
import { OTPEmailText } from "@/components/auth/otp-panel-text";
import { PendingText, useIntlMounted } from "@/components/pending-text";

import { EMAIL_CODE_LENGTH } from "./code-length.logic";
import {
  CodeEntryPending,
  CodeStepLayout,
} from "./code-verification-face.pending";

/**
 * The professional-use statement, in the panel; with `placement="frame"` the
 * surrounding sign-in page frame shows it instead.
 */
export const OTPProfessionalUseStatement = ({
  children,
  placement = "panel",
}: PropsWithChildren<{ placement?: "panel" | "frame" }>) =>
  placement === "panel" && (
    <p className="text-foreground-muted mt-4 text-xs">{children}</p>
  );

/** The code step of the sign-in page before its page has loaded. */
export const OTPPanelPending = ({ email }: { email: string }) => {
  const intlMounted = useIntlMounted();
  return (
    <CodeStepLayout
      choices={
        <>
          <ButtonFace size="default" variant="ghost">
            <PendingText barClassName="w-28" id="auth.useDifferentEmail" />
          </ButtonFace>
          <ButtonFace size="default" variant="ghost">
            <PendingText barClassName="w-20" id="common.sendAgain" />
          </ButtonFace>
        </>
      }
      entry={<CodeEntryPending length={EMAIL_CODE_LENGTH} />}
      inbox={<InboxQuickJumpPending email={email} />}
      line={
        intlMounted ? (
          <OTPEmailText email={email} id="auth.codeSentTo" />
        ) : (
          <FaceLabelPending className="w-72 max-w-full" />
        )
      }
      title={<PendingText barClassName="w-52" id="auth.checkYourEmail" />}
    />
  );
};
