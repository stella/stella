import { Fragment } from "react";
import type { ReactElement, ReactNode } from "react";

import { SIGN_IN_OPTIONS } from "@stll/api-contract/sign-in-options";
import type { SignInOption } from "@stll/api-contract/sign-in-options";
import { ButtonFace, FaceLabelPending, InputFace } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { TextSeparator } from "@stll/ui/separator";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import { isAcceptInvitationRedirect } from "@/lib/redirect";

import { configuredSocialProviders } from "./sign-in-deployment.logic";
import { SIGN_IN_ENTRY_METHOD } from "./sign-in-panel.logic";
import type { SignInEntryMethod } from "./sign-in-panel.logic";

export const SIGN_IN_CREDENTIAL_INPUT_SIZE = "lg";

type SocialControls = Record<
  (typeof configuredSocialProviders)[number],
  ReactNode
>;

const SocialOption = ({
  provider,
  social,
}: {
  provider: keyof SocialControls;
  social: "pending" | SocialControls;
}) =>
  configuredSocialProviders.includes(provider) ? (
    <div className="min-h-11" data-auth-provider={provider}>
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
  ) : null;

/**
 * The sign-in options in the order every surface offers them
 * (`SIGN_IN_OPTIONS`), then the terms line. Every option is one full-width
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
  social: "pending" | SocialControls;
  beforeCredentials?: ReactNode;
  bootstrap?: ReactNode;
  credentials?: ReactNode;
  alternate?: ReactNode;
  terms?: ReactNode;
  feedback?: ReactNode;
  professionalUse?: ReactNode;
  className?: string | undefined;
}) => {
  const controls = {
    sso,
    google: <SocialOption provider="google" social={social} />,
    microsoft: <SocialOption provider="microsoft" social={social} />,
    apple: <SocialOption provider="apple" social={social} />,
    email: (
      <>
        {beforeCredentials}
        {bootstrap}
        {credentials}
        {alternate}
      </>
    ),
  } satisfies Record<SignInOption, ReactNode>;
  return (
    <div className={cn("flex w-full max-w-md flex-col gap-3", className)}>
      {heading}
      {SIGN_IN_OPTIONS.map((option) => (
        <Fragment key={option}>{controls[option]}</Fragment>
      ))}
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
};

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

/** A step's quiet ways on, in one row under its main button. */
export const SignInChoices = ({ children }: { children: ReactNode }) => (
  <div className="-mx-3 flex flex-wrap items-center justify-between">
    {children}
  </div>
);

export const SignInHeading = ({
  title,
  line,
  lineId,
  lineState = "visible",
}: {
  title: ReactNode;
  /** One quiet line under the title: why, or where to look. */
  line?: ReactNode;
  lineId?: string;
  /** Account details can span several lines while the client and member load. */
  lineState?:
    "visible" | "visible-reserved" | "hidden-reserved" | "account-reserved";
}) => (
  <div
    className={cn(
      "mb-3 flex flex-col gap-2",
      lineState === "account-reserved" && "lg:mb-0 lg:gap-1",
    )}
  >
    <Heading
      level={1}
      variant={lineState === "account-reserved" ? "title" : "display"}
      data-auth-heading=""
      className={cn(lineState === "account-reserved" && "max-sm:min-h-18")}
    >
      {title}
    </Heading>
    {line !== undefined && line !== null && (
      <p
        id={lineId}
        aria-hidden={lineState === "hidden-reserved" || undefined}
        className={cn(
          "text-muted-foreground text-sm",
          (lineState === "visible-reserved" ||
            lineState === "hidden-reserved") &&
            "min-h-10 max-sm:min-h-15",
          lineState === "account-reserved" &&
            "min-h-15 max-sm:min-h-20 lg:[@media(height<48rem)]:min-h-10",
          lineState === "hidden-reserved" && "invisible",
        )}
      >
        {line}
      </p>
    )}
  </div>
);

/**
 * What a sign-in step says when it is over: one fact, one line and the way on,
 * centred a little above the middle. The frame owns both that line and the
 * one the steps' headings start on.
 */
export const SignInMessage = ({
  title,
  line,
  actions,
  role,
}: {
  title: ReactNode;
  line: ReactNode;
  actions: ReactNode;
  /** Announces the message at once, for one that replaces a working step. */
  role?: "alert";
}) => (
  <div
    className="flex w-full max-w-md flex-col items-center pt-(--auth-message) text-center"
    data-slot="sign-in-message"
    role={role}
  >
    <Heading className="w-full" level={1} variant="display">
      {title}
    </Heading>
    <p className="text-muted-foreground mt-2 text-sm text-balance">{line}</p>
    <div className="mt-6 flex flex-wrap items-center justify-center gap-2 *:min-w-28">
      {actions}
    </div>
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
  reason,
  singleSignOn,
  professionalUse = "panel",
}: {
  className?: string | undefined;
  entryMethod?: SignInEntryMethod | undefined;
  redirectTo?: string;
  reserveInvitationHint?: boolean | undefined;
  showHeading?: boolean;
  /** The quiet line under the title: why this page asks for a sign-in. */
  reason?: ReactNode;
  singleSignOn: "offered" | "none";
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
            title={<PendingText id="session.signIn" barClassName="w-24" />}
            lineState={reserveInvitationHint ? "hidden-reserved" : "visible"}
            line={
              reserveInvitationHint ||
              isAcceptInvitationRedirect(redirectTo) ? (
                <PendingText
                  id="auth.signInBeforeInvitation"
                  barClassName="w-52"
                />
              ) : (
                reason
              )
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
