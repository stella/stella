import type { ReactElement, ReactNode } from "react";

import { ButtonFace, FaceLabelPending, InputFace } from "@stll/ui/control-face";
import { TextSeparator } from "@stll/ui/separator";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import { isAcceptInvitationRedirect } from "@/lib/redirect";

import { configuredSocialProviders } from "./sign-in-deployment.logic";
import { SIGN_IN_ENTRY_METHOD } from "./sign-in-panel.logic";
import type { SignInEntryMethod } from "./sign-in-panel.logic";

export const SIGN_IN_CREDENTIAL_INPUT_SIZE = "lg";

/**
 * The sign-in options, top to bottom: single sign-on, the social providers,
 * then the email step with its terms line. Every option is one full-width
 * control of the same height, so the column reads as one list.
 */
export const SignInPanelShell = ({
  heading,
  sso,
  social,
  beforeCredentials,
  bootstrap,
  credentials,
  alternate,
  terms,
  professionalUse,
  feedback,
  className,
}: {
  heading?: ReactNode;
  sso?: ReactNode;
  social:
    "pending" | Record<(typeof configuredSocialProviders)[number], ReactNode>;
  beforeCredentials?: ReactNode;
  bootstrap?: ReactNode;
  credentials?: ReactNode;
  alternate?: ReactNode;
  terms?: ReactNode;
  feedback?: ReactNode;
  professionalUse?: ReactNode;
  className?: string | undefined;
}) => (
  <div className={cn("flex w-full max-w-md flex-col gap-3", className)}>
    {heading}
    {sso}
    {configuredSocialProviders.length > 0 && (
      <div className="flex flex-col gap-3">
        {configuredSocialProviders.map((provider) => (
          <div
            className="min-h-11"
            data-auth-provider={provider}
            key={provider}
          >
            {social === "pending" ? (
              <ButtonFace
                className="w-full"
                size="lg"
                layout="wrap"
                variant="outline"
              >
                <FaceLabelPending className="w-40" />
              </ButtonFace>
            ) : (
              social[provider]
            )}
          </div>
        ))}
      </div>
    )}
    {beforeCredentials}
    {bootstrap}
    {credentials}
    {alternate}
    {feedback}
    {terms !== undefined && (
      <p className="text-foreground-muted text-center text-xs">{terms}</p>
    )}
    {professionalUse !== undefined &&
      professionalUse !== null &&
      professionalUse !== false && (
        <p className="text-foreground-muted text-xs">{professionalUse}</p>
      )}
  </div>
);

/** One sign-in step on its own: the heading and that step's single task. */
export const SignInStepShell = ({
  heading,
  children,
  className,
}: {
  heading?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
}) => (
  <div className={cn("flex w-full max-w-md flex-col gap-3", className)}>
    {heading}
    {children}
  </div>
);

export const SignInHeading = ({
  title,
  invitation,
  invitationState = "visible",
}: {
  title: ReactNode;
  invitation?: ReactNode;
  invitationState?: "visible" | "visible-reserved" | "hidden-reserved";
}) => (
  <div className="mb-3 flex flex-col gap-2">
    <h2
      className="text-foreground text-3xl leading-tight font-light tracking-tight"
      data-auth-heading=""
    >
      {title}
    </h2>
    {invitation !== undefined && invitation !== null && (
      <p
        aria-hidden={invitationState === "hidden-reserved" || undefined}
        className={cn(
          "text-muted-foreground text-sm",
          invitationState !== "visible" && "min-h-10 max-sm:min-h-15",
          invitationState === "hidden-reserved" && "invisible",
        )}
      >
        {invitation}
      </p>
    )}
  </div>
);

export const SignInEmailDivider = ({
  children,
}: {
  children: ReactElement | string | false;
}) => (
  <div className="min-h-4 py-1">
    {children !== false && <TextSeparator>{children}</TextSeparator>}
  </div>
);

export const SignInMethodSwitch = ({ children }: { children: ReactNode }) => (
  <div className="flex justify-center">{children}</div>
);

const SignInCredentialsPending = ({ type }: { type: "code" | "password" }) => (
  <div className="flex w-full flex-col gap-3">
    <InputFace size={SIGN_IN_CREDENTIAL_INPUT_SIZE}>
      <FaceLabelPending className="w-32" />
    </InputFace>
    {type === "password" && (
      <InputFace size={SIGN_IN_CREDENTIAL_INPUT_SIZE}>
        <FaceLabelPending className="w-20" />
      </InputFace>
    )}
    <ButtonFace size="lg" variant="default" className="w-full">
      <FaceLabelPending className="w-36" />
    </ButtonFace>
  </div>
);

export const SignInPanelPending = ({
  className,
  entryMethod,
  redirectTo = "/",
  reserveInvitationHint = false,
  showHeading = true,
  singleSignOn = "none",
  professionalUse = "panel",
}: {
  className?: string | undefined;
  entryMethod?: SignInEntryMethod | undefined;
  redirectTo?: string;
  reserveInvitationHint?: boolean | undefined;
  showHeading?: boolean;
  singleSignOn?: "offered" | "none";
  professionalUse?: "panel" | "frame";
}) => {
  const password = entryMethod === SIGN_IN_ENTRY_METHOD.password;

  return (
    <SignInPanelShell
      className={className}
      social="pending"
      sso={
        singleSignOn === "offered" && (
          <ButtonFace
            className="w-full"
            size="lg"
            layout="wrap"
            variant="outline"
          >
            <FaceLabelPending className="w-40" />
          </ButtonFace>
        )
      }
      heading={
        showHeading && (
          <SignInHeading
            title={<PendingText id="auth.signIn" barClassName="w-24" />}
            invitationState={
              reserveInvitationHint ? "hidden-reserved" : "visible"
            }
            invitation={
              reserveInvitationHint ||
              isAcceptInvitationRedirect(redirectTo) ? (
                <PendingText
                  id="auth.signInBeforeInvitation"
                  barClassName="w-52"
                />
              ) : undefined
            }
          />
        )
      }
      beforeCredentials={
        <SignInEmailDivider>
          {(configuredSocialProviders.length > 0 ||
            singleSignOn === "offered") && (
            <FaceLabelPending className="w-28" />
          )}
        </SignInEmailDivider>
      }
      alternate={
        <>
          <SignInCredentialsPending type={password ? "password" : "code"} />
          {password && (
            <SignInMethodSwitch>
              <ButtonFace size="sm" variant="link">
                <FaceLabelPending className="w-24" />
              </ButtonFace>
            </SignInMethodSwitch>
          )}
        </>
      }
      terms={<FaceLabelPending className="mx-auto w-56" />}
      professionalUse={
        professionalUse === "panel" && (
          <PendingText id="auth.professionalUseStatement" barClassName="w-56" />
        )
      }
    />
  );
};
