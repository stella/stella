import { useForm, useSelector } from "@tanstack/react-form";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { Button } from "@stll/ui/button";
import { Field, FieldError } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { SecretInput } from "@/components/secret-input";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { INVALID_SIGN_IN_CODE } from "@/lib/account/auth-code-report";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient, isTwoFactorRedirect } from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { HTTP_TOO_MANY_REQUESTS } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { emailSchema, schemaFormOptions, toFormErrors } from "@/lib/schema";

import { SIGN_IN_CREDENTIAL_INPUT_SIZE } from "./sign-in-panel-face.pending";
import { SIGN_IN_METHOD, signInMethodVariant } from "./sign-in-panel.logic";
import type { SignInMethod } from "./sign-in-panel.logic";

const passwordFormSchema = (invalidEmail: string) =>
  v.strictObject({
    email: emailSchema(invalidEmail),
    password: v.string(),
  });

/** The slice of a form field a single text input binds to. */
type TextFieldBinding = {
  handleBlur: () => void;
  handleChange: (value: string) => void;
  name: string;
  state: { value: string };
};

export const EmailCredentialField = ({
  autoFocus,
  field,
}: {
  autoFocus: boolean;
  field: TextFieldBinding;
}) => {
  const t = useTranslations();
  return (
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
  );
};

export const SecretCredentialField = ({
  autoComplete,
  autoFocus,
  field,
  placeholder,
}: {
  autoComplete: "current-password" | "new-password" | "one-time-code";
  autoFocus: boolean;
  field: TextFieldBinding;
  placeholder: string;
}) => (
  <Field name={field.name}>
    <SecretInput
      aria-label={placeholder}
      autoComplete={autoComplete}
      autoFocus={autoFocus}
      onBlur={field.handleBlur}
      onChange={(e) => field.handleChange(e.target.value)}
      placeholder={placeholder}
      size={SIGN_IN_CREDENTIAL_INPUT_SIZE}
      value={field.state.value}
    />
    <FieldError />
  </Field>
);

export const getOrganizationCallbackUrl = (redirectTo: string) => {
  const callbackURL = new URL("/auth/organization", window.location.origin);
  if (redirectTo) {
    callbackURL.searchParams.set("redirectTo", redirectTo);
  }
  return callbackURL.toString();
};

/**
 * Where the address comes from: typed into this form (possibly prefilled), or
 * already taken by the email step, when only the password is asked for and
 * the address rides along as a hidden username for password managers.
 */
export type PasswordSignInEmail =
  { type: "typed"; initial: string } | { type: "known"; address: string };

/**
 * Signs an address in with its password and moves on to the second factor or
 * the organization step. A wrong address and a wrong password read the same.
 */
export const PasswordSignInForm = ({
  autoFocus,
  email,
  lastUsed,
  redirectTo,
}: {
  autoFocus: boolean;
  email: PasswordSignInEmail;
  lastUsed: SignInMethod | null;
  redirectTo: string;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const invalidateSession = useInvalidateSession();
  const knownEmail = email.type === "known" ? email.address : null;
  const form = useForm(
    schemaFormOptions({
      schema: passwordFormSchema(t("validation.invalidEmail")),
      defaultValues: {
        email: knownEmail ?? (email.type === "typed" ? email.initial : ""),
        password: "",
      },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        const { data, error } = await authClient.signIn.email({
          email: value.email,
          password: value.password,
          callbackURL: getOrganizationCallbackUrl(redirectTo),
        });

        if (error) {
          // Refused credentials are answered in place; there is nothing to report.
          if (error.code === INVALID_SIGN_IN_CODE) {
            notifyUserProblem("expected", t("auth.invalidEmailOrPassword"));
            return;
          }
          analytics.captureError(toAuthClientError(error), {
            fingerprintKey: "PasswordSignInForm.onSubmit:failure",
            scope: {
              type: "handler",
              handlerId: "PasswordSignInForm.onSubmit:failure",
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

        // An enrolled user's password is correct but the session is still
        // pending a second factor; send them to the same challenge page the
        // email-OTP flow uses instead of treating this as a completed sign-in.
        if (isTwoFactorRedirect(data)) {
          await navigate({
            to: "/auth/two-factor",
            search: { redirectTo },
          });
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
  const typedInitial = email.type === "typed" ? email.initial : "";
  const missingInput =
    knownEmail === null
      ? t("auth.enterEmailAndPassword")
      : t("common.enterPassword");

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
      {knownEmail === null ? (
        <form.Field name="email">
          {(field) => (
            <EmailCredentialField
              autoFocus={autoFocus && typedInitial === ""}
              field={field}
            />
          )}
        </form.Field>
      ) : (
        <Input
          autoComplete="username"
          // `hidden` reaches only the native field; the class hides its frame.
          className="hidden"
          hidden
          readOnly
          type="email"
          value={knownEmail}
        />
      )}
      <form.Field name="password">
        {(field) => (
          <SecretCredentialField
            autoComplete="current-password"
            autoFocus={
              autoFocus && (knownEmail !== null || typedInitial !== "")
            }
            field={field}
            placeholder={t("auth.password")}
          />
        )}
      </form.Field>
      <form.Subscribe
        selector={(s) => ({
          isSubmitting: s.isSubmitting,
          canSubmit: s.canSubmit,
          address: s.values.email,
          password: s.values.password,
        })}
      >
        {({ isSubmitting, canSubmit, address, password }) => (
          <Button
            className="w-full"
            disabled={
              !canSubmit ||
              address.trim().length === 0 ||
              password.trim().length === 0
            }
            disabledReason={
              isSubmitting ? t("auth.confirmingHandoff") : missingInput
            }
            loading={isSubmitting}
            type="submit"
            variant={signInMethodVariant({
              method: SIGN_IN_METHOD.password,
              lastUsed,
              fallback: "default",
            })}
          >
            {t("auth.signInWithPassword")}
          </Button>
        )}
      </form.Subscribe>
    </Form>
  );
};

/** The password for an address the email step already took, in place of the code. */
export const PasswordStepForm = ({
  email,
  redirectTo,
}: {
  email: string;
  redirectTo: string;
}) => (
  <PasswordSignInForm
    autoFocus
    email={{ type: "known", address: email }}
    lastUsed={null}
    redirectTo={redirectTo}
  />
);
