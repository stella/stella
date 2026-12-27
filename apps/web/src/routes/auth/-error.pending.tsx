import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { ButtonFace, FaceLabelPending, InputFace } from "@stll/ui/control-face";

import {
  SIGN_IN_CREDENTIAL_INPUT_SIZE,
  SignInHeading,
  SignInMessage,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import type { TranslationKey } from "@/i18n/types";
import { framePendingView } from "@/routes/-pending-view.logic";

import { codeRecoveryTitleId, isCodeRecoveryError } from "./-error.logic";

/** The step that proves the email address with a code. */
export const RecoveryEmailStep = ({
  title,
  line,
  email,
  submit,
}: {
  title: ReactNode;
  line: ReactNode;
  email: ReactNode;
  submit: ReactNode;
}) => (
  <SignInStepShell
    heading={
      <SignInHeading line={line} lineState="visible-reserved" title={title} />
    }
  >
    {email}
    {submit}
  </SignInStepShell>
);

export const authErrorDescriptionId = (error: string | undefined) =>
  (error === "temporarily_unavailable" || error === "server_error"
    ? "auth.error.providerUnavailable"
    : "auth.error.generic") satisfies TranslationKey;

export const AuthErrorPending = framePendingView(() => {
  const error = useSearch({
    strict: false,
    shouldThrow: false,
    select: (search) => search.error,
  });

  if (isCodeRecoveryError(error)) {
    return (
      <RecoveryEmailStep
        title={
          <PendingText id={codeRecoveryTitleId(error)} barClassName="w-12" />
        }
        line={<FaceLabelPending className="w-full" />}
        email={
          <InputFace size={SIGN_IN_CREDENTIAL_INPUT_SIZE}>
            <PendingText id="auth.emailPlaceholder" barClassName="w-32" />
          </InputFace>
        }
        submit={
          <ButtonFace className="w-full" size="lg" variant="default">
            <PendingText id="auth.continueWithEmail" barClassName="w-32" />
          </ButtonFace>
        }
      />
    );
  }

  return (
    <SignInMessage
      title={<PendingText id="auth.error.title" barClassName="w-40" />}
      line={
        <PendingText id={authErrorDescriptionId(error)} barClassName="w-44" />
      }
      actions={
        <ButtonFace size="default" variant="default">
          <PendingText id="common.tryAgain" barClassName="w-20" />
        </ButtonFace>
      }
    />
  );
});
