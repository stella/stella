/**
 * Better Auth email-and-password options. Self-hosted local password auth
 * keeps sign-up (gated by the bootstrap token). The restricted review account
 * alone only signs in: sign-up is off, and the review-account plugin refuses
 * every other address. A password reset signs out every session of the
 * account; an enrolled second factor still applies to password sign-in.
 */
export const resolveEmailAndPasswordOptions = ({
  localPasswordEnabled,
  reviewAccountConfigured,
}: {
  localPasswordEnabled: boolean;
  reviewAccountConfigured: boolean;
}) => {
  if (localPasswordEnabled) {
    return {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 12,
      requireEmailVerification: false,
      revokeSessionsOnPasswordReset: true,
    };
  }
  if (reviewAccountConfigured) {
    return {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      requireEmailVerification: false,
      revokeSessionsOnPasswordReset: true,
    };
  }
  return undefined;
};
