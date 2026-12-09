/**
 * The SQL twin of the citation-authority blend in rerank.ts.
 *
 * Only the corpus-index path blends in TypeScript. The Postgres paths have to
 * score inside the statement, because the keyset cursor predicate must be the
 * *same* expression as the ORDER BY or pagination skips or repeats rows. That
 * leaves one piece of arithmetic living in two runtimes, which is exactly the
 * shape ranking drift takes: authority saturated on one provider and raw on
 * another means the same decision ranks differently depending on which
 * provider served the query.
 *
 * So the constants are imported rather than retyped, every SQL ranking site
 * builds its score here instead of spelling out `+ 0.3 * authority`, and
 * `authority-sql.test.ts` executes these fragments against Postgres and
 * compares them to `saturateAuthority()` value by value.
 */

import { type SQL, sql } from "drizzle-orm";

import {
  courtStanding,
  UNRANKED_COURT_RANK,
} from "@/api/lib/case-law/court-ranks";
import {
  AUTHORITY_PIVOT,
  DEFAULT_AUTHORITY_WEIGHT,
  DEFAULT_COURT_STANDING_WEIGHT,
} from "@/api/lib/legal-search/rerank";

/**
 * `saturateAuthority()` in SQL: `a / (a + pivot)`, clamped at zero.
 *
 * The authority expression is interpolated twice, so pass a column reference
 * or a LATERAL output rather than something that costs anything to evaluate.
 */
export const saturatedAuthoritySql = (authority: SQL): SQL =>
  sql`(GREATEST(${authority}, 0) / (GREATEST(${authority}, 0) + ${sql.raw(String(AUTHORITY_PIVOT))}))`;

/** What authority adds to a lexical score: `weight * saturate(authority)`. */
export const authorityBlendSql = (authority: SQL): SQL =>
  sql`(${sql.raw(String(DEFAULT_AUTHORITY_WEIGHT))} * ${saturatedAuthoritySql(authority)})`;

/** What the deciding court adds to a lexical score: `weight * standing`. */
const courtStandingBlendSql = (standing: SQL): SQL =>
  sql`(${sql.raw(String(DEFAULT_COURT_STANDING_WEIGHT))} * ${standing})`;

/**
 * The court standing for a corpus that holds no decisions. A statute is not
 * decided by a court, so it stands where an unranked court stands and the
 * term contributes nothing: the score stays lexical plus authority.
 */
export const noCourtStandingSql = (): SQL =>
  sql`${sql.raw(String(courtStanding(UNRANKED_COURT_RANK.weight)))}::float8`;

type BlendedRankOptions = {
  /** How much the decision is cited, raw; the fragment saturates it. */
  authority: SQL;
  /**
   * The deciding court's standing for this decision, on [0, 1]
   * (`decisionCourtStandingSql`), evaluated once per row.
   */
  courtStanding: SQL;
  lexicalRank: SQL;
};

/**
 * The blended ranking score: lexical relevance plus the bounded authority and
 * court-standing terms, the same two signals `blendStableCitationAuthority` adds.
 * Both the ORDER BY and the cursor predicate must interpolate this same value,
 * which is why every Postgres ranking path builds it once per statement and
 * reuses the fragment.
 */
export const blendedRankSql = ({
  authority,
  courtStanding: standing,
  lexicalRank,
}: BlendedRankOptions): SQL =>
  sql`(${lexicalRank} + ${authorityBlendSql(authority)} + ${courtStandingBlendSql(standing)})`;
