import { APIError } from "@better-auth/core/error";
import type { AuthContext } from "better-auth";
import { Result } from "better-result";

import { AUTH_ACCESS_RESET_ERROR_CODE } from "@stll/auth-model";

import { storedCodeMatches } from "@/api/lib/auth/email-otp-storage";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { VerificationPreflightRefusal } from "@/api/lib/rate-limit/otp-account-budget";
import { isRecord } from "@/api/lib/type-guards";

export const EMAIL_OTP_ALLOWED_ATTEMPTS = 3;
/** How long an emailed sign-in code stays valid. */
export const EMAIL_OTP_LIFETIME_SECONDS = 5 * 60;
const EMAIL_OTP_SIGN_IN_PATH = "/sign-in/email-otp";

type EmailOtpResetConfirmationOptions = {
  path: string;
  body: unknown;
  internalAdapter: Pick<
    AuthContext["internalAdapter"],
    | "findUserByEmail"
    | "findVerificationValue"
    | "consumeVerificationValue"
    | "createVerificationValue"
    | "deleteVerificationByIdentifier"
  >;
};

/** Better Auth's email OTP refusals, answered the same way here. */
const CODE_REFUSALS = {
  OTP_EXPIRED: { status: "BAD_REQUEST", message: "OTP expired" },
  INVALID_OTP: { status: "BAD_REQUEST", message: "Invalid OTP" },
  TOO_MANY_ATTEMPTS: { status: "FORBIDDEN", message: "Too many attempts" },
} as const;

const codeRefusal = (
  code: keyof typeof CODE_REFUSALS,
): VerificationPreflightRefusal => ({
  error: new APIError(CODE_REFUSALS[code].status, {
    code,
    message: CODE_REFUSALS[code].message,
  }),
  codeAccepted: false,
});

/**
 * Asks for confirmation before an email code resets an account's other sign-in
 * methods. It checks the code the way Better Auth's own preflight does: it
 * takes the code row, compares, and puts the row back (one more attempt on a
 * mismatch), so the check shares the code's attempt limit with the endpoint.
 */
export const requireEmailOtpResetConfirmation = async ({
  path,
  body,
  internalAdapter,
}: EmailOtpResetConfirmationOptions): Promise<
  Result<void, VerificationPreflightRefusal>
> => {
  if (path !== EMAIL_OTP_SIGN_IN_PATH || !isRecord(body)) {
    return Result.ok(undefined);
  }
  if (body["confirmReset"] === true) {
    return Result.ok(undefined);
  }
  const rawEmail = body["email"];
  const otp = body["otp"];
  if (typeof rawEmail !== "string" || typeof otp !== "string") {
    return Result.ok(undefined);
  }
  const email = normalizeEmail(rawEmail);
  const account = await internalAdapter.findUserByEmail(email, {
    includeAccounts: true,
  });
  if (!account || account.user.emailVerified || account.accounts.length === 0) {
    return Result.ok(undefined);
  }

  const identifier = `sign-in-otp-${email}`;
  const current = await internalAdapter.findVerificationValue(identifier);
  if (!current) {
    // The endpoint answers a missing code itself.
    return Result.ok(undefined);
  }
  if (current.expiresAt < new Date()) {
    await internalAdapter.deleteVerificationByIdentifier(identifier);
    return Result.err(codeRefusal("OTP_EXPIRED"));
  }
  const consumed = await internalAdapter.consumeVerificationValue(identifier);
  if (!consumed) {
    return Result.err(codeRefusal("INVALID_OTP"));
  }
  const separator = consumed.value.lastIndexOf(":");
  const storedOtp =
    separator === -1 ? consumed.value : consumed.value.slice(0, separator);
  const attempts = Number.parseInt(
    separator === -1 ? "0" : consumed.value.slice(separator + 1) || "0",
    10,
  );
  if (attempts >= EMAIL_OTP_ALLOWED_ATTEMPTS) {
    return Result.err(codeRefusal("TOO_MANY_ATTEMPTS"));
  }
  const matches = storedCodeMatches(otp, storedOtp);
  // A code sent while this one was out supersedes it.
  if (!(await internalAdapter.findVerificationValue(identifier))) {
    await internalAdapter.createVerificationValue({
      identifier,
      value: matches ? consumed.value : `${storedOtp}:${attempts + 1}`,
      expiresAt: consumed.expiresAt,
    });
  }
  if (!matches) {
    return Result.err(codeRefusal("INVALID_OTP"));
  }
  return Result.err({
    error: new APIError("CONFLICT", {
      code: AUTH_ACCESS_RESET_ERROR_CODE,
      message: "Confirm resetting account access to sign in with this code.",
      providers: [
        ...new Set(account.accounts.map(({ providerId }) => providerId)),
      ],
    }),
    codeAccepted: true,
  });
};

/**
 * The email whose account an email-code sign-in is promoting to verified, when
 * this user update is that promotion. Better Auth removes the account's linked
 * providers and sessions before it writes the promotion and creates the new
 * session after it, so credentials swept at this point cannot outlive the reset
 * through a displaced sign-in.
 */
export const emailOtpPromotionEmail = (
  update: Record<string, unknown>,
  context: { path?: string | undefined; body?: unknown } | null | undefined,
): string | undefined => {
  if (
    context?.path !== EMAIL_OTP_SIGN_IN_PATH ||
    update["emailVerified"] !== true ||
    !isRecord(context.body)
  ) {
    return undefined;
  }
  const email = context.body["email"];
  return typeof email === "string" ? normalizeEmail(email) : undefined;
};
