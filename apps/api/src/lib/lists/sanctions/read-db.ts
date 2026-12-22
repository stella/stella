import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";

import { stellaPublicSanctionsReader } from "@/api/db/rls";
import type { RlsDatabase } from "@/api/db/scoped";
import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";

export type SanctionsReadTransaction = Pick<Transaction, "select" | "execute">;

/** Screening needs only global reference-data reads, including for signed-in callers. */
export type SanctionsReadDb = <T>(
  fn: (tx: SanctionsReadTransaction) => Promise<T>,
) => Promise<T>;

const PUBLIC_SANCTIONS_READ_DB = Symbol("sanctionsPublicReadDb");
export type SanctionsPublicReadDb = SanctionsReadDb & {
  [PUBLIC_SANCTIONS_READ_DB]: true;
  validateRole: () => Promise<Result<void, SanctionsPublicRoleError>>;
};
const PUBLIC_SANCTIONS_STATEMENT_TIMEOUT_MS = 10_000;

export class SanctionsPublicRoleError extends TaggedError(
  "SanctionsPublicRoleError",
)<{ message: string }> {}

/** The role has no tenant grants; a read-only transaction also prevents SQL writes. */
export const createSanctionsPublicReadDb = <
  TTransaction extends SanctionsReadTransaction,
>(
  database: RlsDatabase<TTransaction>,
): SanctionsPublicReadDb => {
  const read = async <T>(
    fn: (tx: SanctionsReadTransaction) => T | Promise<T>,
  ): Promise<T> =>
    await database.transaction(async (tx) => {
      await tx.execute(sql`SELECT
        set_config('role', ${stellaPublicSanctionsReader.name}, true),
        set_config('transaction_read_only', 'on', true)`);
      await setSharedStatementTimeout(
        tx,
        PUBLIC_SANCTIONS_STATEMENT_TIMEOUT_MS,
      );
      return await fn(tx);
    });
  // Settled only: a caller that finds the role unvalidated probes it under
  // its own read, so no caller awaits another's probe, and a failed probe is
  // answered to its caller alone and tried again by the next.
  let roleValidation: { status: "unvalidated" } | { status: "validated" } = {
    status: "unvalidated",
  };
  const validateRole = async () => {
    switch (roleValidation.status) {
      case "validated":
        return Result.ok(undefined);
      case "unvalidated": {
        // Probe outside screening: its recoverable list failures must not
        // mask a deployment that cannot assume the anonymous reader role.
        const probed = await Result.tryPromise({
          try: async () => await read(() => undefined),
          catch: () =>
            new SanctionsPublicRoleError({
              message: "Public sanctions database role is unavailable",
            }),
        });
        if (probed.isOk()) {
          roleValidation = { status: "validated" };
        }
        return probed;
      }
      default:
        roleValidation satisfies never;
        return panic("Unhandled sanctions role validation state");
    }
  };
  read[PUBLIC_SANCTIONS_READ_DB] = true as const;
  read.validateRole = validateRole;
  return read;
};
