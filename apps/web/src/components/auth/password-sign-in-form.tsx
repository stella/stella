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
import {
  authClient,
  HTTP_TOO_MANY_REQUESTS,
  isTwoFactorRedirect,
} from "@/lib/auth-client";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";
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
 * Signs an address in with its password and moves on to the second factor or
 * the organization step. A wrong address and a wrong password read the same.
 */
const usePasswordSignIn = (redirectTo: string) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const invalidateSession = useInvalidateSession();
  return async ({ email, password }: { email: string; password: string }) => {
    const { data, error } = await authClient.signIn.email({
      email,
      password,
      callbackURL: getOrganizationCallbackUrl(redirectTo),
    });

    if (error) {
      analytics.captureError(toAuthClientError(error), {
        fingerprintKey: "PasswordSignInForm.onSubmit:failure",
        scope: {
          type: "handler",
          handlerId: "PasswordSignInForm.onSubmit:failure",
        },
      });
      if (error.status !== HTTP_TOO_MANY_REQUESTS) {
        notifyUserError(
          toAuthClientError(error),
          error.code === INVALID_SIGN_IN_CODE
            ? t("auth.invalidEmailOrPassword")
            : t("errors.actionFailed"),
        );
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
  };
};

export const PasswordSignInForm = ({
  autoFocus,
  defaultEmail,
  lastUsed,
  redirectTo,
}: {
  autoFocus: boolean;
  /** An address already typed on this page; focus then starts at the password. */
  defaultEmail: string;
  lastUsed: SignInMethod | null;
  redirectTo: string;
}) => {
  const t = useTranslations();
  const signIn = usePasswordSignIn(redirectTo);
  const form = useForm(
    schemaFormOptions({
      schema: passwordFormSchema(t("validation.invalidEmail")),
      defaultValues: { email: defaultEmail, password: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => await signIn(value),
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
          <EmailCredentialField
            autoFocus={autoFocus && defaultEmail === ""}
            field={field}
          />
        )}
      </form.Field>
      <form.Field name="password">
        {(field) => (
          <SecretCredentialField
            autoComplete="current-password"
            autoFocus={autoFocus && defaultEmail !== ""}
            field={field}
            placeholder={t("auth.password")}
          />
        )}
      </form.Field>
      <form.Subscribe
        selector={(s) => ({
          isSubmitting: s.isSubmitting,
          canSubmit: s.canSubmit,
          email: s.values.email,
          password: s.values.password,
        })}
      >
        {({ isSubmitting, canSubmit, email, password }) => (
          <Button
            className="w-full"
            disabled={
              !canSubmit ||
              email.trim().length === 0 ||
              password.trim().length === 0
            }
            disabledReason={
              isSubmitting
                ? t("auth.confirmingHandoff")
                : t("auth.enterEmailAndPassword")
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

const passwordStepSchema = v.strictObject({ password: v.string() });

/**
 * The password for an address the email step already took: it stands in for
 * the code field. The address rides along as a hidden username so password
 * managers fill the right entry.
 */
export const PasswordStepForm = ({
  email,
  redirectTo,
}: {
  email: string;
  redirectTo: string;
}) => {
  const t = useTranslations();
  const signIn = usePasswordSignIn(redirectTo);
  const form = useForm(
    schemaFormOptions({
      schema: passwordStepSchema,
      defaultValues: { password: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) =>
        await signIn({ email, password: value.password }),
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
        detached(form.handleSubmit(), "password-step.submit");
      }}
    >
      <Input
        autoComplete="username"
        // `hidden` reaches only the native field; the class hides its frame.
        className="hidden"
        hidden
        readOnly
        type="email"
        value={email}
      />
      <form.Field name="password">
        {(field) => (
          <SecretCredentialField
            autoComplete="current-password"
            autoFocus
            field={field}
            placeholder={t("auth.password")}
          />
        )}
      </form.Field>
      <form.Subscribe
        selector={(s) => ({
          isSubmitting: s.isSubmitting,
          password: s.values.password,
        })}
      >
        {({ isSubmitting, password }) => (
          <Button
            className="w-full"
            disabled={password.length === 0}
            disabledReason={
              isSubmitting
                ? t("auth.confirmingHandoff")
                : t("common.enterPassword")
            }
            loading={isSubmitting}
            type="submit"
          >
            {t("auth.signInWithPassword")}
          </Button>
        )}
      </form.Subscribe>
    </Form>
  );
};
