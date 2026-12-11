import { panic } from "better-result";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { createCaseLawDecisionSlug } from "@stll/api-contract/case-law-decision-route";

import { CASE_LAW_DECISIONS_SLUG_UIDX } from "@/api/db/online-unique-indexes";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugNeedsRefresh,
  createCaseLawDecisionSlugCandidate,
} from "@/api/handlers/case-law/decisions/slug";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

const BATCH_SIZE = 200;
type BackfillRow = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
};
type SlugWriteRow = BackfillRow & { slug: string | null };

export type CaseLawSlugBackfillResult = {
  written: number;
  failed: number;
};

const isSlugUniqueViolation = (error: unknown): boolean =>
  isPgConstraintError(
    error,
    PG_ERROR.UNIQUE_VIOLATION,
    CASE_LAW_DECISIONS_SLUG_UIDX,
  );

/** Allocate a slug for the observed docket, with the row id as collision salt.
 * The caller may lend a savepoint so a retry stays within its identity write. */
const writeCaseLawDecisionSlug = async (
  db: ScopedDb,
  row: SlugWriteRow,
): Promise<boolean> => {
  const baseSlug = createCaseLawDecisionSlug(row.caseNumber);

  for (const [
    attemptIndex,
    attempt,
  ] of CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.entries()) {
    const slug = createCaseLawDecisionSlugCandidate({
      baseSlug,
      identity: row.id,
      attempt,
    });
    const write = replayWrite(caseLawDecisions, {
      slug,
      updatedAt:
        row.slug === null ? sql`${caseLawDecisions.updatedAt}` : sql`now()`,
    });

    try {
      // Both the docket and slug must still match the selected row.
      const updated = await db((tx) =>
        // audit: skip — assigns a derived URL to public corpus data
        tx
          .update(caseLawDecisions)
          .set(write.set)
          .where(
            and(
              write.setWhere,
              eq(caseLawDecisions.id, row.id),
              eq(caseLawDecisions.caseNumber, row.caseNumber),
              row.slug === null
                ? isNull(caseLawDecisions.slug)
                : eq(caseLawDecisions.slug, row.slug),
            ),
          )
          .returning({ id: caseLawDecisions.id }),
      );

      return updated.length > 0;
    } catch (error) {
      if (
        isSlugUniqueViolation(error) &&
        attemptIndex < CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.length - 1
      ) {
        continue;
      }
      throw error;
    }
  }

  return false;
};

/** Refresh an allocated reader slug in the transaction holding its updated identity. */
export const refreshCaseLawDecisionSlugTx = async (
  tx: Transaction,
  row: SlugWriteRow,
): Promise<void> => {
  if (
    caseLawDecisionSlugNeedsRefresh(row) &&
    !(await writeCaseLawDecisionSlug(
      (work) => withAggregateSavepoint(tx, work),
      row,
    ))
  ) {
    return panic("Locked case-law decision changed during slug refresh");
  }
};

/**
 * Assign a unique public slug to every `case_law_decisions` row whose
 * `slug` is still null. Shared by the standalone backfill CLI and the
 * dev seed so the slug algorithm has a single source of truth.
 *
 * Slug assignment first tries the familiar case-number base. A collision
 * retries a stable digest of the persisted decision id; the unique index is
 * the allocator, so the backfill never scans the global slug namespace.
 *
 * Idempotent (only processes null-slug rows) and resumable (keyset by id):
 * a row that fails stays null and cannot stall the scan, so re-running
 * retries the stragglers.
 */
export const backfillCaseLawSlugs = async (
  db: ScopedDb,
): Promise<CaseLawSlugBackfillResult> => {
  let lastId: SafeId<"caseLawDecision"> | null = null;
  let written = 0;
  let failed = 0;

  while (true) {
    const idFilter: SQL | undefined =
      lastId === null ? undefined : gt(caseLawDecisions.id, lastId);
    const where = idFilter
      ? and(isNull(caseLawDecisions.slug), idFilter)
      : isNull(caseLawDecisions.slug);

    // db-await-in-loop: sequential keyset pagination: next page cursor (lastId) depends on this query
    const rows: BackfillRow[] = await db((tx) =>
      tx
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
        })
        .from(caseLawDecisions)
        .where(where)
        .orderBy(asc(caseLawDecisions.id))
        .limit(BATCH_SIZE),
    );

    if (rows.length === 0) {
      break;
    }

    for (const row of rows) {
      try {
        // db-await-in-loop: per-row unique-index compare-and-set; one collision must not abort the batch
        const wrote = await writeCaseLawDecisionSlug(db, {
          ...row,
          slug: null,
        });
        if (wrote) {
          written += 1;
        }
      } catch (error) {
        failed += 1;
        captureError(
          error,
          handlerErrorContext("decisions.backfillCaseLawSlugs", {
            decisionId: row.id,
            step: "backfillCaseLawSlugs",
          }),
        );
      }
    }

    lastId = rows.at(-1)?.id ?? lastId;
  }

  return { written, failed };
};
