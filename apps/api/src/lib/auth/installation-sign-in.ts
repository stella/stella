import {
  accountSignInMethods,
  type AuthSocialProviderId,
} from "@stll/auth-model";

import { env } from "@/api/env";
import { configuredAppleSignIn } from "@/api/lib/auth/apple-sign-in-env";
import { isTransactionalEmailConfigured } from "@/api/lib/email/email";
import { isSelfhostLocalPasswordAuthEnabled } from "@/api/lib/selfhost-auth";

export const getSocialAuthCapabilities = () =>
  ({
    google: !!(env.GOOGLE_AUTH_CLIENT_ID && env.GOOGLE_AUTH_CLIENT_SECRET),
    microsoft: !!(
      env.MICROSOFT_AUTH_CLIENT_ID &&
      env.MICROSOFT_AUTH_CLIENT_SECRET &&
      env.MICROSOFT_AUTH_TENANT_ID
    ),
    apple: configuredAppleSignIn().type === "enabled",
  }) satisfies Record<AuthSocialProviderId, boolean>;

const methodNames = {
  "email-code": "your email",
  password: "your password",
  google: "Google",
  microsoft: "Microsoft",
  apple: "Apple",
} as const;

/** App connections are possible only after the first account exists. */
export const appSignInMethod = () => {
  const method = accountSignInMethods({
    emailOtp: isTransactionalEmailConfigured(),
    password: isSelfhostLocalPasswordAuthEnabled(),
    socialProviders: getSocialAuthCapabilities(),
  }).at(0);
  return method === undefined ? undefined : methodNames[method];
};

export const connectAgainMessage = () => {
  const method = appSignInMethod();
  return method === undefined
    ? "Connect again through your organization to give this app access to that organization only."
    : `Connect this app again. Sign in with ${method} this time, so that it can work with all your organizations.`;
};
