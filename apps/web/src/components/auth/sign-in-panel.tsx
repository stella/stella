import { useState } from "react";
import type { ComponentType, ReactNode } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";
import type { SignInOption } from "@stll/api-contract/sign-in-options";
import { AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE } from "@stll/auth-model";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { AppleIcon, GoogleIcon, MicrosoftIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { useDebouncedValue, useMountEffect } from "@stll/ui/effects";
import { Field, FieldError } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { env } from "@/env";
import { ssoEmailProvidersQueryOptions } from "@/features/sso/sso-sign-in";
import { ssoLookupEmail } from "@/features/sso/sso-sign-in.logic";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { sessionFetch } from "@/lib/account/session-fetch";
import { useAnalytics } from "@/lib/analytics/provider";
import { browserAuthBaseUrl } from "@/lib/api-url";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { authClient } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { HTTP_TOO_MANY_REQUESTS } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { isAcceptInvitationRedirect } from "@/lib/redirect";
import { emailSchema, schemaFormOptions, toFormErrors } from "@/lib/schema";

import type { SocialProvider } from "./access-reset.logic";
import { newSignInAttempt, signInAttemptHeaders } from "./email-delivery.logic";
import { readLastUsedLoginMethod } from "./last-used-sign-in";
import {
  EmailCredentialField,
  getOrganizationCallbackUrl,
  PasswordSignInForm,
  SecretCredentialField,
} from "./password-sign-in-form";
import { PasswordSignInOption } from "./password-sign-in-option";
import { socialProviderFlags } from "./sign-in-deployment.logic";
import { SIGN_IN_MODE } from "./sign-in-mode";
import type { SignInMode } from "./sign-in-mode";
import { SignInOptionButton } from "./sign-in-option-button";
import {
  SIGN_IN_CREDENTIAL_INPUT_SIZE,
  SignInEmailDivider,
  SignInHeading,
  SignInMethodSwitch,
  SignInPanelPending,
  SignInPanelShell,
  SignInStepShell,
} from "./sign-in-panel-face.pending";
import {
  initialEmailStep,
  initialPasswordEntry,
  resolveLastUsedSignInMethod,
  resolveSignInOptions,
  SIGN_IN_METHOD,
  signInMethodVariant,
} from "./sign-in-panel.logic";
import type {
  AuthCapabilities,
  SignInEntryMethod,
  SignInMethod,
} from "./sign-in-panel.logic";
import {
  SsoOrganizationNotice,
  SsoProviderChoice,
  SsoSignInButton,
  SsoWorkEmailStep,
  useSsoEmailDetection,
  useSsoLaunch,
} from "./sso-sign-in";

type EmailEntry = "discover" | "choose";

type SignInPanelProps = {
  emailEntry?: EmailEntry;
  mode?: SignInMode;
  className?: string;
  /** The method a link asked this page to open with. */
  entryMethod?: SignInEntryMethod | undefined;
  /** What was already chosen on a native client's own sign-in screen. */
  initialProvider?: SignInOption | undefined;
  redirectTo: string;
  reserveInvitationHint?: boolean;
  showHeading?: boolean;
  /** The quiet line under the title: why this page asks for a sign-in. */
  reason?: string;
  /**
   * `offered`: the panel leads with the single sign-on entry and sends a work
   * email whose domain signs in through its organization to that provider.
   * Required: every surface that signs someone in states whether it offers
   * single sign-on, so none drops it by omission.
   */
  singleSignOn: "offered" | "none";
  /**
   * Where the professional-use statement shows: in the panel, or in the
   * surrounding page frame (the full sign-in page).
   */
  professionalUse?: "panel" | "frame";
  onOtpSent?: (payload: {
    email: string;
    redirectTo: string;
    mode: SignInMode;
    /** The attempt id the code request carried, to follow its mail. */
    signInAttempt: string;
  }) => void;
};

const formSchema = (invalidEmail: string) =>
  v.strictObject({
    email: emailSchema(invalidEmail),
  });

const bootstrapFormSchema = (invalidEmail: string) =>
  v.strictObject({
    email: emailSchema(invalidEmail),
    password: v.string(),
    bootstrapToken: v.pipe(v.string(), v.trim()),
  });

const authErrorResponseSchema = v.object({
  message: v.optional(v.string()),
});

const BETTER_AUTH_SIGN_UP_EMAIL_PATH = "/api/auth/sign-up/email";
const termsUrl = env.VITE_TERMS_URL;
const renderTermsLink = (chunks: ReactNode) => (
  <a
    className="hover:text-foreground underline"
    href={sanitizeHref(termsUrl)}
    rel="noreferrer"
    target="_blank"
  >
    {chunks}
  </a>
);

const resolveAutoStartSocialProvider = (
  initialProvider: SignInPanelProps["initialProvider"],
  options: Pick<
    ReturnType<typeof resolveSignInOptions>,
    "showGoogle" | "showMicrosoft" | "showApple"
  >,
): SocialProvider | null => {
  if (initialProvider === "google" && options.showGoogle) {
    return "google";
  }
  if (initialProvider === "microsoft" && options.showMicrosoft) {
    return "microsoft";
  }
  if (initialProvider === "apple" && options.showApple) {
    return "apple";
  }
  return null;
};

const SOCIAL_BUTTONS = {
  google: {
    failureKey: "SignInOptionsPanel:failure",
    Icon: GoogleIcon,
    label: "auth.continueWithGoogle",
  },
  microsoft: {
    failureKey: "SignInOptionsPanel:failure-2",
    Icon: MicrosoftIcon,
    label: "auth.continueWithMicrosoft",
  },
  apple: {
    failureKey: "SignInOptionsPanel:failure-3",
    Icon: AppleIcon,
    label: "auth.continueWithApple",
  },
} as const satisfies Record<
  SocialProvider,
  { failureKey: string; Icon: ComponentType; label: string }
>;

const socialControls = (
  options: ReturnType<typeof resolveSignInOptions>,
  button: (provider: SocialProvider) => ReactNode,
) => ({
  google: options.showGoogle && button("google"),
  microsoft: options.showMicrosoft && button("microsoft"),
  apple: options.showApple && button("apple"),
});

/** The address on its own, with the way back to every other option. */
const EmailAloneStep = ({
  children,
  className,
  feedback,
  heading,
  onAllOptions,
  terms,
}: {
  children: ReactNode;
  className: string | undefined;
  feedback: ReactNode;
  heading: ReactNode;
  onAllOptions: () => void;
  terms: ReactNode;
}) => {
  const t = useTranslations();
  return (
    <SignInStepShell className={className} heading={heading}>
      {children}
      <SignInMethodSwitch>
        <Button onClick={onAllOptions} size="sm" variant="link">
          {t("auth.sso.allSignInOptions")}
        </Button>
      </SignInMethodSwitch>
      {feedback}
      <p className="text-foreground-muted text-center text-xs">{terms}</p>
    </SignInStepShell>
  );
};

const canChooseLocalPassword = (
  { localPassword, bootstrap }: AuthCapabilities,
  onOtpSent: SignInPanelProps["onOtpSent"],
) => localPassword && !bootstrap && !onOtpSent;

const SignInOptionsPanel = ({
  className,
  entryMethod,
  initialProvider,
  redirectTo,
  heading,
  feedback,
  mode = SIGN_IN_MODE.signIn,
  emailEntry,
  onOtpSent,
  authCapabilities,
  singleSignOn,
  professionalUse = "panel",
}: SignInPanelProps & {
  authCapabilities: AuthCapabilities;
  heading: ReactNode;
  feedback: ReactNode;
  singleSignOn: "offered" | "none";
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const signInOptions = resolveSignInOptions({
    authCapabilities,
    socialProviderFlags,
  });
  const {
    accountCreation,
    showEmailOtp,
    showLocalPassword,
    showBootstrap,
    showSocialProviders,
  } = signInOptions;
  const autoStartSocialProvider = resolveAutoStartSocialProvider(
    initialProvider,
    signInOptions,
  );
  const [socialLoading, setSocialLoading] = useState<SocialProvider | null>(
    autoStartSocialProvider,
  );
  const lastUsed = resolveLastUsedSignInMethod({
    stored: readLastUsedLoginMethod(),
    options: signInOptions,
  });
  const [passwordEntry, setPasswordEntry] = useState(() =>
    initialPasswordEntry({ entryMethod, options: signInOptions }),
  );
  // `returned`: the list is back from the single sign-on step, so its entry
  // button takes focus again.
  const [ssoEntry, setSsoEntry] = useState<"closed" | "open" | "returned">(
    initialProvider === "sso" && singleSignOn === "offered" ? "open" : "closed",
  );
  const [emailStep, setEmailStep] = useState(() =>
    initialEmailStep({ initialProvider, options: signInOptions }),
  );
  const hasCredentialOption =
    showBootstrap ||
    showLocalPassword ||
    showEmailOtp ||
    passwordEntry.type === "open";

  const handleOtpSent = async (email: string, signInAttempt: string) => {
    if (onOtpSent) {
      onOtpSent({ email, redirectTo, mode, signInAttempt });
      return;
    }

    await navigate({
      to: "/auth/otp",
      search: { email, redirectTo, mode, signInAttempt },
    });
  };

  const startSocialSignIn = async (provider: SocialProvider) => {
    const callbackURL = new URL("/auth/organization", window.location.origin);
    const errorCallbackURL = new URL("/auth/error", window.location.origin);
    if (redirectTo) {
      callbackURL.searchParams.set("redirectTo", redirectTo);
      errorCallbackURL.searchParams.set("redirectTo", redirectTo);
    }
    const { error } = await authClient.signIn.social({
      provider,
      callbackURL: callbackURL.toString(),
      errorCallbackURL: errorCallbackURL.toString(),
      // The OAuth state carries the statement version this page showed to
      // the callback that creates a new account.
      additionalData: {
        [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
          PROFESSIONAL_USE_STATEMENT_VERSION,
      },
    });

    if (!error) {
      return;
    }

    analytics.captureError(toAuthClientError(error), {
      fingerprintKey: "SignInOptionsPanel.handleSocialSignIn:failure",
      scope: {
        type: "handler",
        handlerId: "SignInOptionsPanel.handleSocialSignIn:failure",
      },
    });
    if (error.status !== HTTP_TOO_MANY_REQUESTS) {
      notifyUserError(toAuthClientError(error), t("errors.actionFailed"));
    }
    setSocialLoading(null);
  };

  const handleSocialSignIn = async (provider: SocialProvider) => {
    setSocialLoading(provider);
    await startSocialSignIn(provider);
  };

  useMountEffect(() => {
    if (autoStartSocialProvider !== null) {
      detached(
        startSocialSignIn(autoStartSocialProvider).catch((error: unknown) => {
          setSocialLoading(null);
          throw error;
        }),
        "sign-in-panel.auto-start-social",
      );
    }
  });

  const socialButton = (provider: SocialProvider) => {
    const { failureKey, Icon, label } = SOCIAL_BUTTONS[provider];
    return (
      <SocialButton
        disabled={socialLoading !== null}
        icon={<Icon />}
        label={t(label)}
        lastUsed={lastUsed}
        method={SIGN_IN_METHOD[provider]}
        loading={socialLoading === provider}
        onClick={() => {
          handleSocialSignIn(provider).catch((error: unknown) => {
            setSocialLoading(null);
            analytics.captureError(
              error instanceof Error ? error : new Error(String(error)),
              {
                fingerprintKey: failureKey,
                scope: { type: "handler", handlerId: failureKey },
              },
            );
          });
        }}
      />
    );
  };
  const emailForm = (
    <EmailCodeSignInForm
      emailEntry={emailEntry}
      autoFocus={
        emailStep === "alone" ||
        (!showSocialProviders && singleSignOn === "none")
      }
      initialEmail={passwordEntry.email}
      lastUsed={lastUsed}
      onCodeSent={handleOtpSent}
      onUsePassword={
        canChooseLocalPassword(authCapabilities, onOtpSent)
          ? (email) => setPasswordEntry({ type: "open", email })
          : undefined
      }
      redirectTo={redirectTo}
      singleSignOn={singleSignOn}
    />
  );
  const terms = t.rich("onboarding.termsNotice", { terms: renderTermsLink });

  if (emailStep === "alone" && passwordEntry.type === "closed") {
    return (
      <EmailAloneStep
        className={className}
        feedback={feedback}
        heading={heading}
        onAllOptions={() => setEmailStep("listed")}
        terms={terms}
      >
        {emailForm}
      </EmailAloneStep>
    );
  }

  if (singleSignOn === "offered" && ssoEntry === "open") {
    return (
      <SignInStepShell className={className} heading={heading}>
        <SsoWorkEmailStep
          onBack={() => setSsoEntry("returned")}
          redirectTo={redirectTo}
        />
      </SignInStepShell>
    );
  }

  return (
    <SignInPanelShell
      className={className}
      heading={heading}
      feedback={feedback}
      sso={
        singleSignOn === "offered" && (
          <SsoSignInButton
            autoFocus={ssoEntry === "returned"}
            onOpen={() => setSsoEntry("open")}
          />
        )
      }
      social={socialControls(signInOptions, socialButton)}
      beforeCredentials={
        hasCredentialOption && (
          <SignInEmailDivider>
            {showBootstrap
              ? t("auth.createFirstAccount")
              : (showSocialProviders || singleSignOn === "offered") &&
                t("auth.orSignInWithEmail")}
          </SignInEmailDivider>
        )
      }
      bootstrap={
        showBootstrap && (
          <BootstrapSignUpForm
            hasSocialProviders={showSocialProviders}
            redirectTo={redirectTo}
          />
        )
      }
      credentials={
        // With email codes the choice follows the address.
        showLocalPassword &&
        !showEmailOtp &&
        !showBootstrap && (
          <PasswordSignInForm
            autoFocus={!showSocialProviders}
            email={{ type: "typed", initial: "" }}
            lastUsed={lastUsed}
            redirectTo={redirectTo}
          />
        )
      }
      alternate={
        passwordEntry.type === "open" ? (
          <PasswordSignInOption
            email={passwordEntry.email}
            back={
              showEmailOtp
                ? {
                    label: showLocalPassword
                      ? t("auth.sso.allSignInOptions")
                      : t("auth.useEmailCode"),
                    onClick: () =>
                      setPasswordEntry({
                        type: "closed",
                        email: passwordEntry.email,
                      }),
                  }
                : undefined
            }
            redirectTo={redirectTo}
          />
        ) : (
          showEmailOtp && emailForm
        )
      }
      terms={terms}
      professionalUse={
        accountCreation === "offered" && professionalUse === "panel"
          ? t("auth.professionalUseStatement")
          : undefined
      }
    />
  );
};

/** How long typing pauses before a work email is looked up for single sign-on. */
const SSO_DETECTION_DEBOUNCE_MS = 350;

/**
 * The email step: an address whose organization signs in through single
 * sign-on continues at that provider; any other address goes on to the code
 * step. The step answers every address the same way, so it never tells
 * whether an account (or a password) exists for it.
 */
const EmailCodeSignInForm = ({
  autoFocus,
  emailEntry = "discover",
  initialEmail,
  lastUsed,
  onCodeSent,
  onUsePassword,
  redirectTo,
  singleSignOn,
}: {
  autoFocus: boolean;
  emailEntry: EmailEntry | undefined;
  initialEmail: string;
  lastUsed: SignInMethod | null;
  /** The code was requested under `signInAttempt`. */
  onCodeSent: (email: string, signInAttempt: string) => Promise<void>;
  /** Password sign-in navigates independently, skipping an embedded caller's continuation. */
  onUsePassword: ((email: string) => void) | undefined;
  redirectTo: string;
  singleSignOn: "offered" | "none";
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const ssoLauncher = useSsoLaunch(redirectTo);

  const findSsoProviders = async (email: string) => {
    const lookupEmail = ssoLookupEmail(email);
    if (singleSignOn === "none" || lookupEmail === null) {
      return [];
    }
    const providers = await Result.tryPromise(
      async () =>
        await queryClient.query(ssoEmailProvidersQueryOptions(lookupEmail)),
    );
    if (providers.isErr()) {
      // The code step still signs the address in; an organization that
      // requires single sign-on refuses that session server-side.
      analytics.captureError(providers.error, {
        fingerprintKey: "EmailCodeSignInForm.ssoLookup:failure",
        scope: {
          type: "handler",
          handlerId: "EmailCodeSignInForm.ssoLookup:failure",
        },
      });
      return [];
    }
    return providers.value;
  };

  const form = useForm(
    schemaFormOptions({
      schema: formSchema(t("validation.invalidEmail")),
      defaultValues: { email: initialEmail },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        // When choosing another sign-in, submitting the code button must
        // neither wait for discovery nor hand the choice back to the provider.
        const ssoProviders =
          emailEntry === "choose" ? [] : await findSsoProviders(value.email);
        const [only, ...others] = ssoProviders;
        if (only !== undefined) {
          // A fast submit must not skip the choice between SSO and a password.
          if (others.length === 0 && !onUsePassword) {
            await ssoLauncher.launch({
              provider: only,
              loginHint: value.email,
            });
          }
          return;
        }

        const signInAttempt = newSignInAttempt();
        const { error } = await authClient.emailOtp.sendVerificationOtp({
          email: value.email,
          type: "sign-in",
          fetchOptions: { headers: signInAttemptHeaders(signInAttempt) },
        });

        // An address that signs in only with a password gets the same next
        // step as every other; its password is one choice away there.
        if (error && error.code !== AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE) {
          analytics.captureError(toAuthClientError(error), {
            fingerprintKey: "EmailCodeSignInForm.onSubmit:failure",
            scope: {
              type: "handler",
              handlerId: "EmailCodeSignInForm.onSubmit:failure",
            },
          });
          if (error.status !== HTTP_TOO_MANY_REQUESTS) {
            notifyUserError(toAuthClientError(error), t("errors.actionFailed"));
          }
          return;
        }

        await onCodeSent(value.email, signInAttempt);
      },
    }),
  );

  const { formErrors, dirty, email } = useSelector(form.store, (s) => ({
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
    email: s.values.email,
  }));
  const debouncedEmail = useDebouncedValue(
    singleSignOn === "offered" ? email : "",
    SSO_DETECTION_DEBOUNCE_MS,
  );
  const detection = useSsoEmailDetection(debouncedEmail);
  const detectedProviders =
    detection.lookupEmail !== null &&
    detection.lookupEmail === ssoLookupEmail(email)
      ? detection.providers
      : [];
  const organization = detectedProviders.at(0)?.organizationName;

  return (
    <Form
      density="snug"
      dirty={dirty}
      onDiscard={() => form.reset()}
      errors={formErrors}
      onSubmit={(e) => {
        e.preventDefault();
        detached(form.handleSubmit(), "sign-in-panel.submit");
      }}
    >
      <form.Field name="email">
        {(field) => (
          <Field name={field.name}>
            <Input
              aria-label={t("common.email")}
              autoComplete="email"
              autoFocus={autoFocus}
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
              placeholder={t("auth.emailPlaceholder")}
              size={SIGN_IN_CREDENTIAL_INPUT_SIZE}
              type="email"
              value={field.state.value}
            />
            <FieldError />
          </Field>
        )}
      </form.Field>
      <div aria-live="polite" className="empty:hidden">
        {emailEntry === "choose" && organization ? (
          <p className="text-sm">
            {t("auth.sso.chooseProvider", {
              organization: `\u2068${organization}\u2069`,
            })}
          </p>
        ) : (
          detectedProviders.length > 0 && (
            <SsoOrganizationNotice providers={detectedProviders} />
          )
        )}
      </div>
      {detectedProviders.length > 0 && (
        <>
          <SsoProviderChoice
            launcher={ssoLauncher}
            loginHint={email.trim()}
            providers={detectedProviders}
          />
          {onUsePassword && (
            <SignInMethodSwitch>
              <Button
                disabled={ssoLauncher.pendingProviderId !== null}
                disabledReason={t("auth.confirmingHandoff")}
                onClick={() => onUsePassword(email.trim())}
                size="sm"
                type="button"
                variant="link"
              >
                {t("auth.usePassword")}
              </Button>
            </SignInMethodSwitch>
          )}
        </>
      )}
      {emailEntry === "choose" && detectedProviders.length > 0 && (
        <p className="text-sm">{t("auth.sso.chooseCode")}</p>
      )}
      {(detectedProviders.length === 0 || emailEntry === "choose") && (
        <form.Subscribe
          selector={(s) => ({
            isSubmitting: s.isSubmitting,
            canSubmit: s.canSubmit,
          })}
        >
          {({ isSubmitting, canSubmit }) => (
            <Button
              className="w-full"
              disabled={!canSubmit || email.trim().length === 0}
              disabledReason={
                isSubmitting
                  ? t("auth.sendingCode")
                  : t("validation.invalidEmail")
              }
              loading={isSubmitting || ssoLauncher.pendingProviderId !== null}
              size="lg"
              type="submit"
              variant={signInMethodVariant({
                method: SIGN_IN_METHOD.emailOtp,
                lastUsed,
                fallback: "default",
              })}
            >
              {emailEntry === "choose"
                ? t("auth.useEmailCode")
                : t("auth.continueWithEmail")}
            </Button>
          )}
        </form.Subscribe>
      )}
    </Form>
  );
};

const BootstrapSignUpForm = ({
  hasSocialProviders,
  redirectTo,
}: {
  hasSocialProviders: boolean;
  redirectTo: string;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const invalidateSession = useInvalidateSession();
  const form = useForm(
    schemaFormOptions({
      schema: bootstrapFormSchema(t("validation.invalidEmail")),
      defaultValues: { email: "", password: "", bootstrapToken: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        const { email, password, bootstrapToken } = value;
        const { error } = await signUpWithSelfhostBootstrap({
          email,
          password,
          name: getFallbackName(email),
          bootstrapToken,
          callbackURL: getOrganizationCallbackUrl(redirectTo),
          [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
            PROFESSIONAL_USE_STATEMENT_VERSION,
        });

        if (error) {
          analytics.captureError(toAuthClientError(error), {
            fingerprintKey: "BootstrapSignUpForm.onSubmit:failure",
            scope: {
              type: "handler",
              handlerId: "BootstrapSignUpForm.onSubmit:failure",
            },
          });
          if (error.status !== HTTP_TOO_MANY_REQUESTS) {
            notifyUserError(toAuthClientError(error), t("errors.actionFailed"));
          }
          return;
        }

        const refreshed = await Result.tryPromise(
          async () => await invalidateSession.mutateAsync(),
        );
        if (refreshed.isErr()) {
          notifyUserError(refreshed.error, t("errors.actionFailed"));
          return;
        }
        await navigate({
          to: "/auth/organization",
          search: { redirectTo },
        });
      },
    }),
  );
  const { formErrors, dirty } = useSelector(form.store, (s) => ({
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
  }));

  return (
    <Form
      dirty={dirty}
      onDiscard={() => form.reset()}
      errors={formErrors}
      onSubmit={(e) => {
        e.preventDefault();
        detached(form.handleSubmit(), "sign-in-panel.submit");
      }}
    >
      <form.Field name="email">
        {(field) => (
          <EmailCredentialField autoFocus={!hasSocialProviders} field={field} />
        )}
      </form.Field>
      <form.Field name="password">
        {(field) => (
          <SecretCredentialField
            autoComplete="new-password"
            autoFocus={false}
            field={field}
            placeholder={t("auth.password")}
          />
        )}
      </form.Field>
      <form.Field name="bootstrapToken">
        {(field) => (
          <SecretCredentialField
            autoComplete="one-time-code"
            autoFocus={false}
            field={field}
            placeholder={t("auth.bootstrapToken")}
          />
        )}
      </form.Field>
      <form.Subscribe
        selector={(s) => ({
          isSubmitting: s.isSubmitting,
          canSubmit: s.canSubmit,
          email: s.values.email,
          password: s.values.password,
          bootstrapToken: s.values.bootstrapToken,
        })}
      >
        {({ isSubmitting, canSubmit, email, password, bootstrapToken }) => (
          <Button
            className="w-full"
            disabled={
              !canSubmit ||
              email.trim().length === 0 ||
              password.trim().length === 0 ||
              bootstrapToken.trim().length === 0
            }
            disabledReason={
              isSubmitting
                ? t("auth.confirmingHandoff")
                : t("auth.enterBootstrapCredentials")
            }
            loading={isSubmitting}
            type="submit"
          >
            {t("auth.createFirstAccount")}
          </Button>
        )}
      </form.Subscribe>
    </Form>
  );
};

const getFallbackName = (email: string) => {
  const localPart = email.split("@").at(0)?.trim();
  return localPart && localPart.length > 0 ? localPart : email;
};

type SelfhostBootstrapSignUpInput = {
  email: string;
  password: string;
  name: string;
  bootstrapToken: string;
  callbackURL: string;
  [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]: string;
};

const signUpWithSelfhostBootstrap = async (
  body: SelfhostBootstrapSignUpInput,
) => {
  let response: Response;
  try {
    response = await sessionFetch(
      `${browserAuthBaseUrl()}${BETTER_AUTH_SIGN_UP_EMAIL_PATH}`,
      {
        method: "POST",
        timeoutMs: 10_000,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
  } catch {
    return {
      error: {
        status: 0,
        statusText: "Network Error",
        message: undefined,
      },
    };
  }

  if (response.ok) {
    return { error: null };
  }

  const payload: unknown = await response.json().catch(() => null);
  const parsedPayload = v.safeParse(authErrorResponseSchema, payload);
  return {
    error: {
      status: response.status,
      statusText: response.statusText,
      message: parsedPayload.success ? parsedPayload.output.message : undefined,
    },
  };
};

const SocialButton = ({
  icon,
  label,
  lastUsed,
  method,
  loading,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  lastUsed: SignInMethod | null;
  method: SignInMethod;
  loading: boolean;
  disabled: boolean;
  onClick: () => void;
}) => {
  const t = useTranslations();
  return (
    <SignInOptionButton
      disabled={disabled}
      disabledReason={t("auth.confirmingHandoff")}
      icon={icon}
      label={label}
      loading={loading}
      onClick={onClick}
      variant={signInMethodVariant({
        method,
        lastUsed,
        fallback: "outline",
      })}
    />
  );
};

export const SignInPanel = (props: SignInPanelProps) => {
  const t = useTranslations();
  const capabilitiesQuery = useQuery(authCapabilitiesOptions);
  const capabilitiesView = queryView(capabilitiesQuery);
  if (capabilitiesView.type === "pending") {
    return (
      <>
        <span className="sr-only" role="status">
          {t("common.loading")}
        </span>
        <SignInPanelPending
          className={props.className}
          entryMethod={props.entryMethod}
          redirectTo={props.redirectTo}
          reserveInvitationHint={props.reserveInvitationHint}
          showHeading={props.showHeading ?? true}
          reason={props.reason}
          singleSignOn={props.singleSignOn}
          professionalUse={props.professionalUse ?? "panel"}
        />
      </>
    );
  }
  if (capabilitiesView.type !== "items") {
    return <QueryViewFeedback view={capabilitiesView} />;
  }
  const showInvitationHint = isAcceptInvitationRedirect(props.redirectTo);
  const lineState = showInvitationHint ? "visible-reserved" : "hidden-reserved";
  const reserveInvitationHint = props.reserveInvitationHint ?? false;
  const heading = (props.showHeading ?? true) && (
    <SignInHeading
      title={t("session.signIn")}
      lineState={reserveInvitationHint ? lineState : "visible"}
      line={
        showInvitationHint || reserveInvitationHint
          ? t("auth.signInBeforeInvitation")
          : props.reason
      }
    />
  );
  return (
    <SignInOptionsPanel
      {...props}
      authCapabilities={capabilitiesView.items}
      heading={heading}
      feedback={<QueryViewFeedback view={capabilitiesView} />}
    />
  );
};
