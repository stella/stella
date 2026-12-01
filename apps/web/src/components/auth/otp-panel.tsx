import { useState } from "react";
import type { ReactNode } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import type { SignInCodeFailureReason } from "@stll/api-contract/email-delivery";
import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DialogFormState } from "@stll/ui/dialog";
import { FrameDescription } from "@stll/ui/frame";
import { InputOTP, InputOTPSlot } from "@stll/ui/input-otp";
import { stellaToast } from "@stll/ui/toast";
import { cn } from "@stll/ui/utils";

import { InboxQuickJump } from "@/components/auth/inbox-quick-jump";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { usePulse } from "@/hooks/use-pulse";
import { updateUserResource } from "@/lib/account/update-user";
import { useAnalytics } from "@/lib/analytics/provider";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import {
  authClient,
  HTTP_TOO_MANY_REQUESTS,
  isTwoFactorRedirect,
} from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { COMMON_TIMEZONES } from "@/lib/timezones";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  accessResetProviders,
  isSocialProvider,
  socialProviderName,
} from "./access-reset.logic";
import type { SocialProvider } from "./access-reset.logic";
import { EMAIL_CODE_LENGTH } from "./code-length.logic";
import {
  AuthCodeSlots,
  AuthCodeVerification,
} from "./code-verification-face.pending";
import { newSignInAttempt, signInAttemptHeaders } from "./email-delivery.logic";
import {
  OTPPanelFrame,
  OTPPanelLayout,
  OTPProfessionalUseStatement,
} from "./otp-panel-face.pending";
import {
  EmailDeliveryFailureText,
  OTPEmailText,
  renderEmail,
} from "./otp-panel-text";
import { PasswordStepForm } from "./password-sign-in-form";
import {
  SIGN_IN_CODE_DELIVERY_WINDOW_MS,
  signInCodeDeliveryOptions,
} from "./sign-in-code-delivery";
import { socialProviderFlags } from "./sign-in-deployment.logic";
import { resolveSignInOptions } from "./sign-in-panel.logic";

/**
 * A password in place of the code: offered for every address alike when the
 * deployment signs anyone in with one, so the step never tells whether this
 * address has a password.
 */
type OTPPasswordOption =
  | { type: "unavailable" }
  | { type: "offered"; onUse: () => void }
  | { type: "active"; form: ReactNode; onUseCode: () => void };

const PASSWORD_UNAVAILABLE: OTPPasswordOption = { type: "unavailable" };

type OTPPanelProps = {
  className?: string;
  email: string;
  // Dev-only: the mirrored code is prefilled so sign-in does not require
  // copying it from the email. Always undefined in production.
  initialOtp?: string | undefined;
  redirectTo: string;
  surface?: "frame" | "bare";
  /**
   * Where the professional-use statement shows: in the panel, or in the
   * surrounding sign-in page frame (the code step of the full sign-in page).
   */
  professionalUse?: "panel" | "frame";
  onUseDifferentEmail?: () => void;
  onVerified?: () => void | Promise<void>;
  /**
   * `offered`: the code step offers signing in with a password instead.
   * `withheld` where the caller's own step must follow verification (the
   * account-linking error page connects its provider, the sign-in dialog
   * resumes the action): a password sign-in navigates on its own and would
   * skip that step.
   */
  passwordStep: "offered" | "withheld";
  linkProvider?: SocialProvider | undefined;
  /**
   * The attempt id the code request that opened this panel carried. While
   * the code can be used, the panel asks whether that request's own code
   * mail bounced, and if so explains why instead of saying a code was sent.
   */
  signInAttempt?: string | undefined;
  /**
   * A code sent again names a new attempt; the owner of `signInAttempt`
   * keeps it, so a reload or remount follows the new code's mail.
   */
  onSignInAttemptChange?: (signInAttempt: string) => void;
};

const OTP_EXPIRED_MESSAGE = "OTP expired";

type VerifyOtpError = {
  status?: number | undefined;
  message?: string | undefined;
};

// Thrown instead of the raw signIn error once its toast has already been
// shown, so `onError` below can tell "already surfaced" apart from an
// unreported failure (network drop, session-refresh error, …) without
// blanket-skipping every AuthClientError/APIError that reaches it.
class AlreadyToastedError extends TaggedError("AlreadyToastedError")<{
  message: string;
  cause: unknown;
}> {}

export const OTPPanel = ({
  className,
  surface = "frame",
  ...props
}: OTPPanelProps) => {
  const body = <OTPPanelBody {...props} surface={surface} />;
  if (surface === "bare") {
    return <div className={cn("w-full", className)}>{body}</div>;
  }
  return <OTPPanelFrame className={className}>{body}</OTPPanelFrame>;
};

/**
 * The code step's password choice: offered when the deployment signs anyone
 * in with a password, for every address alike; once chosen, the password
 * field stands in for the code field. Never offered where the caller
 * withholds it (see `OTPPanelProps.passwordStep`).
 */
const usePasswordStep = ({
  email,
  redirectTo,
  passwordStep,
}: {
  email: string;
  redirectTo: string;
  passwordStep: OTPPanelProps["passwordStep"];
}): OTPPasswordOption => {
  const capabilities = queryView(useQuery(authCapabilitiesOptions));
  const signInOptions =
    capabilities.type === "items"
      ? resolveSignInOptions({
          authCapabilities: capabilities.items,
          socialProviderFlags,
        })
      : null;
  const passwordOffered =
    passwordStep === "offered" &&
    signInOptions !== null &&
    (signInOptions.showLocalPassword || signInOptions.showReviewPasswordSignIn);
  const [method, setMethod] = useState<"code" | "password">("code");
  if (!passwordOffered) {
    return PASSWORD_UNAVAILABLE;
  }
  if (method === "code") {
    return { type: "offered", onUse: () => setMethod("password") };
  }
  return {
    type: "active",
    form: <PasswordStepForm email={email} redirectTo={redirectTo} />,
    onUseCode: () => setMethod("code"),
  };
};

export const OTPPanelBody = ({
  email,
  initialOtp,
  redirectTo,
  surface = "frame",
  professionalUse = "panel",
  onUseDifferentEmail,
  onVerified,
  passwordStep,
  linkProvider,
  signInAttempt: initialSignInAttempt,
  onSignInAttemptChange,
}: Omit<OTPPanelProps, "className">) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const passwordOption = usePasswordStep({
    email,
    redirectTo,
    passwordStep,
  });
  const [otp, setOtp] = useState(initialOtp ?? "");
  const [signInAttempt, setSignInAttempt] = useState(() => ({
    attempt: initialSignInAttempt,
    pollUntil:
      Temporal.Now.instant().epochMilliseconds +
      SIGN_IN_CODE_DELIVERY_WINDOW_MS,
  }));
  const delivery = queryView(
    useQuery(signInCodeDeliveryOptions(signInAttempt)),
  );
  // The follow-up only adds an explanation; when it fails, the panel keeps
  // saying a code was sent and the failure is reported.
  useQueryViewError(delivery, "OTPPanel:delivery");
  const deliveryFailure =
    delivery.type === "items" && delivery.items.status === "failed"
      ? delivery.items.reason
      : undefined;
  const [resetConfirmation, setResetConfirmation] = useState<{
    otp: string;
    providers: string[];
  } | null>(null);
  const invalidateSession = useInvalidateSession();
  const isOtpComplete = otp.length === EMAIL_CODE_LENGTH;
  const { isPulsing: isOtpPulsing, pulse: pulseOtp } = usePulse(600);

  // A closure over `t` (not a parameter) so its type is never written out:
  // annotating a parameter as `ReturnType<typeof useTranslations>` blows up
  // overload resolution against the full namespaced-key union badly enough
  // to hit TS's type-complexity ceiling (TS2590) at the call site below.
  //
  // Takes the already-converted `cause` (not the raw signIn error) for the
  // fallback branch: `userErrorFromThrown` only ever surfaces a vetted,
  // localized message, never the untrusted raw `error.message` from the
  // server response.
  const verifyErrorTitle = (error: VerifyOtpError, cause: unknown): string => {
    if (error.status === HTTP_TOO_MANY_REQUESTS) {
      return t("auth.rateLimitExceeded");
    }
    if (error.message === OTP_EXPIRED_MESSAGE) {
      return t("auth.oneTimeCodeExpired");
    }
    return userErrorFromThrown(cause, t("errors.actionFailed"));
  };

  const handleUseDifferentEmail = () => {
    if (onUseDifferentEmail) {
      onUseDifferentEmail();
      return;
    }

    detached(
      navigate({
        to: "/auth",
        search: { redirectTo },
        replace: true,
      }),
      "otp-panel.navigate",
    );
  };

  const resendOtp = useMutation({
    mutationFn: async () => {
      const attempt = newSignInAttempt();
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: "sign-in",
        fetchOptions: { headers: signInAttemptHeaders(attempt) },
      });

      if (error) {
        notifyUserError(
          toAuthClientError(error),
          error.status === HTTP_TOO_MANY_REQUESTS
            ? t("auth.rateLimitExceeded")
            : userErrorFromThrown(
                toAuthClientError(error),
                t("errors.actionFailed"),
              ),
        );
        throw toAuthClientError(error);
      }

      setOtp("");
      // The new code's own mail is followed from now on; an earlier
      // attempt's bounce no longer describes it.
      setSignInAttempt({
        attempt,
        pollUntil:
          Temporal.Now.instant().epochMilliseconds +
          SIGN_IN_CODE_DELIVERY_WINDOW_MS,
      });
      onSignInAttemptChange?.(attempt);
      stellaToast.add({
        description: t("auth.checkSpamHint"),
        title: t("auth.codeSentAgain"),
        type: "success",
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "OTPPanel:failure",
        scope: { type: "handler", handlerId: "OTPPanel:failure" },
      });
    },
  });

  const verifyOtp = useMutation({
    mutationFn: async ({
      email: emailArg,
      otp: otpArg,
      confirmReset,
    }: {
      email: string;
      otp: string;
      confirmReset?: true;
    }) => {
      const { data: signInData, error: signInError } = await authClient.$fetch(
        "/sign-in/email-otp",
        {
          method: "POST",
          body: {
            email: emailArg,
            otp: otpArg,
            // This panel shows the statement; a new account is
            // created accepted only when it is the current one.
            [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
              PROFESSIONAL_USE_STATEMENT_VERSION,
            ...(confirmReset ? { confirmReset } : {}),
          },
        },
      );

      if (signInError) {
        const providers = accessResetProviders(signInError);
        if (providers !== null) {
          setResetConfirmation({ otp: otpArg, providers });
          return;
        }
        setResetConfirmation(null);
        setOtp("");
        const cause = toAuthClientError(signInError);
        const title = verifyErrorTitle(signInError, cause);
        notifyUserError(cause, title);
        throw new AlreadyToastedError({ message: title, cause });
      }

      setResetConfirmation(null);
      if (isTwoFactorRedirect(signInData)) {
        await invalidateSession.mutateAsync();
        await navigate({
          to: "/auth/two-factor",
          search: { redirectTo, linkProvider },
        });
        return;
      }

      authClient
        .getSession()
        .then(async ({ data: freshSession }) => {
          if (freshSession?.user.timezoneId !== "UTC") {
            return;
          }
          const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
          const timezones: readonly string[] = COMMON_TIMEZONES;
          if (timezones.includes(browserTz)) {
            const updated = await updateUserResource({
              queryClient,
              input: { timezoneId: browserTz },
              owner: {
                userId: freshSession.user.id,
                organizationId:
                  freshSession.session.activeOrganizationId ?? null,
              },
            });
            if (Result.isError(updated)) {
              throw updated.error;
            }
          }
          return;
        })
        .catch((error: unknown) => {
          analytics.captureError(error, {
            fingerprintKey: "OTPPanel.mutationFn:failure",
            scope: {
              type: "handler",
              handlerId: "OTPPanel.mutationFn:failure",
            },
          });
        });

      await invalidateSession.mutateAsync();
      await onVerified?.();
    },
    onError: (error) => {
      analytics.captureError(
        AlreadyToastedError.is(error) ? error.cause : error,
        {
          fingerprintKey: "OTPPanel:failure-2",
          scope: { type: "handler", handlerId: "OTPPanel:failure-2" },
        },
      );
      // Only the structured sign-in error already toasted a message in the
      // mutationFn (marked by AlreadyToastedError); every other throw
      // reaching here — network failures, a session-refresh error from
      // invalidateSession, an onVerified failure — has never been surfaced,
      // so it always gets a toast.
      if (AlreadyToastedError.is(error)) {
        return;
      }
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  return (
    <>
      <DialogFormState
        dirty={otp !== (initialOtp ?? "")}
        onDiscard={() => setOtp(initialOtp ?? "")}
      />
      <OTPProfessionalUseStatement placement={professionalUse}>
        {t("auth.professionalUseStatement")}
      </OTPProfessionalUseStatement>
      {resetConfirmation ? (
        <div className="flex flex-col gap-4 p-6">
          <FrameDescription>
            {t.rich("auth.accessReset.description", {
              identity: renderEmail,
              providers: resetConfirmation.providers
                .map((provider) => {
                  if (isSocialProvider(provider)) {
                    return socialProviderName(provider);
                  }
                  if (provider === "credential") {
                    return t("auth.password");
                  }
                  return provider;
                })
                .join(", "),
            })}
          </FrameDescription>
          <Button
            className="w-full"
            loading={verifyOtp.isPending}
            disabled={verifyOtp.isPending}
            disabledReason={t("common.verifying")}
            onClick={() =>
              verifyOtp.mutate({
                email,
                otp: resetConfirmation.otp,
                confirmReset: true,
              })
            }
          >
            {t("auth.continueWithEmail")}
          </Button>
          <Button
            className="w-full"
            variant="ghost"
            disabled={verifyOtp.isPending}
            disabledReason={t("common.verifying")}
            onClick={handleUseDifferentEmail}
          >
            {t("common.cancel")}
          </Button>
        </div>
      ) : (
        <OTPPanelContent
          deliveryFailure={deliveryFailure}
          email={email}
          isOtpComplete={isOtpComplete}
          isOtpPulsing={isOtpPulsing}
          isBare={surface === "bare"}
          onOtpChange={setOtp}
          onResend={() => resendOtp.mutate()}
          onSubmit={(code = otp) => {
            if (code.length !== EMAIL_CODE_LENGTH) {
              pulseOtp();
              return;
            }
            verifyOtp.mutate({ email, otp: code });
          }}
          onUseDifferentEmail={handleUseDifferentEmail}
          otp={otp}
          password={passwordOption}
          resendPending={resendOtp.isPending}
          verifyPending={verifyOtp.isPending}
        />
      )}
    </>
  );
};

/** What the step asks for: the code sent (or why it bounced), or the password. */
const OTPStepDescription = ({
  deliveryFailure,
  email,
  step,
}: {
  deliveryFailure: SignInCodeFailureReason | undefined;
  email: string;
  step: "code" | "password";
}) => {
  if (step === "password") {
    return (
      <OTPEmailText
        address="own-line"
        email={email}
        id="auth.enterPasswordFor"
      />
    );
  }
  if (deliveryFailure === undefined) {
    return (
      <OTPEmailText address="own-line" email={email} id="auth.weSentCodeTo" />
    );
  }
  return (
    <span className="text-destructive" role="alert">
      <EmailDeliveryFailureText email={email} reason={deliveryFailure} />
    </span>
  );
};

export const OTPPanelContent = ({
  deliveryFailure,
  email,
  isOtpComplete,
  isOtpPulsing,
  isBare,
  otp,
  password = PASSWORD_UNAVAILABLE,
  resendPending,
  verifyPending,
  onOtpChange,
  onResend,
  onSubmit,
  onUseDifferentEmail,
}: {
  password?: OTPPasswordOption;
  deliveryFailure?: SignInCodeFailureReason | undefined;
  email: string;
  isOtpComplete: boolean;
  isOtpPulsing: boolean;
  isBare: boolean;
  otp: string;
  resendPending: boolean;
  verifyPending: boolean;
  onOtpChange: (otp: string) => void;
  onResend: () => void;
  onSubmit: (otp?: string) => void;
  onUseDifferentEmail: () => void;
}) => {
  const t = useTranslations();

  return (
    <OTPPanelLayout
      code={
        <AuthCodeVerification
          input={
            <InputOTP
              autoFocus
              containerClassName={cn(
                "rounded-md",
                isOtpPulsing && "ring-primary ring-2",
              )}
              maxLength={EMAIL_CODE_LENGTH}
              onChange={onOtpChange}
              onComplete={(code: string) => {
                onOtpChange(code);
                onSubmit(code);
              }}
              value={otp}
            >
              <AuthCodeSlots length={EMAIL_CODE_LENGTH} Slot={InputOTPSlot} />
            </InputOTP>
          }
          verify={
            <Button
              aria-disabled={!isOtpComplete || undefined}
              className={cn(!isOtpComplete && "cursor-not-allowed opacity-64")}
              disabled={verifyPending}
              disabledReason={t("common.verifying")}
              loading={verifyPending}
              onClick={() => onSubmit()}
            >
              {t("common.verify")}
            </Button>
          }
        />
      }
      password={password.type === "active" ? password.form : undefined}
      description={
        <OTPStepDescription
          deliveryFailure={deliveryFailure}
          email={email}
          step={password.type === "active" ? "password" : "code"}
        />
      }
      changeEmail={
        <Button
          disabled={verifyPending || resendPending}
          disabledReason={
            verifyPending ? t("common.verifying") : t("auth.sendingCode")
          }
          onClick={onUseDifferentEmail}
          size="inline"
          variant="link"
        >
          {t("auth.useDifferentEmail")}
        </Button>
      }
      inbox={
        password.type === "active" ? null : <InboxQuickJump email={email} />
      }
      isBare={isBare}
      resend={
        password.type === "active" ? (
          <Button
            disabled={verifyPending}
            disabledReason={t("common.verifying")}
            onClick={password.onUseCode}
            size="sm"
            variant="link"
          >
            {t("auth.useEmailCode")}
          </Button>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-x-4">
            <Button
              className="max-w-full justify-center text-center [overflow-wrap:anywhere]"
              layout="wrap"
              disabled={verifyPending || resendPending}
              disabledReason={
                verifyPending ? t("common.verifying") : t("auth.sendingCode")
              }
              loading={resendPending}
              onClick={onResend}
              size="sm"
              variant="link"
            >
              {/* Keep the label and email in one flex item so the button's gap
              does not add space before the address. */}
              <span>
                <OTPEmailText email={email} id="auth.resendCode" />
              </span>
            </Button>
            {password.type === "offered" && (
              <Button
                disabled={verifyPending}
                disabledReason={t("common.verifying")}
                onClick={password.onUse}
                size="sm"
                variant="link"
              >
                {t("auth.usePassword")}
              </Button>
            )}
          </div>
        )
      }
    />
  );
};
