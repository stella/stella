import { useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";

import { OTPPanelBody } from "@/components/auth/otp-panel";
import { SignInPanel } from "@/components/auth/sign-in-panel";
import { detached } from "@/lib/detached";
import { fetchDevOtp } from "@/lib/dev-otp";
import { afterSignInNavigation, normalizeRedirectTo } from "@/lib/redirect";

type SignInDialogProps = {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  redirectTo: string;
};

type SignInDialogStep =
  | { status: "sign-in" }
  | {
      status: "otp";
      email: string;
      devOtp: string | null;
      signInAttempt: string;
    };

export const SignInDialog = ({
  onOpenChange,
  open,
  redirectTo: requestedRedirectTo,
}: SignInDialogProps) => {
  const t = useTranslations();
  // Callers pass the current href. The route schemas check it again, but the
  // dialog also hands it to the social providers' callback URL.
  const redirectTo = normalizeRedirectTo(requestedRedirectTo);
  const navigate = useNavigate();
  const [step, setStep] = useState<SignInDialogStep>({ status: "sign-in" });

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      setStep({ status: "sign-in" });
    }
  };

  const showOtpStep = async (email: string, signInAttempt: string) => {
    // Transition immediately; the dev OTP fills in once it arrives so a slow or
    // unreachable dev API never blocks the OTP screen. The panel is keyed by the
    // code, so it remounts and picks up the prefill when it lands.
    setStep({ status: "otp", email, devOtp: null, signInAttempt });
    const devOtp = await fetchDevOtp(email);
    setStep((prev) =>
      prev.status === "otp" && prev.email === email
        ? {
            status: "otp",
            email,
            devOtp,
            signInAttempt: prev.signInAttempt,
          }
        : prev,
    );
  };

  const handleVerified = async () => {
    await navigate(afterSignInNavigation(redirectTo));
  };

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("session.signIn")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {step.status === "sign-in" ? (
            <SignInPanel
              redirectTo={redirectTo}
              showHeading={false}
              singleSignOn="offered"
              onOtpSent={({ email, signInAttempt }) => {
                detached(
                  showOtpStep(email, signInAttempt),
                  "sign-in-dialog.show-otp-step",
                );
              }}
            />
          ) : (
            <OTPPanelBody
              key={step.devOtp ?? "empty"}
              signInAttempt={step.signInAttempt}
              onSignInAttemptChange={(signInAttempt) => {
                setStep((prev) =>
                  prev.status === "otp"
                    ? {
                        status: "otp",
                        email: prev.email,
                        devOtp: prev.devOtp,
                        signInAttempt,
                      }
                    : prev,
                );
              }}
              email={step.email}
              initialOtp={step.devOtp ?? undefined}
              redirectTo={redirectTo}
              surface="dialog"
              onUseDifferentEmail={() => {
                setStep({ status: "sign-in" });
              }}
              onVerified={handleVerified}
              passwordStep="withheld"
            />
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};
