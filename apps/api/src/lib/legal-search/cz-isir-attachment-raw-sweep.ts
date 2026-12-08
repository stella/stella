import { Result } from "better-result";
import { and, eq, inArray, lte, notExists, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisionAliases as aliases,
  caseLawDecisionAliasMovedIdentities as movedIdentities,
  caseLawDecisions as decisions,
  caseLawDecisionSourceIdentities as identities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments as attachments,
  caseLawIsirAttachmentRaw as ownership,
  caseLawIsirStruckOffProceedings as fence,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { deleteS3ObjectWithSignal } from "@/api/lib/s3";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

const SWEEP_LIMIT = 16;
const RETRY_DELAY_MS = 5 * 60_000;
const SWEEP_TIMEOUT_MS = 60_000;

const isirAttachmentDeleteFailed = failureSink({
  event: "legalsearch.sweepIsirAttachmentRaw.delete_error",
  expected: [],
});

const rawOwnerOrCanonical = (tx: Transaction, ownerId: SQLWrapper) =>
  sql`${ownerId} IN (
    ${ownership.hostDecisionId},
    (${tx
      .select({ id: aliases.canonicalDecisionId })
      .from(aliases)
      .where(eq(aliases.retiredDecisionId, ownership.hostDecisionId))})
  )`;

/** Layout migration can publish the equivalent key after staging its copy. */
const sameRawPayload = (key: SQLWrapper) =>
  sql`substring(${key} FROM '/([0-9a-f]{64})$') = right(${ownership.rawKey}, 64)`;

const noLiveRawReference = (tx: Transaction) =>
  and(
    notExists(
      tx
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            rawOwnerOrCanonical(tx, decisions.id),
            or(
              sameRawPayload(decisions.sourceRawS3Key),
              sameRawPayload(decisions.parsedSourceRawS3Key),
            ),
          ),
        ),
    ),
    notExists(
      tx
        .select({ id: identities.decisionId })
        .from(identities)
        .where(
          and(
            eq(identities.sourceRawS3Key, ownership.rawKey),
            rawOwnerOrCanonical(tx, identities.decisionId),
          ),
        ),
    ),
    notExists(
      tx
        .select({ id: movedIdentities.retiredDecisionId })
        .from(movedIdentities)
        .innerJoin(
          identities,
          and(
            eq(identities.sourceId, movedIdentities.sourceId),
            eq(identities.sourceDocumentId, movedIdentities.sourceDocumentId),
          ),
        )
        .where(
          and(
            eq(movedIdentities.retiredDecisionId, ownership.hostDecisionId),
            eq(identities.sourceRawS3Key, ownership.rawKey),
          ),
        ),
    ),
    notExists(
      tx
        .select({ id: caseLawDecisionSupplements.decisionId })
        .from(caseLawDecisionSupplements)
        .where(
          and(
            rawOwnerOrCanonical(tx, caseLawDecisionSupplements.decisionId),
            eq(caseLawDecisionSupplements.sourceRawS3Key, ownership.rawKey),
          ),
        ),
    ),
    notExists(
      tx
        .select({ id: attachments.hostDecisionId })
        .from(attachments)
        .where(
          and(
            rawOwnerOrCanonical(tx, attachments.hostDecisionId),
            or(
              eq(attachments.sourceRawS3Key, ownership.rawKey),
              eq(attachments.documentBodyS3Key, ownership.rawKey),
            ),
          ),
        ),
    ),
  );

const claimIsirAttachmentRaw = async (scopedDb: ScopedDb) =>
  await scopedDb(async (tx) => {
    const { items } = await readCursorPage(
      tx
        .select({ rawKey: ownership.rawKey })
        .from(fence)
        .innerJoin(
          ownership,
          and(
            eq(ownership.sourceId, fence.sourceId),
            eq(ownership.fileMark, fence.fileMark),
            eq(ownership.courtCode, fence.courtCode),
          ),
        )
        .where(
          and(
            lte(ownership.settleAfter, sql`now()`),
            lte(ownership.nextAttemptAt, sql`now()`),
            noLiveRawReference(tx),
          ),
        )
        .orderBy(ownership.nextAttemptAt, ownership.rawKey),
      { limit: SWEEP_LIMIT, cursorForItem: ({ rawKey }) => rawKey },
    );
    const keys = items.map(({ rawKey }) => rawKey);
    if (keys.length === 0) {
      return keys;
    }
    // Recheck the due time in the update, so overlapping ticks cannot
    // both claim a key. An abandoned claim becomes due again.
    const claimed = await tx
      .update(ownership)
      .set({
        nextAttemptAt: sql`now() + ${RETRY_DELAY_MS} * interval '1 millisecond'`,
      })
      .where(
        and(
          inArray(ownership.rawKey, keys),
          lte(ownership.settleAfter, sql`now()`),
          lte(ownership.nextAttemptAt, sql`now()`),
          noLiveRawReference(tx),
        ),
      )
      .returning({ rawKey: ownership.rawKey });
    return claimed.map(({ rawKey }) => rawKey);
  });

type SweepIsirAttachmentRaw = {
  scopedDb: ScopedDb;
  signal: AbortSignal;
  deleteRaw?: typeof deleteS3ObjectWithSignal;
};

export const sweepIsirAttachmentRaw = async ({
  scopedDb,
  signal,
  deleteRaw = deleteS3ObjectWithSignal,
}: SweepIsirAttachmentRaw) => {
  const keys = await claimIsirAttachmentRaw(scopedDb);
  const swept: string[] = [];
  const sweepSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(SWEEP_TIMEOUT_MS),
  ]);
  for (const key of keys) {
    sweepSignal.throwIfAborted();
    const outcome = await Result.tryPromise({
      try: async () => await deleteRaw(key, sweepSignal),
      catch: (cause) => cause,
    });
    if (Result.isError(outcome)) {
      observeFailure(outcome.error, {
        sink: isirAttachmentDeleteFailed,
        ctx: { step: "sweepIsirAttachmentRaw.delete" },
      });
    } else {
      swept.push(key);
    }
  }
  if (swept.length > 0) {
    await scopedDb(async (tx) => {
      const removed = await tx
        .delete(ownership)
        .where(inArray(ownership.rawKey, swept))
        .returning({ key: ownership.rawKey });
      await recordSystemAudit(tx, "system:case-law-isir-attachment-raw", {
        subject: createSafeId<"systemScriptRun">(),
        counts: { ownedKeys: 0, sweptKeys: removed.length, scannedPages: 0 },
      });
    });
  }
  return { claimed: keys.length, swept: swept.length };
};
