import { panic, Result } from "better-result";
import { expect } from "bun:test";
import { sql, TransactionRollbackError } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/pglite";

import { toSafeId } from "@/api/lib/branded-types";
import type { corpusProjectionLegacyFixture } from "@/api/tests/helpers/corpus-projection-legacy-fixture";

export type Served = { entityId: string; revision: string };

export const revisionId = (revision: string) =>
  toSafeId<"corpusIndexProjectionIntent">(revision);

/** The restore guard's refusals: this migration's, and the guard it replaces. */
const RESTORE_REFUSALS = [
  "only a queued copy its upsert state keeps serving can be restored",
  "only a never-deleted revision can be restored",
  "only a revision its unchanged upsert state still names can be restored",
];

/** Every message of a failed statement, down its chain of causes. */
const messagesOf = (error: unknown): string =>
  error instanceof Error ? `${error.message}\n${messagesOf(error.cause)}` : "";

/**
 * Fixture writes that queue a case-law copy its state still names, and the
 * restore any writer would attempt on it.
 */
export const supersededCopyFixture = (
  getDb: () => ReturnType<typeof drizzle>,
  {
    changeDesired,
    fingerprint,
    previousPrepare,
    run,
    uuid,
  }: ReturnType<typeof corpusProjectionLegacyFixture>,
) => {
  /** The copy is queued one change behind, then a second change goes by. */
  const queueThenDrift = async (
    { entityId, revision }: Served,
    between: (entityId: string) => Promise<void> = async () => undefined,
  ) => {
    await changeDesired(entityId, 2, {
      action: "upsert",
      fingerprint: fingerprint(1),
    });
    await previousPrepare(entityId, revision);
    await between(entityId);
    await changeDesired(entityId, 3, {
      action: "upsert",
      fingerprint: fingerprint(2),
    });
  };

  const recordJob = async (
    entityId: string,
    operation: string,
    status: "succeeded" | "failed",
  ) => {
    await run(sql`
      INSERT INTO case_law_index_jobs (
        id, decision_id, operation, status, error_message
      ) VALUES (
        ${uuid()}, ${entityId}, ${operation}, ${status},
        ${status === "failed" ? "the operation failed" : null}
      )
    `);
  };

  /** The canonical row of a redaction. */
  const redactRow = async (entityId: string) => {
    await run(sql`
      UPDATE case_law_decisions
      SET redacted_at = clock_timestamp(), content_hash = NULL
      WHERE id = ${entityId}
    `);
  };

  /** A change of the decision that records no erasure. */
  const replaceText = async (entityId: string) => {
    await run(sql`
      UPDATE case_law_decisions
      SET content_hash = ${fingerprint(3)}, updated_at = clock_timestamp()
      WHERE id = ${entityId}
    `);
  };

  /**
   * The restore as any writer would issue it, rolled back when admitted: true
   * when the guard admits it (the update returned the revision), false when the
   * restore guard refuses it. Any other failure is rethrown, so a refusal is
   * never a missing row or an unrelated error.
   */
  const guardAdmitsRestore = async (revision: string): Promise<boolean> => {
    const attempted = await Result.tryPromise(
      async () =>
        await getDb().transaction(async (tx) => {
          const updated = await tx.execute<{ id: string }>(sql`
            UPDATE corpus_index_projection_intents
            SET status = 'applied', cleanup_not_before = NULL,
                lease_token = NULL, lease_expires_at = NULL
            WHERE id = ${revision}
            RETURNING id::text AS id
          `);
          expect(updated.rows).toEqual([{ id: revision }]);
          tx.rollback();
        }),
    );
    if (attempted.isOk()) {
      return panic("An admitted restore must roll back");
    }
    if (attempted.error.cause instanceof TransactionRollbackError) {
      return true;
    }
    const messages = messagesOf(attempted.error);
    if (RESTORE_REFUSALS.some((refusal) => messages.includes(refusal))) {
      return false;
    }
    return panic("The restore failed for another reason", attempted.error);
  };

  return {
    guardAdmitsRestore,
    queueThenDrift,
    recordJob,
    redactRow,
    replaceText,
  };
};
