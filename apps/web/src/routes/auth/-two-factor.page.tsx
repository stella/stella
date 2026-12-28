import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { getRouteApi, useLocation, useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DialogFormState } from "@stll/ui/dialog";
import { Input } from "@stll/ui/input";

import { CodeEntry, VerifyButton } from "@/components/auth/code-entry";
import { AUTHENTICATOR_CODE_LENGTH } from "@/components/auth/code-length.logic";
import { CODE_STEP_LINE_ID } from "@/components/auth/code-verification-face.pending";
import { SignInMessage } from "@/components/auth/sign-in-panel-face.pending";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { HTTP_TOO_MANY_REQUESTS } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { transformUnknownError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";

import { signInAgainTarget } from "./-two-factor.logic";
import { TwoFactorShell } from "./-two-factor.pending";

const routeApi = getRouteApi("/auth/two-factor");

/** The first step's proof ran out, so no code can finish this sign-in. */
const SIGN_IN_EXPIRED_CODE = "INVALID_TWO_FACTOR_COOKIE";

type TwoFactorMode = "totp" | "backupCode";

export function TwoFactorPage() {
  const t = useTranslations();
  const analytics = useAnalytics();
  const invalidateSession = useInvalidateSession();
  const [mode, setMode] = useState<TwoFactorMode>("totp");
  const [totp, setTotp] = useState("");
  const [backupCode, setBackupCode] = useState("");
  const [expired, setExpired] = useState(false);
  const navigate = useNavigate();
  const { linkProvider, redirectTo } = routeApi.useSearch({
    select: (search) => ({
      linkProvider: search.linkProvider,
      redirectTo: search.redirectTo,
    }),
  });
  const request = useLocation({
    select: ({ hash, searchStr }) => ({ hash, searchStr }),
  });

  const verifyTwoFactor = useMutation({
    mutationFn: async (input: { code: string; mode: TwoFactorMode }) => {
      const { error } =
        input.mode === "totp"
          ? await authClient.twoFactor.verifyTotp({
              code: input.code,
            })
          : await authClient.twoFactor.verifyBackupCode({
              code: input.code,
            });

      if (error) {
        const failure = toAuthClientError(error);
        if (input.mode === "totp") {
          setTotp("");
        } else {
          setBackupCode("");
        }
        if (error.code === SIGN_IN_EXPIRED_CODE) {
          setExpired(true);
        } else if (error.status !== HTTP_TOO_MANY_REQUESTS) {
          let message = t("errors.actionFailed");
          if (error.code === "INVALID_CODE") {
            message = t("auth.twoFactor.invalidCode");
          } else if (error.code === "INVALID_BACKUP_CODE") {
            message = t("auth.twoFactor.invalidBackupCode");
          }
          notifyUserError(failure, message);
        }
        readQueryResult(Result.err(failure));
      }

      // The redirect target's `beforeLoad` (see routes/auth/two-factor.tsx)
      // redirects away as soon as `context.session` resolves, mirroring the
      // email-OTP step (routes/auth/otp.tsx + otp-panel.tsx).
      const refreshed = await Result.tryPromise({
        try: async () => await invalidateSession.mutateAsync(),
        catch: transformUnknownError,
      });
      if (refreshed.isErr()) {
        notifyUserError(refreshed.error, t("errors.actionFailed"));
      }
      readQueryResult(refreshed);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "TwoFactorPanel:failure",
        scope: { type: "handler", handlerId: "TwoFactorPanel:failure" },
      });
    },
  });

  const handleSwitchMode = (nextMode: TwoFactorMode) => {
    setMode(nextMode);
    setTotp("");
    setBackupCode("");
  };

  const signInAgain = () =>
    detached(
      navigate(signInAgainTarget({ ...request, linkProvider, redirectTo })),
      "two-factor.sign-in-again",
    );

  if (expired) {
    return (
      <SignInMessage
        role="alert"
        actions={
          <Button onClick={signInAgain} size="lg">
            {t("session.signIn")}
          </Button>
        }
        line={t("auth.twoFactor.expiredDescription")}
        title={t("auth.twoFactor.expired")}
      />
    );
  }

  const verifying = {
    disabled: verifyTwoFactor.isPending,
    disabledReason: t("common.verifying"),
  };
  const withApp = mode === "totp";

  return (
    <>
      <DialogFormState
        dirty={totp !== "" || backupCode !== ""}
        onDiscard={() => {
          setTotp("");
          setBackupCode("");
          setMode("totp");
        }}
      />
      <TwoFactorShell
        address={
          <Button {...verifying} onClick={signInAgain} variant="ghost">
            {t("auth.useDifferentEmail")}
          </Button>
        }
        alternate={
          <Button
            {...verifying}
            onClick={() => handleSwitchMode(withApp ? "backupCode" : "totp")}
            variant="ghost"
          >
            {withApp
              ? t("auth.twoFactor.useBackupCode")
              : t("auth.twoFactor.useAuthenticatorApp")}
          </Button>
        }
        entry={
          withApp ? (
            <CodeEntry
              length={AUTHENTICATOR_CODE_LENGTH}
              onChange={setTotp}
              onSubmit={(code) =>
                verifyTwoFactor.mutate({ code, mode: "totp" })
              }
              pending={verifyTwoFactor.isPending}
              value={totp}
            />
          ) : (
            <>
              <Input
                aria-describedby={CODE_STEP_LINE_ID}
                aria-label={t("auth.twoFactor.backupCodeTitle")}
                autoFocus
                dir="ltr"
                onChange={(event) => setBackupCode(event.target.value.trim())}
                size="lg"
                value={backupCode}
              />
              <VerifyButton
                missing={
                  backupCode === ""
                    ? t("auth.twoFactor.enterBackupCode")
                    : undefined
                }
                onClick={() =>
                  verifyTwoFactor.mutate({
                    code: backupCode,
                    mode: "backupCode",
                  })
                }
                pending={verifyTwoFactor.isPending}
              />
            </>
          )
        }
        line={
          withApp
            ? t("auth.twoFactor.enterAuthenticatorCode")
            : t("auth.twoFactor.enterBackupCode")
        }
        title={
          withApp
            ? t("settings.account.enterOtp")
            : t("auth.twoFactor.backupCodeTitle")
        }
      />
    </>
  );
}
