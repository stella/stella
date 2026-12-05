import { AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE } from "@stll/auth-model";

import type { PendingTextKey } from "@/components/pending-text";

/** Sign-in errors the page answers by signing in with an emailed code. */
const CODE_RECOVERY_TITLES = {
  account_not_linked: "session.signIn",
  [AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE]: "auth.emailConfirmation.title",
} as const satisfies Record<string, PendingTextKey>;

export type CodeRecoveryError = keyof typeof CODE_RECOVERY_TITLES;

export const isCodeRecoveryError = (
  error: string | undefined,
): error is CodeRecoveryError =>
  error !== undefined && Object.hasOwn(CODE_RECOVERY_TITLES, error);

export const codeRecoveryTitleId = (error: CodeRecoveryError) =>
  CODE_RECOVERY_TITLES[error];
