import { useState } from "react";
import type { ReactNode } from "react";

import { useMutation } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { socialProviderName } from "@/components/auth/access-reset.logic";
import type { SocialProvider } from "@/components/auth/access-reset.logic";
import {
  newSignInAttempt,
  signInAttemptHeaders,
} from "@/components/auth/email-delivery.logic";
import { OTPPanelBody } from "@/components/auth/otp-panel";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { afterSignInNavigation } from "@/lib/redirect";
import { emailSchema } from "@/lib/schema";

import { reportOAuthCallbackError } from "./-error-report";
import { codeRecoveryTitleId, isCodeRecoveryError } from "./-error.logic";
import {
  authErrorDescriptionId,
  AuthErrorShell,
  RecoveryEmailFields,
} from "./-error.pending";

const routeApi = getRouteApi("/auth/error");

export function AuthErrorPage() {
  const t = useTranslations();
  const search = routeApi.useSearch({
    select: ({ error, linkProvider, redirectTo }) => ({
      error,
      linkProvider,
      redirectTo,
    }),
  });
  const session = routeApi.useRouteContext({
    select: (context) => context.session,
  });
  const hint = routeApi.useLoaderData();
  useMountEffect(() => {
    reportOAuthCallbackError({
      errorCode: search.error,
      fallback: t("errors.actionFailed"),
    });
  });
  return <SocialRecoveryPanel {...search} signedIn={!!session} hint={hint} />;
}

const renderProvider = (chunks: ReactNode) => (
  <BidiText direction="ltr">{chunks}</BidiText>
);

type RecoveryStep =
  | { type: "email" }
  | {
      type: "otp";
      email: string;
      signInAttempt: string;
    }
  | { type: "connect"; provider: SocialProvider };

export const SocialRecoveryPanel = ({
  error,
  redirectTo,
  linkProvider,
  signedIn,
  hint,
}: {
  error?: string | undefined;
  redirectTo: string;
  linkProvider?: SocialProvider | undefined;
  signedIn: boolean;
  hint: { method: SocialProvider | null; provider: SocialProvider | null };
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  // Keep the consumed hint through session invalidation and the proof step. A
  // sign-in that starts again names the provider in its address instead.
  const [provider] = useState(hint.provider ?? linkProvider ?? null);
  const [method] = useState(hint.method);
  const [step, setStep] = useState<RecoveryStep>(
    signedIn && linkProvider
      ? { type: "connect", provider: linkProvider }
      : { type: "email" },
  );
  const [email, setEmail] = useState("");
  const finish = async () => await navigate(afterSignInNavigation(redirectTo));
  const onError = (cause: unknown) => {
    analytics.captureError(cause, {
      fingerprintKey: "SocialRecoveryPanel:cause",
      scope: { type: "handler", handlerId: "SocialRecoveryPanel:cause" },
    });
    notifyUserError(cause, t("errors.actionFailed"));
  };
  const sendCode = useMutation({
    mutationFn: async () => {
      const parsed = v.parse(emailSchema(t("validation.invalidEmail")), email);
      const signInAttempt = newSignInAttempt();
      const result = await authClient.emailOtp.sendVerificationOtp({
        email: parsed,
        type: "sign-in",
        fetchOptions: { headers: signInAttemptHeaders(signInAttempt) },
      });
      readQueryResult(
        result.error
          ? Result.err(toAuthClientError(result.error))
          : Result.ok(undefined),
      );
      setStep({ type: "otp", email: parsed, signInAttempt });
    },
    onError,
  });
  const connect = useMutation({
    mutationFn: async (selectedProvider: SocialProvider) => {
      const callback = new URL("/auth/organization", window.location.origin);
      callback.searchParams.set("redirectTo", redirectTo);
      const result = await authClient.linkSocial({
        provider: selectedProvider,
        callbackURL: callback.toString(),
      });
      readQueryResult(
        result.error
          ? Result.err(toAuthClientError(result.error))
          : Result.ok(undefined),
      );
    },
    onError,
  });
  const handleVerified = async () => {
    if (provider === null) {
      await finish();
      return;
    }
    setStep({ type: "connect", provider });
  };

  if (isCodeRecoveryError(error) && step.type === "otp") {
    return (
      <div className="w-full max-w-md">
        <OTPPanelBody
          signInAttempt={step.signInAttempt}
          onSignInAttemptChange={(signInAttempt) => {
            setStep({ type: "otp", email: step.email, signInAttempt });
          }}
          email={step.email}
          redirectTo={redirectTo}
          linkProvider={provider ?? undefined}
          onUseDifferentEmail={() => {
            setStep({ type: "email" });
            setEmail("");
          }}
          onVerified={handleVerified}
          passwordStep="withheld"
        />
      </div>
    );
  }

  if (isCodeRecoveryError(error) && step.type === "connect") {
    return (
      <AuthErrorShell
        title={t.rich("auth.socialLink.connect", {
          identity: renderProvider,
          provider: socialProviderName(step.provider),
        })}
        panel={
          <div className="flex flex-col gap-3">
            <Button
              className="w-full"
              loading={connect.isPending}
              disabled={connect.isPending}
              disabledReason={t("common.connecting")}
              onClick={() => connect.mutate(step.provider)}
            >
              {t.rich("auth.socialLink.connectButton", {
                identity: renderProvider,
                provider: socialProviderName(step.provider),
              })}
            </Button>
            <Button
              className="w-full"
              variant="ghost"
              disabled={connect.isPending}
              disabledReason={t("common.connecting")}
              onClick={() => detached(finish(), "social-link.skip")}
            >
              {t("auth.socialLink.skip")}
            </Button>
          </div>
        }
      />
    );
  }

  if (!isCodeRecoveryError(error)) {
    return (
      <AuthErrorShell
        title={t("auth.error.title")}
        description={t(authErrorDescriptionId(error))}
        panel={
          <Button
            className="w-full"
            onClick={() =>
              detached(
                navigate({ to: "/auth", search: { redirectTo } }),
                "auth-error.navigate",
              )
            }
          >
            {t("common.tryAgain")}
          </Button>
        }
      />
    );
  }

  let description: ReactNode = t("auth.emailConfirmation.description");
  if (error === "account_not_linked") {
    description = method
      ? t.rich("auth.socialLink.methodHint", {
          identity: renderProvider,
          method: socialProviderName(method),
        })
      : t("auth.socialLink.emailProof");
  }

  return (
    <AuthErrorShell
      title={t(codeRecoveryTitleId(error))}
      description={description}
      panel={
        <Form
          density="snug"
          onSubmit={(event) => {
            event.preventDefault();
            sendCode.mutate();
          }}
        >
          <RecoveryEmailFields
            email={
              <Input
                aria-label={t("common.email")}
                autoComplete="email"
                autoFocus
                dir="ltr"
                type="email"
                required
                placeholder={t("auth.emailPlaceholder")}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                disabled={sendCode.isPending}
              />
            }
            submit={
              <Button
                type="submit"
                className="w-full"
                loading={sendCode.isPending}
                disabled={
                  sendCode.isPending ||
                  !v.safeParse(emailSchema(t("validation.invalidEmail")), email)
                    .success
                }
                disabledReason={
                  sendCode.isPending
                    ? t("common.sending")
                    : t("validation.invalidEmail")
                }
              >
                {t("auth.continueWithEmail")}
              </Button>
            }
          />
        </Form>
      }
    />
  );
};
