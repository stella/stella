/**
 * The database side of the three decision-analysis operator scripts: one
 * connection, and the two reads they share.
 *
 * The connection comes from `CASE_LAW_ANALYSIS_DATABASE_URL` rather than
 * the application's own, because these scripts are meant to run as
 * `stella_case_law_analysis_writer`: SELECT on the columns below and on a
 * corpus tombstone's address, UPDATE on `case_law_decisions.analysis`, nothing
 * else. Every statement here is
 * written against exactly that grant, so a run that reaches for anything
 * more fails loudly instead of silently needing a wider login.
 */

import { panic } from "better-result";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { SQL as SqlFragment } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { databaseRelations } from "@/api/db/database-relations";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { createDatabase, createSqlClient } from "@/api/db/sql-client";
import type { SafeId } from "@/api/lib/branded-types";
import { publisherSummaryMetadataSql } from "@/api/lib/case-law/publisher-summary";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";

import type {
  CourtFilter,
  DecisionAnalysisRow,
} from "./decision-analysis.logic";

/** Small pool: these scripts run one decision at a time under an operator. */
const POOL_SIZE = 4;

export type AnalysisDatabase = ReturnType<typeof openAnalysisDatabase>;

export const openAnalysisDatabase = (url: string) =>
  createDatabase({
    client: createSqlClient({ url, max: POOL_SIZE }),
    relations: databaseRelations,
  });

/**
 * Which packed members have been erased, asked of this login's own
 * connection: a parse is read out of the corpus only after this answers.
 */
export const analysisTombstoneReader = (
  db: AnalysisDatabase,
): CorpusTombstoneReader => corpusTombstoneReaderForTx(db);

const decisionColumns = {
  id: caseLawDecisions.id,
  language: caseLawDecisions.language,
  court: caseLawDecisions.court,
  country: caseLawDecisions.country,
  decisionType: caseLawDecisions.decisionType,
  documentAst: caseLawDecisions.documentAst,
  astS3Key: caseLawDecisions.astS3Key,
  contentHash: caseLawDecisions.contentHash,
  analysis: caseLawDecisions.analysis,
  redactedAt: caseLawDecisions.redactedAt,
  textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
  sourceRowId: caseLawSources.id,
  descriptor: caseLawSources.descriptor,
} as const;

type DecisionSelection = {
  id: SafeId<"caseLawDecision">;
  language: string;
  court: string;
  country: string;
  decisionType: string | null;
  documentAst: unknown;
  astS3Key: string | null;
  contentHash: string | null;
  analysis: unknown;
  redactedAt: Date | null;
  textWithdrawnAt: Date | null;
  sourceRowId: SafeId<"caseLawSource"> | null;
  descriptor: CorpusSourceDescriptor | null;
};

/**
 * A missing source row and a source whose descriptor is null are different
 * answers: the first is a decision whose reuse terms are unknown, which is
 * refused, while the second is a legacy source the descriptor field
 * predates. The join's own id is what separates them.
 */
const sourceOf = (row: DecisionSelection): DecisionAnalysisRow["source"] =>
  row.sourceRowId === null ? null : { descriptor: row.descriptor };

const toRow = (row: DecisionSelection): DecisionAnalysisRow => ({
  id: row.id,
  language: row.language,
  court: row.court,
  country: row.country,
  decisionType: row.decisionType,
  documentAst: row.documentAst,
  astS3Key: row.astS3Key,
  contentHash: row.contentHash,
  analysis: row.analysis,
  redactedAt: row.redactedAt,
  textWithdrawnAt: row.textWithdrawnAt,
  source: sourceOf(row),
});

/**
 * Every named decision in one statement, by id. A left join on the source,
 * so a decision whose source row is missing comes back and is refused for
 * its terms rather than vanishing as "not found"; an id with no row is
 * simply absent from the map, which is what the caller reports.
 */
export const readDecisionRows = async (
  db: AnalysisDatabase,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<Map<string, DecisionAnalysisRow>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select(decisionColumns)
    .from(caseLawDecisions)
    .leftJoin(caseLawSources, eq(caseLawSources.id, caseLawDecisions.sourceId))
    .where(inArray(caseLawDecisions.id, [...decisionIds]));
  return new Map(rows.map((row) => [row.id, toRow(row)]));
};

export type CandidateRow = {
  id: SafeId<"caseLawDecision">;
  court: string;
  country: string;
  citationCount: number;
  citationAuthority: number;
  /** A publisher's own headnote on the row: the only reporting signal stored. */
  reportedInCollection: boolean;
  /** The stored analysis, to tell a current version 3 row from a stale one. */
  analysis: unknown;
  language: string;
  decisionType: string | null;
  documentAst: unknown;
  astS3Key: string | null;
  contentHash: string | null;
  redactedAt: Date | null;
  textWithdrawnAt: Date | null;
  source: DecisionAnalysisRow["source"];
};

/**
 * Where the previous page stopped: the ordering key of its last row. The
 * next page resumes strictly after it, so a run that keeps excluding rows
 * keeps descending the ranking instead of running out of scan window.
 */
export type CandidateCursor = {
  citationAuthority: number;
  citationCount: number;
  id: SafeId<"caseLawDecision">;
};

type ListCandidatesOptions = {
  country?: string | undefined;
  /** Exact stored court names; absent means every court. */
  courts?: CourtFilter;
  minCitations: number;
  /** Rows to read in this page. */
  scan: number;
  /** Resume strictly after this row; absent for the first page. */
  after?: CandidateCursor | undefined;
};

/**
 * Decisions worth analysing first, most-cited first.
 *
 * `citation_authority` is the stored importance signal: a decay-weighted sum
 * over incoming citations that already folds in the citing courts' weights
 * and each citation's polarity, so ordering by it is ordering by how much
 * later case law leans on the decision. Court tier and the publisher
 * headnote are reported beside it rather than mixed into it, because they
 * answer a different question and an operator picking a batch wants to see
 * them.
 */
export const listCandidateRows = async (
  db: Pick<PgAsyncDatabase<PgQueryResultHKT>, "select">,
  { after, country, courts, minCitations, scan }: ListCandidatesOptions,
): Promise<CandidateRow[]> => {
  const filters: SqlFragment[] = [
    isNull(caseLawDecisions.redactedAt),
    isNull(caseLawDecisions.textWithdrawnAt),
    sql`${caseLawDecisions.citationCount} >= ${minCitations}`,
  ];
  if (country !== undefined) {
    filters.push(eq(caseLawDecisions.country, country));
  }
  if (courts !== undefined) {
    filters.push(inArray(caseLawDecisions.court, [...courts]));
  }
  if (after !== undefined) {
    // The ordering key as one tuple comparison, sound only because every
    // term of the ORDER BY below sorts DESC: a mixed direction would need
    // the opposite comparison inside a tie and re-serve or skip rows there.
    filters.push(
      sql`(${caseLawDecisions.citationAuthority}, ${caseLawDecisions.citationCount}, ${caseLawDecisions.id})
          < (${after.citationAuthority}, ${after.citationCount}, ${after.id})`,
    );
  }

  const rows = await db
    .select({
      ...decisionColumns,
      citationCount: caseLawDecisions.citationCount,
      citationAuthority: caseLawDecisions.citationAuthority,
      publisherSummary: publisherSummaryMetadataSql(caseLawDecisions.metadata),
    })
    .from(caseLawDecisions)
    .leftJoin(caseLawSources, eq(caseLawSources.id, caseLawDecisions.sourceId))
    .where(and(...filters))
    .orderBy(
      desc(caseLawDecisions.citationAuthority),
      desc(caseLawDecisions.citationCount),
      desc(caseLawDecisions.id),
    )
    .limit(scan);

  return rows.map((row) => ({
    id: row.id,
    court: row.court,
    country: row.country,
    citationCount:
      row.citationCount ??
      panic("A count the filter compared is stored on the row"),
    citationAuthority: row.citationAuthority,
    reportedInCollection: row.publisherSummary !== null,
    analysis: row.analysis,
    language: row.language,
    decisionType: row.decisionType,
    documentAst: row.documentAst,
    astS3Key: row.astS3Key,
    contentHash: row.contentHash,
    redactedAt: row.redactedAt,
    textWithdrawnAt: row.textWithdrawnAt,
    source: sourceOf(row),
  }));
};

export const candidateAsRow = (row: CandidateRow): DecisionAnalysisRow => ({
  id: row.id,
  language: row.language,
  court: row.court,
  country: row.country,
  decisionType: row.decisionType,
  documentAst: row.documentAst,
  astS3Key: row.astS3Key,
  contentHash: row.contentHash,
  analysis: row.analysis,
  redactedAt: row.redactedAt,
  textWithdrawnAt: row.textWithdrawnAt,
  source: row.source,
});
