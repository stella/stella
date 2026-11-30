import type { AuthContext, BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { panic, Result } from "better-result";

import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { logger } from "@/api/lib/observability/logger";
import {
  ACCOUNT_ATTEMPT_RATE_LIMITS,
  OTP_DELIVERY_RATE_LIMITS,
} from "@/api/lib/rate-limit/budget-config";
import {
  type BudgetName,
  recordBudgetRejection,
} from "@/api/lib/rate-limit/budget-observability";
import type { RateLimitContext } from "@/api/lib/rate-limit/contracts";
import { createRedisRateLimitRequestKey } from "@/api/lib/rate-limit/redis-context";
import { isRecord } from "@/api/lib/type-guards";

export const OTP_ACCOUNT_BUDGET = ACCOUNT_ATTEMPT_RATE_LIMITS.otp;
export const OTP_ACCOUNT_DAILY_BUDGET = ACCOUNT_ATTEMPT_RATE_LIMITS.otpDaily;
export const DEMO_OTP_ACCOUNT_BUDGET = ACCOUNT_ATTEMPT_RATE_LIMITS.demoOtp;
export const OTP_SEND_TARGET_BUDGETS = [
  OTP_DELIVERY_RATE_LIMITS.target,
  OTP_DELIVERY_RATE_LIMITS.targetDaily,
] as const;
export const OTP_VERIFICATION_FAILURE_ALARM =
  ACCOUNT_ATTEMPT_RATE_LIMITS.verificationFailureAlarm;
export const OTP_VERIFICATION_FAILURE_ALARM_EVENT =
  "auth.verification_failures_elevated";

const OTP_VERIFICATION_TYPES = {
  "/sign-in/email-otp": "sign-in",
  "/email-otp/check-verification-otp": "body",
  "/email-otp/verify-email": "email-verification",
  "/email-otp/reset-password": "forget-password",
  "/email-otp/change-email": "change-email",
  "/email-otp/request-email-change": "current-email",
} as const;

const isOtpVerificationPath = (
  path: string | undefined,
): path is keyof typeof OTP_VERIFICATION_TYPES =>
  path !== undefined && Object.hasOwn(OTP_VERIFICATION_TYPES, path);

/** Endpoints that answer a pending sign-in's second-factor challenge. */
const SECOND_FACTOR_VERIFICATION_PATHS: ReadonlySet<string> = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
]);

const isSecondFactorVerificationPath = (path: string | undefined) =>
  path !== undefined && SECOND_FACTOR_VERIFICATION_PATHS.has(path);

/** Endpoints that email a fresh code, keyed by the address they send to. */
const OTP_SEND_TARGET_FIELDS = {
  "/email-otp/send-verification-otp": "email",
  "/email-otp/request-password-reset": "email",
  "/forget-password/email-otp": "email",
  "/email-otp/request-email-change": "newEmail",
} as const;

const isOtpSendPath = (
  path: string | undefined,
): path is keyof typeof OTP_SEND_TARGET_FIELDS =>
  path !== undefined && Object.hasOwn(OTP_SEND_TARGET_FIELDS, path);

/** Better Auth's cookie for a sign-in whose second factor is pending. */
const TWO_FACTOR_COOKIE_NAME = "two_factor";
const BUDGET_CONTEXT_KEY = "otpAccountBudgetKeys";

type AccountAttemptBudget = { max: number; durationMs: number };
type BudgetCounterContext = Pick<
  RateLimitContext,
  "increment" | "decrement" | "complete"
>;

/** The counter slots one admitted attempt holds, one per window. */
export type AccountAttemptReservation = readonly string[];

export const isAccountAttemptReservation = (
  value: unknown,
): value is AccountAttemptReservation =>
  Array.isArray(value) && value.every((key) => typeof key === "string");

const retryAfterSeconds = (nextReset: Date) =>
  String(
    Math.max(
      1,
      Math.ceil(
        (nextReset.getTime() - Temporal.Now.instant().epochMilliseconds) / 1000,
      ),
    ),
  );

/**
 * Charges one request to every window of a subject's budget. Returns the
 * charged slots, or the first window the request exceeds and the latest reset
 * among the exceeded windows. Refused requests stay charged.
 */
const chargeWindows = async (
  context: BudgetCounterContext,
  counterKey: (budget: AccountAttemptBudget) => string,
  budgets: readonly AccountAttemptBudget[],
) => {
  const keys: string[] = [];
  let refused: { budget: AccountAttemptBudget; nextReset: Date } | undefined;
  for (const budget of budgets) {
    const key = createRedisRateLimitRequestKey({
      counterKey: counterKey(budget),
      requestId: Bun.randomUUIDv7(),
    });
    const { count, nextReset } = await context.increment(
      key,
      budget.durationMs,
    );
    keys.push(key);
    if (count > budget.max) {
      refused = {
        budget: refused?.budget ?? budget,
        nextReset:
          refused && refused.nextReset > nextReset
            ? refused.nextReset
            : nextReset,
      };
    }
  }
  return { keys, refused };
};

/**
 * Counts failed verifications across every account in one window and logs an
 * alarm event once per window when they pass the threshold.
 */
export const createVerificationFailureAlarm = (
  context: BudgetCounterContext,
  alarm: { max: number; durationMs: number } = OTP_VERIFICATION_FAILURE_ALARM,
) => ({
  record: async () => {
    const key = createRedisRateLimitRequestKey({
      counterKey: "verification-failures:global",
      requestId: Bun.randomUUIDv7(),
    });
    try {
      const { count } = await context.increment(key, alarm.durationMs);
      if (count === alarm.max + 1) {
        logger.error(OTP_VERIFICATION_FAILURE_ALARM_EVENT, {
          "alarm.threshold": alarm.max,
          "alarm.windowMs": alarm.durationMs,
        });
      }
    } finally {
      await context.complete(key);
    }
  },
});

/**
 * Counts an account's attempts in fixed windows and refuses once any window
 * holds more than its `max`. A successful attempt gives its slots back, so the
 * counts are the windows' failures (plus attempts still in flight).
 */
export const createAccountAttemptBudget = (
  context: BudgetCounterContext,
  {
    counterPrefix,
    budgetsFor,
    nameFor = () => "auth.account",
    onFailure,
  }: {
    counterPrefix: string;
    budgetsFor: (
      normalizedEmail: NormalizedEmail,
    ) => readonly AccountAttemptBudget[];
    nameFor?: (normalizedEmail: NormalizedEmail) => BudgetName;
    onFailure?: () => Promise<void>;
  },
) => ({
  reserve: async (
    email: string,
  ): Promise<Result<AccountAttemptReservation, APIError>> => {
    const normalizedEmail = normalizeEmail(email);
    const account = hashSha256Hex(normalizedEmail);
    const { keys, refused } = await chargeWindows(
      context,
      (budget) => `${counterPrefix}:${budget.durationMs}:${account}`,
      budgetsFor(normalizedEmail),
    );
    if (refused === undefined) {
      return Result.ok(keys);
    }
    await Promise.all(keys.map(async (key) => await context.complete(key)));
    recordBudgetRejection({
      name: nameFor(normalizedEmail),
      keyKind: "account",
      windowMs: refused.budget.durationMs,
    });
    return Result.err(
      new APIError(
        "TOO_MANY_REQUESTS",
        { code: "account_sign_in_limited", message: "Try again later." },
        { "Retry-After": retryAfterSeconds(refused.nextReset) },
      ),
    );
  },
  complete: async (keys: AccountAttemptReservation, success: boolean) => {
    try {
      if (success) {
        await Promise.all(
          keys.map(async (key) => await context.decrement(key)),
        );
      } else {
        await onFailure?.();
      }
    } finally {
      await Promise.all(keys.map(async (key) => await context.complete(key)));
    }
  },
});

export const createOtpAccountBudget = (
  context: BudgetCounterContext,
  demoAccountEmail: string | undefined,
  {
    nameFor,
    onFailure,
  }: {
    nameFor?: (isDemoAccount: boolean) => BudgetName;
    onFailure?: () => Promise<void>;
  } = {},
) => {
  const demoAccount =
    demoAccountEmail === undefined ? null : normalizeEmail(demoAccountEmail);
  return createAccountAttemptBudget(context, {
    counterPrefix: "otp-account",
    nameFor: (normalizedEmail) => {
      const isDemoAccount = normalizedEmail === demoAccount;
      if (nameFor) {
        return nameFor(isDemoAccount);
      }
      return isDemoAccount ? "auth.otp.demo_account" : "auth.otp.account";
    },
    budgetsFor: (normalizedEmail) =>
      normalizedEmail === demoAccount
        ? [DEMO_OTP_ACCOUNT_BUDGET, OTP_ACCOUNT_DAILY_BUDGET]
        : [OTP_ACCOUNT_BUDGET, OTP_ACCOUNT_DAILY_BUDGET],
    ...(onFailure ? { onFailure } : {}),
  });
};

/**
 * Caps the codes one address receives, whether or not it has an account, so
 * the answer says nothing about the address. Refuses before a new code
 * replaces the current one.
 */
export const createOtpSendTargetBudget = (context: BudgetCounterContext) => ({
  reserve: async (email: string): Promise<Result<void, APIError>> => {
    const target = hashSha256Hex(normalizeEmail(email));
    const { keys, refused } = await chargeWindows(
      context,
      (budget) => `otp-send-target:${budget.durationMs}:${target}`,
      OTP_SEND_TARGET_BUDGETS,
    );
    try {
      // The windows count codes issued, so a refused request gives its slots back.
      if (refused !== undefined) {
        await Promise.all(
          keys.map(async (key) => await context.decrement(key)),
        );
      }
    } finally {
      await Promise.all(keys.map(async (key) => await context.complete(key)));
    }
    if (refused === undefined) {
      return Result.ok(undefined);
    }
    recordBudgetRejection({
      name: "auth.otp.send.target",
      keyKind: "account",
      windowMs: refused.budget.durationMs,
    });
    return Result.err(
      new APIError(
        "TOO_MANY_REQUESTS",
        { code: "email_code_send_limited", message: "Try again later." },
        { "Retry-After": retryAfterSeconds(refused.nextReset) },
      ),
    );
  },
});

/** A verification check refused the attempt; `codeAccepted` says whether its code matched. */
export type VerificationPreflightRefusal = {
  error: APIError;
  codeAccepted: boolean;
};

type VerificationPreflight = (request: {
  path: string;
  body: unknown;
  internalAdapter: AuthContext["internalAdapter"];
}) => Promise<Result<void, VerificationPreflightRefusal>>;

type OtpAccountLimitPluginOptions = {
  enabled: boolean;
  context: BudgetCounterContext;
  demoAccountEmail: string | undefined;
  /**
   * Checks an admitted email-code attempt before the endpoint runs. It always
   * runs; with limits on, its refusal settles the attempt's reservation.
   */
  preflight?: VerificationPreflight;
};

type AuthHookContext = Parameters<
  Parameters<typeof createAuthMiddleware>[0]
>[0];

/** The email of the account named by a pending sign-in's second-factor challenge. */
const readPendingChallengeEmail = async (ctx: AuthHookContext) => {
  if ((await getAuthoritativeSessionFromCtx(ctx)) !== null) {
    // Enrollment, not a pending sign-in: the session owns the attempt.
    return undefined;
  }
  const grant = await ctx.getSignedCookie(
    ctx.context.createAuthCookie(TWO_FACTOR_COOKIE_NAME).name,
    ctx.context.secret,
  );
  if (typeof grant !== "string") {
    return undefined;
  }
  const challenge =
    await ctx.context.internalAdapter.findVerificationValue(grant);
  if (
    !challenge ||
    new Date(challenge.expiresAt).getTime() <=
      Temporal.Now.instant().epochMilliseconds
  ) {
    return undefined;
  }
  return (await ctx.context.internalAdapter.findUserById(challenge.value))
    ?.email;
};

/** The verification row an email-code attempt checks, or undefined when it names none. */
const resolveOtpVerificationIdentifier = async (
  ctx: AuthHookContext,
  path: keyof typeof OTP_VERIFICATION_TYPES,
) => {
  const body: unknown = ctx.body;
  const verificationType = OTP_VERIFICATION_TYPES[path];
  const usesSessionEmail =
    verificationType === "change-email" || verificationType === "current-email";
  const emailFromBody = isRecord(body) ? body["email"] : undefined;
  const sessionUser = usesSessionEmail
    ? (await getAuthoritativeSessionFromCtx(ctx))?.user
    : undefined;
  const email: unknown = usesSessionEmail ? sessionUser?.email : emailFromBody;
  if (typeof email !== "string") {
    return undefined;
  }
  const accountEmail = normalizeEmail(email);
  switch (verificationType) {
    case "sign-in":
    case "email-verification":
    case "forget-password":
      return { email, identifier: `${verificationType}-otp-${accountEmail}` };
    case "body": {
      const type = isRecord(body) ? body["type"] : undefined;
      if (typeof type !== "string") {
        return undefined;
      }
      return { email, identifier: `${type}-otp-${accountEmail}` };
    }
    case "change-email": {
      const newEmail = isRecord(body) ? body["newEmail"] : undefined;
      if (typeof newEmail !== "string" || sessionUser === undefined) {
        return undefined;
      }
      // Better Auth binds a pending email change to the account id and the
      // folded new address (email-otp `changeEmailEmailOTP`).
      return {
        email,
        identifier: `change-email-otp-${sessionUser.id}:${normalizeEmail(newEmail)}`,
      };
    }
    case "current-email": {
      const changeEmail: unknown = ctx.context.options.plugins?.find(
        (plugin) => plugin.id === "email-otp",
      )?.options?.["changeEmail"];
      if (
        !isRecord(changeEmail) ||
        changeEmail["verifyCurrentEmail"] !== true
      ) {
        return undefined;
      }
      return { email, identifier: `email-verification-otp-${accountEmail}` };
    }
    default: {
      verificationType satisfies never;
      return panic("Unknown verification type");
    }
  }
};

const admitted = (keys: AccountAttemptReservation | undefined) =>
  keys === undefined
    ? undefined
    : { context: { context: { [BUDGET_CONTEXT_KEY]: keys } } };

export const createOtpAccountLimitPlugin = ({
  enabled,
  context,
  demoAccountEmail,
  preflight,
}: OtpAccountLimitPluginOptions) => {
  const failureAlarm = createVerificationFailureAlarm(context);
  const onFailure = failureAlarm.record;
  const budget = createOtpAccountBudget(context, demoAccountEmail, {
    onFailure,
  });
  // Shares the email-code counters, so one account has one guessing budget.
  const secondFactorBudget = createOtpAccountBudget(context, demoAccountEmail, {
    nameFor: () => "auth.two_factor.account",
    onFailure,
  });
  return {
    id: "otp-account-budget",
    hooks: {
      before: [
        {
          matcher: ({ path }) =>
            (enabled || preflight !== undefined) && isOtpVerificationPath(path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!isOtpVerificationPath(ctx.path)) {
              return undefined;
            }
            const subject = await resolveOtpVerificationIdentifier(
              ctx,
              ctx.path,
            );
            if (subject === undefined) {
              return undefined;
            }
            let keys: AccountAttemptReservation | undefined;
            if (enabled) {
              // Only an attempt at a live code counts against the account.
              const verification =
                await ctx.context.internalAdapter.findVerificationValue(
                  subject.identifier,
                );
              if (
                verification &&
                new Date(verification.expiresAt).getTime() >
                  Temporal.Now.instant().epochMilliseconds
              ) {
                const reservation = await budget.reserve(subject.email);
                if (Result.isError(reservation)) {
                  return await Promise.reject(reservation.error);
                }
                keys = reservation.value;
              }
            }
            const checked = preflight
              ? await preflight({
                  path: ctx.path,
                  body: ctx.body,
                  internalAdapter: ctx.context.internalAdapter,
                })
              : Result.ok(undefined);
            if (Result.isError(checked)) {
              if (keys !== undefined) {
                await budget.complete(keys, checked.error.codeAccepted);
              }
              return await Promise.reject(checked.error.error);
            }
            return admitted(keys);
          }),
        },
        {
          matcher: ({ path }) =>
            enabled && isSecondFactorVerificationPath(path),
          handler: createAuthMiddleware(async (ctx) => {
            const email = await readPendingChallengeEmail(ctx);
            if (email === undefined) {
              return undefined;
            }
            const reservation = await secondFactorBudget.reserve(email);
            if (Result.isError(reservation)) {
              return await Promise.reject(reservation.error);
            }
            return admitted(reservation.value);
          }),
        },
      ],
      after: [
        {
          matcher: ({ path }) =>
            enabled &&
            (isOtpVerificationPath(path) ||
              isSecondFactorVerificationPath(path)),
          handler: createAuthMiddleware(async (ctx) => {
            const keys: unknown = Reflect.get(ctx.context, BUDGET_CONTEXT_KEY);
            if (!isAccountAttemptReservation(keys)) {
              return undefined;
            }
            await budget.complete(keys, !isAPIError(ctx.context.returned));
            return undefined;
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};

/** Caps the email codes each address receives per hour and per day. */
export const createOtpSendLimitPlugin = ({
  enabled,
  context,
}: {
  enabled: boolean;
  context: BudgetCounterContext;
}) => {
  const sendBudget = createOtpSendTargetBudget(context);
  return {
    id: "otp-send-target-budget",
    hooks: {
      before: [
        {
          matcher: ({ path }) => enabled && isOtpSendPath(path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!isOtpSendPath(ctx.path)) {
              return undefined;
            }
            const body: unknown = ctx.body;
            const target = isRecord(body)
              ? body[OTP_SEND_TARGET_FIELDS[ctx.path]]
              : undefined;
            if (typeof target !== "string") {
              return undefined;
            }
            const admission = await sendBudget.reserve(target);
            if (Result.isError(admission)) {
              return await Promise.reject(admission.error);
            }
            return undefined;
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};
