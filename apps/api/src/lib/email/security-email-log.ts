import { Result } from "better-result";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  SECURITY_EMAIL_LOG_MAX_ITEMS,
  SECURITY_EMAIL_LOG_RETENTION_DAYS,
  type SecurityEmailKind,
  type SecurityEmailLogItem,
  type SecurityEmailOutcome,
} from "@stll/api-contract/security-email-log";
import type { SecurityAlertEvent } from "@stll/transactional/emails/account-security-alert";

import { securityEmailLog } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import type { EmailSendOutcome } from "@/api/lib/email/transport";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const EXPIRED_SWEEP_BATCH_LIMIT = 500;
const RETENTION_INTERVAL = `${SECURITY_EMAIL_LOG_RETENTION_DAYS} days`;

const SECURITY_EMAIL_LOG_WRITE_FAILED = failureSink({
  event: "email.security_email_log.write_failed",
  expected: [],
});

export const securityEmailKindForAlert = (
  event: SecurityAlertEvent,
): SecurityEmailKind => {
  switch (event.type) {
    case "two-factor-enabled":
      return "two_factor_enabled";
    case "two-factor-disabled":
      return "two_factor_disabled";
    case "two-factor-backup-codes-regenerated":
      return "two_factor_backup_codes_regenerated";
    case "sign-in-method-unlinked":
      return "sign_in_method_unlinked";
    case "organization-role-elevated":
      return "organization_role_elevated";
  }
};

export const securityEmailOutcomeFromSend = (
  outcome: EmailSendOutcome,
): { outcome: SecurityEmailOutcome; providerMessageId: string | null } => {
  switch (outcome.type) {
    case "accepted":
      return {
        outcome: "accepted",
        providerMessageId: outcome.providerMessageId,
      };
    case "accepted_untracked":
      return { outcome: "accepted_untracked", providerMessageId: null };
    case "skipped":
      return { outcome: "skipped", providerMessageId: null };
  }
};

type SecurityEmailLogDatabase = {
  transaction: <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
};

type RecordSecurityEmailDispatchOptions = {
  userId: SafeId<"user">;
  kind: SecurityEmailKind;
  outcome: SecurityEmailOutcome;
  providerMessageId?: string | null;
};

export const createSecurityEmailLogStore = (
  database: SecurityEmailLogDatabase,
) => ({
  /**
   * Records a metadata-only dispatch entry for the user and sweeps a bounded
   * batch of expired entries across all users. Logging failures are observed
   * and never break the auth flow.
   */
  async record({
    userId,
    kind,
    outcome,
    providerMessageId = null,
  }: RecordSecurityEmailDispatchOptions): Promise<void> {
    const recorded = await Result.tryPromise({
      try: async () => {
        await withAggregateTransaction(database, async (tx) => {
          // audit: skip - Security email dispatch bookkeeping; no tenant mutation.
          await tx.insert(securityEmailLog).values({
            id: Bun.randomUUIDv7(),
            userId,
            kind,
            outcome,
            providerMessageId,
          });
          const expired = await tx
            .select({ id: securityEmailLog.id })
            .from(securityEmailLog)
            .where(
              sql`${securityEmailLog.createdAt} < now() - (${RETENTION_INTERVAL})::interval`,
            )
            .limit(EXPIRED_SWEEP_BATCH_LIMIT);
          if (expired.length > 0) {
            // audit: skip - Retention expiry of security email bookkeeping; no member action.
            await tx.delete(securityEmailLog).where(
              inArray(
                securityEmailLog.id,
                expired.map((row) => row.id),
              ),
            );
          }
        });
      },
      catch: (error) => error,
    });
    if (Result.isError(recorded)) {
      observeFailure(recorded.error, { sink: SECURITY_EMAIL_LOG_WRITE_FAILED });
    }
  },

  /**
   * Returns the authenticated user's recent security email metadata within the
   * retention window, newest first. Provider message ids stay server-side.
   */
  async listRecent(userId: SafeId<"user">): Promise<SecurityEmailLogItem[]> {
    const rows = await withAggregateTransaction(
      database,
      async (tx) =>
        await tx
          .select({
            id: securityEmailLog.id,
            kind: securityEmailLog.kind,
            outcome: securityEmailLog.outcome,
            createdAt: securityEmailLog.createdAt,
          })
          .from(securityEmailLog)
          .where(
            and(
              eq(securityEmailLog.userId, userId),
              sql`${securityEmailLog.createdAt} >= now() - (${RETENTION_INTERVAL})::interval`,
            ),
          )
          .orderBy(desc(securityEmailLog.createdAt))
          .limit(SECURITY_EMAIL_LOG_MAX_ITEMS),
    );

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      outcome: row.outcome,
      createdAt: row.createdAt.toISOString(),
    }));
  },
});
