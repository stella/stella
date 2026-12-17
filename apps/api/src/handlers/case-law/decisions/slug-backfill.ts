import { panic } from "better-result";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { createCaseLawDecisionSlug } from "@stll/api-contract/case-law-decision-route";

import { CASE_LAW_DECISIONS_SLUG_UIDX } from "@/api/db/online-unique-indexes";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_DECISION_RETIRED_SLUGS_PKEY,
  CaseLawSlugsExhaustedError,
} from "@/api/handlers/case-law/decisions/retired-slugs";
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
type SlugWriteRow = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  slug: string | null;
};

/**
 * Which rows a backfill pass writes: those with no slug yet, or also those
 * whose slug no longer matches their docket. The second is the operator's
 * refresh run, started after `count-stale-case-law-slugs.ts`; nothing runs it
 * on its own.
 */
export type CaseLawSlugBackfillMode = "unallocated" | "refresh-stale";

export type CaseLawSlugBackfillResult = {
  written: number;
  failed: number;
};

/** The candidate is held: another decision's current slug, or one it gave up. */
const isSlugUniqueViolation = (error: unknown): boolean =>
  [CASE_LAW_DECISIONS_SLUG_UIDX, CASE_LAW_DECISION_RETIRED_SLUGS_PKEY].some(
    (constraint) =>
      isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, constraint),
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
      if (!isSlugUniqueViolation(error)) {
        throw error;
      }
      // Each candidate is tried in its own savepoint, so a refused one is
      // held when the next is tried: by a current slug, or by a committed
      // retired slug the trigger saw after waiting on the slug index.
      if (
        attemptIndex ===
        CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.length - 1
      ) {
        throw new CaseLawSlugsExhaustedError({
          message: "Every slug candidate of a case-law decision is held",
          cause: error,
        });
      }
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
      async (work) => await withAggregateSavepoint(tx, work),
      row,
    ))
  ) {
    return panic("Locked case-law decision changed during slug refresh");
  }
};

/**
 * Assign a unique public slug to every `case_law_decisions` row whose
 * `slug` is still null, and in the refresh mode also move every slug that no
 * longer matches its docket. Shared by the standalone backfill CLI and the
 * dev seed so the slug algorithm has a single source of truth.
 *
 * Slug assignment first tries the familiar case-number base. A collision
 * retries a stable digest of the persisted decision id; the unique index is
 * the allocator, so the backfill never scans the global slug namespace. A
 * moved slug is kept as the decision's retired slug by the table's trigger,
 * so its old links still find the decision.
 *
 * Idempotent (each write is a compare-and-set on the row's docket and slug)
 * and resumable (keyset by id): a row that fails keeps its slug and cannot
 * stall the scan, so re-running retries the stragglers.
 */
export const backfillCaseLawSlugs = async (
  db: ScopedDb,
  mode: CaseLawSlugBackfillMode = "unallocated",
): Promise<CaseLawSlugBackfillResult> => {
  let lastId: SafeId<"caseLawDecision"> | null = null;
  let written = 0;
  let failed = 0;

  while (true) {
    const idFilter: SQL | undefined =
      lastId === null ? undefined : gt(caseLawDecisions.id, lastId);
    // The refresh judges a slug against its docket in code, so it reads
    // every row; the first pass reads only the unallocated ones.
    const where =
      mode === "refresh-stale"
        ? idFilter
        : and(isNull(caseLawDecisions.slug), idFilter);

    // db-await-in-loop: sequential keyset pagination: next page cursor (lastId) depends on this query
    const rows: SlugWriteRow[] = await db((tx) =>
      tx
        .select({
          id: caseLawDecisions.id,
          slug: caseLawDecisions.slug,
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

    const due = rows.filter(
      (row) => row.slug === null || caseLawDecisionSlugNeedsRefresh(row),
    );
    for (const row of due) {
      try {
        // db-await-in-loop: per-row unique-index compare-and-set; one collision must not abort the batch
        const wrote = await writeCaseLawDecisionSlug(db, row);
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
