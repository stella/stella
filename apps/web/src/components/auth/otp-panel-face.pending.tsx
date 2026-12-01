import type { PropsWithChildren, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
} from "@stll/ui/frame";
import { cn } from "@stll/ui/utils";

import { InboxQuickJumpPending } from "@/components/auth/inbox-quick-jump-face";
import { OTPEmailText } from "@/components/auth/otp-panel-text";
import { PendingText, useIntlMounted } from "@/components/pending-text";

import { EMAIL_CODE_LENGTH } from "./code-length.logic";
import {
  AuthCodeActionRow,
  AuthCodeVerificationPending,
} from "./code-verification-face.pending";

export const OTPPanelFrame = ({
  children,
  className,
}: PropsWithChildren<{ className?: string | undefined }>) => (
  <Frame className={cn("@container/otp-panel w-full max-w-md", className)}>
    {children}
  </Frame>
);

/**
 * The professional-use statement, in the panel; with `placement="frame"` the
 * surrounding sign-in page frame shows it instead.
 */
export const OTPProfessionalUseStatement = ({
  children,
  placement = "panel",
}: PropsWithChildren<{ placement?: "panel" | "frame" }>) =>
  placement === "panel" && (
    <p className="text-foreground-muted px-6 pt-6 text-xs">
      <span className="block min-h-[3lh] @max-[22rem]/otp-panel:min-h-[4lh] @max-[18rem]/otp-panel:min-h-[5lh]">
        {children}
      </span>
    </p>
  );

export const OTPPanelLayout = ({
  changeEmail,
  code,
  description,
  inbox,
  isBare,
  password,
  resend,
}: {
  /** The action that goes back to the email step, under the address. */
  changeEmail: ReactNode;
  code: ReactNode;
  description: ReactNode;
  inbox: ReactNode;
  isBare: boolean;
  /** A password form that stands in for the code, once chosen. */
  password?: ReactNode;
  resend: ReactNode;
}) => {
  const header = (
    <>
      <FrameDescription>{description}</FrameDescription>
      <div className="mt-1 text-sm">{changeEmail}</div>
      <div className="mt-2">{inbox}</div>
    </>
  );

  const body = (
    <>
      {password ?? code}
      <AuthCodeActionRow>{resend}</AuthCodeActionRow>
    </>
  );

  return isBare ? (
    <div className="flex flex-col gap-5">
      <div>{header}</div>
      <div>{body}</div>
    </div>
  ) : (
    <>
      <FrameHeader>{header}</FrameHeader>
      <FramePanel>{body}</FramePanel>
    </>
  );
};

export const OTPPanelPendingContent = ({
  email,
  isBare = false,
  professionalUse = "panel",
}: {
  email: string;
  /** Flat, without the panel's own surfaces, as on `OTPPanelBody`. */
  isBare?: boolean;
  /** Where the professional-use statement shows, as on `OTPPanelBody`. */
  professionalUse?: "panel" | "frame";
}) => {
  const intlMounted = useIntlMounted();
  return (
    <>
      <OTPProfessionalUseStatement placement={professionalUse}>
        {intlMounted ? (
          <PendingText id="auth.professionalUseStatement" />
        ) : (
          <span aria-hidden="true" className="grid">
            <FaceLabelPending className="w-full" />
            <FaceLabelPending className="w-full" />
            <FaceLabelPending className="w-3/5" />
            <span className="hidden @max-[22rem]/otp-panel:flex">
              <FaceLabelPending className="w-1/2" />
            </span>
            <span className="hidden @max-[18rem]/otp-panel:flex">
              <FaceLabelPending className="w-1/3" />
            </span>
          </span>
        )}
      </OTPProfessionalUseStatement>
      <OTPPanelLayout
        code={<AuthCodeVerificationPending length={EMAIL_CODE_LENGTH} />}
        description={
          intlMounted ? (
            <OTPEmailText
              address="own-line"
              email={email}
              id="auth.weSentCodeTo"
            />
          ) : (
            <span aria-hidden="true" className="grid">
              <FaceLabelPending className="w-36 max-w-full" />
              <FaceLabelPending className="w-48 max-w-full" />
            </span>
          )
        }
        changeEmail={
          <ButtonFace size="inline" variant="link">
            <PendingText barClassName="w-28" id="auth.useDifferentEmail" />
          </ButtonFace>
        }
        inbox={<InboxQuickJumpPending email={email} />}
        isBare={isBare}
        resend={
          <ButtonFace
            // The resend link names the address, so it wraps rather than overflow.
            className="max-w-full justify-center text-center [overflow-wrap:anywhere]"
            layout="wrap"
            size="sm"
            variant="link"
          >
            {intlMounted ? (
              <span>
                <OTPEmailText email={email} id="auth.resendCode" />
              </span>
            ) : (
              <FaceLabelPending className="w-52 max-w-full" />
            )}
          </ButtonFace>
        }
      />
    </>
  );
};
