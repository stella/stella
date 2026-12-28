import { TaggedError } from "better-result";
import { inArray } from "drizzle-orm";

import { caseLawDecisionRetiredSlugs } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";

/**
 * The constraint the `case_law_decision_retire_slug` trigger names when a
 * decision takes a slug another decision gave up. It differs from the slug
 * index's name, so a writer tells a race on a retired slug (retry, and the
 * slug reads as retired) from a ladder whose candidates are all taken.
 */
export const CASE_LAW_DECISION_RETIRED_SLUGS_PKEY =
  "case_law_decision_retired_slugs_pkey";

/**
 * Every candidate of a decision's slug ladder is held, by another decision's
 * current slug or one it gave up. Terminal: a retry meets the same ladder, so
 * it is never contention. `cause` is the last candidate's refusal, if a write
 * met one.
 */
export class CaseLawSlugsExhaustedError extends TaggedError(
  "CaseLawSlugsExhaustedError",
)<{
  message: string;
  cause?: unknown;
}> {}

/**
 * Which of these candidate slugs a decision gave up, read in the writing
 * transaction. A new decision skips them before it inserts: inside a ladder
 * of `ON CONFLICT DO NOTHING` inserts, the trigger's refusal would abort the
 * transaction. The trigger stays the check for a slug given up while the
 * writer runs.
 */
export const retiredCaseLawSlugsTx = async (
  tx: Transaction,
  candidates: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (candidates.length === 0) {
    return new Set();
  }
  const rows = await tx
    .select({ slug: caseLawDecisionRetiredSlugs.slug })
    .from(caseLawDecisionRetiredSlugs)
    .where(inArray(caseLawDecisionRetiredSlugs.slug, [...new Set(candidates)]));
  return new Set(rows.map(({ slug }) => slug));
};
