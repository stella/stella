import { Result } from "better-result";
import { eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { randomInt } from "node:crypto";

import { CONFIRMATION_OTP_LENGTH } from "@stll/api-contract/domain-schemas";
import { Temporal } from "@stll/time";

import { verification } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import {
  hashStoredCode,
  storedCodeMatches,
} from "@/api/lib/auth/email-otp-storage";
import { lockAccountRowByEmail } from "@/api/lib/db/account-row";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";
import { checkSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";

/**
 * Maps each two-factor management action to its own confirmation OTP purpose
 * so a code issued for one operation (e.g. enabling 2FA or viewing backup
 * codes) cannot be replayed against another (e.g. disabling 2FA).
 */
export const TWO_FACTOR_MANAGE_OTP_PURPOSE = {
  enable: "two-factor-enable",
  disable: "two-factor-disable",
  "get-totp-uri": "two-factor-get-totp-uri",
  "generate-backup-codes": "two-factor-generate-backup-codes",
} as const;

type TwoFactorManageAction = keyof typeof TWO_FACTOR_MANAGE_OTP_PURPOSE;

export type TwoFactorManageOtpPurpose =
  (typeof TWO_FACTOR_MANAGE_OTP_PURPOSE)[TwoFactorManageAction];

export const TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE = {
  "/two-factor/enable": TWO_FACTOR_MANAGE_OTP_PURPOSE.enable,
  "/two-factor/disable": TWO_FACTOR_MANAGE_OTP_PURPOSE.disable,
  "/two-factor/get-totp-uri": TWO_FACTOR_MANAGE_OTP_PURPOSE["get-totp-uri"],
  "/two-factor/generate-backup-codes":
    TWO_FACTOR_MANAGE_OTP_PURPOSE["generate-backup-codes"],
} as const satisfies Record<
  `/two-factor/${TwoFactorManageAction}`,
  TwoFactorManageOtpPurpose
>;

export type TwoFactorManagePath =
  keyof typeof TWO_FACTOR_MANAGE_PATH_OTP_PURPOSE;

/**
 * Discriminates which flow a confirmation OTP belongs to. Scopes the
 * verification-table identifier (`${purpose}:${email}`) so codes issued for
 * different flows never collide, even for the same email.
 */
type ConfirmationOtpPurpose =
  "delete-account" | "unlink-account" | TwoFactorManageOtpPurpose;

const CONFIRMATION_OTP_EXPIRY_MS = 5 * 60 * 1000;

const confirmationOtpIdentifier = (
  purpose: ConfirmationOtpPurpose,
  email: string,
): string => `${purpose}:${email}`;

/**
 * Generates a cryptographically secure 6-digit numeric code (as a string).
 * `randomInt` draws uniformly over `[100_000, 1_000_000)` (rejection sampling
 * under the hood), so unlike `Uint32 % 900_000` it has no modulo bias.
 */
export const generateSixDigitOtp = (): string =>
  randomInt(
    10 ** (CONFIRMATION_OTP_LENGTH - 1),
    10 ** CONFIRMATION_OTP_LENGTH,
  ).toString();

type CreateConfirmationOtpParams = {
  purpose: ConfirmationOtpPurpose;
  email: string;
};

/**
 * Generates and stores a confirmation OTP for the given purpose. Locks the
 * user row by email first so concurrent requests for the same email
 * serialize instead of racing on the verification table, then replaces any
 * existing code for this purpose/email with a fresh one that expires in 5
 * minutes. Returns the generated code so callers can email or (in dev) log
 * it.
 */
export const createConfirmationOtp = async ({
  purpose,
  email,
}: CreateConfirmationOtpParams): Promise<Result<string, HandlerError>> => {
  const access = checkSessionCredentialIssuer("confirmationCode", {
    userId: null,
    email,
  });
  if (Result.isError(access)) {
    return Result.err(access.error);
  }
  return await Result.tryPromise({
    try: async () => {
      const identifier = confirmationOtpIdentifier(purpose, email);
      const otp = generateSixDigitOtp();

      await rootDb.transaction(async (tx) => {
        // Lock the user row by email first to serialize OTP requests for this email
        await lockAccountRowByEmail(tx, email);

        // Now we delete any existing OTP records for this identifier safely
        await tx
          .delete(verification)
          .where(eq(verification.identifier, identifier));

        const id = Bun.randomUUIDv7();
        await tx.insert(verification).values({
          id,
          identifier,
          value: hashStoredCode(otp),
          expiresAt: new Date(
            Temporal.Now.instant().epochMilliseconds +
              CONFIRMATION_OTP_EXPIRY_MS,
          ),
        });
      });

      return otp;
    },
    catch: (err) =>
      new HandlerError({
        status: 500,
        message: "Database operation failed",
        cause: err,
      }),
  });
};

/**
 * Purpose-specific error codes. Threaded in by callers whose frontend maps
 * codes to localized messages (e.g. account deletion) so this generic helper
 * surfaces that catalog's codes without depending on any one flow's error
 * module.
 */
type ConfirmationOtpErrorCodes = {
  invalid: HandlerErrorCode;
  expired: HandlerErrorCode;
};

type VerifyConfirmationOtpParams = {
  purpose: ConfirmationOtpPurpose;
  email: string;
  code: string;
  errorCode?: ConfirmationOtpErrorCodes;
};

type ConfirmationOtpRow = typeof verification.$inferSelect;

/**
 * Minimal root-database surface the atomic consume needs: a single
 * `DELETE ... RETURNING` on the verification table. Written structurally (not
 * `Pick<typeof rootDb, "delete">`, whose driver-specific result types reject a
 * PGlite test instance, and without importing a test-only type) so both the
 * bun-sql `rootDb` pool and a test database satisfy it. Deliberately not the
 * full `rootDb` type and, crucially, not a caller `Transaction` — see the
 * class note on `verifyConfirmationOtp` for why the burn must never run on a
 * caller's transaction.
 */
type ConfirmationOtpConsumeDb = {
  delete: (table: typeof verification) => {
    where: (condition: SQL) => {
      returning: () => PromiseLike<ConfirmationOtpRow[]>;
    };
  };
};

/**
 * Test-only seam for {@link verifyConfirmationOtp}. Runs the atomic
 * consume-and-verify against the supplied *root* database handle so a test can
 * inject its PGlite instance. Production code must call
 * `verifyConfirmationOtp`, which binds this to the module-level `rootDb` pool,
 * or `runConfirmedTransaction`, which commits a refused code's burn itself; do
 * not call this with any other caller transaction (see the class note below).
 */
export const consumeConfirmationOtp = async (
  db: ConfirmationOtpConsumeDb,
  { purpose, email, code, errorCode }: VerifyConfirmationOtpParams,
): Promise<Result<void, HandlerError>> => {
  const access = checkSessionCredentialIssuer("confirmationCode", {
    userId: null,
    email,
  });
  if (Result.isError(access)) {
    return Result.err(access.error);
  }
  return await Result.tryPromise({
    try: async () => {
      const identifier = confirmationOtpIdentifier(purpose, email);

      const [consumed] = await db
        .delete(verification)
        .where(eq(verification.identifier, identifier))
        .returning();

      if (!consumed || !storedCodeMatches(code, consumed.value)) {
        throw new HandlerError({
          ...(errorCode ? { code: errorCode.invalid } : {}),
          status: 400,
          message: "Invalid verification code",
        });
      }

      if (
        consumed.expiresAt.getTime() < Temporal.Now.instant().epochMilliseconds
      ) {
        throw new HandlerError({
          ...(errorCode ? { code: errorCode.expired } : {}),
          status: 400,
          message: "Verification code has expired",
        });
      }
    },
    catch: (err) =>
      err instanceof HandlerError
        ? err
        : new HandlerError({
            status: 500,
            message: "Database operation failed",
            cause: err,
          }),
  });
};

/**
 * Verifies and consumes a confirmation OTP for the given purpose. A single
 * `DELETE ... RETURNING` claims the row atomically, so two concurrent requests
 * can never both succeed on the same code (closing the check-then-delete
 * replay window). The row is removed whether the code is correct, wrong
 * (burn-on-first-attempt), or expired; the returned result only decides which
 * error, if any, to surface.
 *
 * Class: a state change that must survive an enclosing rollback. The burn has
 * to commit even when the caller's own business transaction aborts — otherwise
 * a wrong/expired guess that makes the caller roll back (e.g. account deletion
 * hitting a sole-owner check, or any failed verification) would restore the
 * row and reopen the code to replay/guessing. This function therefore takes no
 * caller database or transaction: the consume always runs on the module-level
 * `rootDb` pool, on its own connection, committing independently. Callers must
 * run their destructive work in a *separate* transaction, only after a
 * successful verify, so an abort there can never un-burn a consumed code.
 */
export const verifyConfirmationOtp = async (
  params: VerifyConfirmationOtpParams,
): Promise<Result<void, HandlerError>> =>
  await consumeConfirmationOtp(rootDb, params);

type ConfirmedTransactionOptions<T> = {
  confirmation: VerifyConfirmationOtpParams;
  /**
   * Locks taken before the code is read. A refusal here (for example a busy
   * row) rolls back without touching the code, so the same code retries.
   */
  beforeConsume: (tx: Transaction) => Promise<void>;
  /**
   * The confirmed work. An abort here rolls the consume back with it, so a
   * correct code stays usable for a retry; nothing else can observe it.
   */
  afterConsume: (tx: Transaction) => Promise<T>;
};

/**
 * Runs confirmed work in one transaction with the code's consume. A wrong or
 * expired code is returned rather than thrown, so the transaction commits and
 * that guess stays burned — the same guarantee as `verifyConfirmationOtp`.
 * Only a correct code can be restored, by a later abort of the confirmed work.
 */
export const runConfirmedTransaction = async <T>({
  confirmation,
  beforeConsume,
  afterConsume,
}: ConfirmedTransactionOptions<T>): Promise<Result<T, HandlerError>> => {
  const access = checkSessionCredentialIssuer("confirmationCode", {
    userId: null,
    email: confirmation.email,
  });
  if (Result.isError(access)) {
    return Result.err(access.error);
  }
  return await rootDb.transaction(async (tx) => {
    await beforeConsume(tx);
    const consumed = await consumeConfirmationOtp(tx, confirmation);
    if (Result.isError(consumed)) {
      return Result.err(consumed.error);
    }
    return Result.ok(await afterConsume(tx));
  });
};
