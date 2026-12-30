import { API_KEY_ERROR_CODES, defaultKeyHasher } from "@better-auth/api-key";
import { Result, TaggedError } from "better-result";
import { and, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { apikey } from "@/api/db/auth-schema";
import type { VerifyApiKey } from "@/api/lib/auth/api-key-endpoints";
import {
  API_KEY_REFUSAL_REASON,
  type ApiKeyRefusalReason,
} from "@/api/lib/auth/api-key-refusal-log";
import { getPgErrorCode } from "@/api/lib/pg-error";

type ApiKeyVerificationStep = "verify" | "confirm" | "answer";

const KNOWN_ERROR_CLASSES = [
  "DrizzleQueryError",
  "PostgresError",
  "DatabaseError",
  "APIError",
  "TypeError",
  "RangeError",
  "Error",
] as const;

type ApiKeyVerificationErrorClass =
  (typeof KNOWN_ERROR_CLASSES)[number] | "other";

type PluginApiKeyErrorCode =
  (typeof API_KEY_ERROR_CODES)[keyof typeof API_KEY_ERROR_CODES]["code"];

type ApiKeyVerificationCode = PluginApiKeyErrorCode | "unknown";

const KNOWN_PLUGIN_ERROR_CODES = new Map<string, PluginApiKeyErrorCode>(
  Object.values(API_KEY_ERROR_CODES).map((entry) => [entry.code, entry.code]),
);

class ApiKeyVerificationError extends TaggedError("ApiKeyVerificationError")<{
  message: string;
  step: ApiKeyVerificationStep;
  errorClass?: ApiKeyVerificationErrorClass;
  sqlState?: string;
  code?: ApiKeyVerificationCode;
}> {}

type VerifiedApiKey = NonNullable<Awaited<ReturnType<VerifyApiKey>>["key"]>;

type ApiKeyVerificationOutcome =
  | { status: "valid"; key: VerifiedApiKey }
  | { status: "refused"; reason: ApiKeyRefusalReason }
  | { status: "limited"; retryAfterMs?: number }
  | { status: "undecided"; cause: ApiKeyVerificationError };

type ApiKeyConfirmationRow = {
  enabled: boolean;
  expiresAt: Date | null;
};

type ApiKeyVerificationDb = {
  select: (fields: {
    enabled: typeof apikey.enabled;
    expiresAt: typeof apikey.expiresAt;
  }) => {
    from: (table: typeof apikey) => {
      where: (condition: SQL | undefined) => {
        limit: (count: number) => PromiseLike<ApiKeyConfirmationRow[]>;
      };
    };
  };
};

type ReadApiKeyRow = (lookup: {
  configId: string;
  keyHash: string;
}) => Promise<ApiKeyConfirmationRow | null>;

type VerifyApiKeyOutcomeOptions = {
  configId: string;
  key: string;
  verifyApiKey: () => VerifyApiKey;
  /** Reads the stored key without counting a use of it. */
  readKeyRow: ReadApiKeyRow;
  now: () => number;
};

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/u;

const rateLimitErrorDetailsSchema = v.object({
  details: v.object({
    tryAgainIn: v.pipe(v.number(), v.finite(), v.gtValue(0)),
  }),
});

const parseRetryAfterMs = (error: unknown): number | undefined => {
  const parsed = v.safeParse(rateLimitErrorDetailsSchema, error);
  return parsed.success ? parsed.output.details.tryAgainIn : undefined;
};

const classifyPluginCode = (code: unknown): ApiKeyVerificationCode =>
  typeof code === "string"
    ? (KNOWN_PLUGIN_ERROR_CODES.get(code) ?? "unknown")
    : "unknown";

const classifyErrorClass = (error: unknown): ApiKeyVerificationErrorClass => {
  if (!(error instanceof Error)) {
    return "other";
  }
  for (const name of [error.constructor.name, error.name]) {
    const matched = KNOWN_ERROR_CLASSES.find((known) => known === name);
    if (matched !== undefined) {
      return matched;
    }
  }
  return "other";
};

const readSqlState = (error: unknown): string | undefined => {
  const code = getPgErrorCode(error);
  return code !== undefined && SQLSTATE_PATTERN.test(code) ? code : undefined;
};

const buildThrownCause = (
  step: "verify" | "confirm",
  error: unknown,
): ApiKeyVerificationError => {
  const errorClass = classifyErrorClass(error);
  const sqlState = readSqlState(error);
  return new ApiKeyVerificationError({
    message:
      sqlState === undefined
        ? `API key ${step} failed (${errorClass})`
        : `API key ${step} failed (${errorClass}, SQLSTATE ${sqlState})`,
    step,
    errorClass,
    ...(sqlState === undefined ? {} : { sqlState }),
  });
};

export const apiKeyRowReader =
  (db: ApiKeyVerificationDb): ReadApiKeyRow =>
  async ({ configId, keyHash }) => {
    const [row] = await db
      .select({ enabled: apikey.enabled, expiresAt: apikey.expiresAt })
      .from(apikey)
      .where(and(eq(apikey.key, keyHash), eq(apikey.configId, configId)))
      .limit(1);
    return row ?? null;
  };

const confirmInvalidApiKey = async ({
  configId,
  key,
  readKeyRow,
  now,
}: Omit<
  VerifyApiKeyOutcomeOptions,
  "verifyApiKey"
>): Promise<ApiKeyVerificationOutcome> => {
  const lookup = await Result.tryPromise({
    try: async () =>
      await readKeyRow({
        configId,
        keyHash: await defaultKeyHasher(key),
      }),
    catch: (cause) => buildThrownCause("confirm", cause),
  });
  if (lookup.isErr()) {
    return { status: "undecided", cause: lookup.error };
  }
  const row = lookup.value;
  if (row === null) {
    return { status: "refused", reason: API_KEY_REFUSAL_REASON.invalid };
  }
  if (!row.enabled) {
    return { status: "refused", reason: API_KEY_REFUSAL_REASON.disabled };
  }
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now()) {
    return { status: "refused", reason: API_KEY_REFUSAL_REASON.expired };
  }
  return {
    status: "undecided",
    cause: new ApiKeyVerificationError({
      message: "API key confirm found a live key after INVALID_API_KEY",
      step: "confirm",
      code: "INVALID_API_KEY",
    }),
  };
};

/**
 * Classifies `@better-auth/api-key` verification results into a closed outcome.
 *
 * The plugin catches unexpected database errors and reports `INVALID_API_KEY`,
 * the same code as an unknown key. To avoid treating a failed check as a
 * certain refusal, `INVALID_API_KEY` is confirmed by reading the stored row
 * by its hash and config: only a missing, disabled, or expired row is refused;
 * a failed read or a live row stays `undecided`.
 */
export const verifyApiKeyOutcome = async ({
  configId,
  key,
  verifyApiKey,
  readKeyRow,
  now,
}: VerifyApiKeyOutcomeOptions): Promise<ApiKeyVerificationOutcome> => {
  const verified = await Result.tryPromise({
    try: async () =>
      await verifyApiKey()({
        body: { configId, key },
      }),
    catch: (cause) => buildThrownCause("verify", cause),
  });
  if (verified.isErr()) {
    return { status: "undecided", cause: verified.error };
  }
  const { key: verifiedKey, valid, error } = verified.value;
  if (valid && verifiedKey !== null) {
    return { status: "valid", key: verifiedKey };
  }
  switch (error?.code ?? "") {
    case "KEY_NOT_FOUND":
      return { status: "refused", reason: API_KEY_REFUSAL_REASON.invalid };
    case "KEY_DISABLED":
      return { status: "refused", reason: API_KEY_REFUSAL_REASON.disabled };
    case "KEY_EXPIRED":
      return { status: "refused", reason: API_KEY_REFUSAL_REASON.expired };
    case "RATE_LIMITED":
    case "RATE_LIMIT_EXCEEDED":
    case "USAGE_EXCEEDED": {
      const retryAfterMs = parseRetryAfterMs(error);
      return retryAfterMs === undefined
        ? { status: "limited" }
        : { status: "limited", retryAfterMs };
    }
    case "INVALID_API_KEY":
      return await confirmInvalidApiKey({
        configId,
        key,
        readKeyRow,
        now,
      });
    default: {
      const code = classifyPluginCode(error?.code);
      return {
        status: "undecided",
        cause: new ApiKeyVerificationError({
          message: `Unexpected API key verification code: ${code}`,
          step: "answer",
          code,
        }),
      };
    }
  }
};
