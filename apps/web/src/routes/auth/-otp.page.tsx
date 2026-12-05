import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { OTPPanelBody } from "@/components/auth/otp-panel";
import { SIGN_IN_MODE } from "@/components/auth/sign-in-mode";
import { SignInHeading } from "@/components/auth/sign-in-panel-face.pending";
import { detached } from "@/lib/detached";
import { afterSignInNavigation } from "@/lib/redirect";

import { OTPRouteShell } from "./-otp.pending";

const route = getRouteApi("/auth/otp");

export function OTPPage() {
  const t = useTranslations();
  const navigate = useNavigate();
  const navigateOtp = route.useNavigate();
  const { redirectTo, mode, signInAttempt } = route.useSearch({
    select: (s) => ({
      redirectTo: s.redirectTo,
      mode: s.mode,
      signInAttempt: s.signInAttempt,
    }),
  });
  const email = route.useRouteContext({ select: (c) => c.otpEmail });
  const devOtp = route.useLoaderData({ select: (d) => d.devOtp });

  const handleUseDifferentEmail = async () => {
    await navigate({
      to: mode === SIGN_IN_MODE.reauthenticate ? "/auth/reauth" : "/auth",
      search: { redirectTo },
      replace: true,
    });
  };

  const handleVerified = async () => {
    await navigate(afterSignInNavigation(redirectTo));
  };

  return (
    <OTPRouteShell heading={<SignInHeading title={t("session.signIn")} />}>
      <OTPPanelBody
        signInAttempt={signInAttempt}
        email={email}
        initialOtp={devOtp ?? undefined}
        professionalUse="frame"
        surface="bare"
        onUseDifferentEmail={() =>
          detached(handleUseDifferentEmail(), "otp.use-different-email")
        }
        onSignInAttemptChange={(nextAttempt) =>
          detached(
            navigateOtp({
              search: (prev) => ({ ...prev, signInAttempt: nextAttempt }),
              replace: true,
            }),
            "otp.sign-in-attempt",
          )
        }
        onVerified={handleVerified}
        passwordStep="offered"
        redirectTo={redirectTo}
      />
    </OTPRouteShell>
  );
}
