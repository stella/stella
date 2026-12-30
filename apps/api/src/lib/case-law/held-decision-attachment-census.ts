import { panic } from "better-result";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { Subquery } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ecliKeysMatchSql } from "@/api/lib/case-law/case-number-match-key";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import type { DecisionCourtUnrecognizedError } from "@/api/lib/case-law/decision-court-identity";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { readLeading } from "@/api/lib/db/read-bounded";
import {
  HELD_DECISION_ATTACHMENTS,
  type HeldDecisionAttachment,
} from "@/api/lib/legal-search/held-decision-attachment";
import {
  HELD_DECISION_ATTACHING_BASES,
  HELD_DECISION_MATCH_BASIS,
  HELD_DECISION_REVIEW,
  type HeldDecisionMatchBasis,
  type HeldDecisionReview,
} from "@/api/lib/legal-search/held-decision-attachment-values";

/** Rows each finding lists at most; the counts are exact. */
const HELD_DECISION_ATTACHMENT_CENSUS_SAMPLE = 20;

export type HeldDecisionAttachmentCensus = {
  adapterKey: string;
  /** Listed identities still held as unread-detail evidence. */
  unreadDetail: { count: number };
  /**
   * Records with a page that did not establish the deciding court. `waiting`
   * ones hold neither a row nor an attachment. `stored` ones do, and keep it
   * as it was written; their evidence stays after a later page names the
   * court, so that number is an upper bound.
   */
  courtUnrecognized: { waiting: number; stored: number };
  /** Records about decisions no source holds yet, retained and never a row. */
  unmatched: { count: number };
  /**
   * Attached records whose host decision is gone or redacted: an erasure or
   * a merge that did not park them. Should be 0.
   */
  hostVanished: {
    count: number;
    sample: { sourceDocumentId: string; hostDecisionId: string }[];
  };
  /**
   * Decisions of the attaching source stored as rows of their own whose ECLI
   * a host decision also carries: a duplicate the attach step exists to
   * prevent, typically from a record written before its host arrived. Should
   * be 0.
   */
  ownRowsMatchingHost: {
    count: number;
    sample: { decisionId: string; hostDecisionId: string }[];
  };
  /**
   * Records parked for a reader, per typed review: several held decisions
   * matched, or the court and docket are held only under another date. Never
   * silent: each is counted exactly and listed with its candidates.
   */
  review: Record<HeldDecisionReview, HeldDecisionReviewFinding>;
};

type HeldDecisionReviewFinding = {
  count: number;
  sample: {
    sourceDocumentId: string;
    matchBasis: HeldDecisionMatchBasis;
    candidateDecisionIds: string[];
  }[];
};

/** The bases a parked record of each review is stored under. */
const REVIEW_BASES = {
  [HELD_DECISION_REVIEW.SEVERAL_HELD]: HELD_DECISION_ATTACHING_BASES,
  [HELD_DECISION_REVIEW.SOURCE_POLICY]: [
    HELD_DECISION_MATCH_BASIS.SOURCE_POLICY,
  ],
  [HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE]: [
    HELD_DECISION_MATCH_BASIS.COURT_DOCKET_OTHER_DATE,
  ],
} as const satisfies Record<
  HeldDecisionReview,
  readonly HeldDecisionMatchBasis[]
>;

const countRows = async (tx: Transaction, rows: Subquery): Promise<number> =>
  (await tx.select({ count: sql<number>`count(*)::int` }).from(rows)).at(0)
    ?.count ?? 0;

/** A finding's first rows; its exact size is counted apart. */
const sampleOf = async <TRow>(query: {
  limit: (limit: number) => PromiseLike<TRow[]>;
}): Promise<TRow[]> =>
  await readLeading(query, HELD_DECISION_ATTACHMENT_CENSUS_SAMPLE);

type Declared = readonly [string, HeldDecisionAttachment<string>];

const declaredAttachments = (): Declared[] =>
  Object.entries(HELD_DECISION_ATTACHMENTS).map(
    ([key, declaration]) => [key, declaration] as const,
  );

/** Whether a failure's record has no attachment row, matched or parked. */
const hasNoAttachment = (tx: Transaction) =>
  notExists(
    tx
      .select({ id: caseLawHeldDecisionAttachments.sourceDocumentId })
      .from(caseLawHeldDecisionAttachments)
      .where(
        and(
          eq(
            caseLawHeldDecisionAttachments.sourceId,
            caseLawIngestionFailureEvidence.sourceId,
          ),
          eq(
            caseLawHeldDecisionAttachments.sourceDocumentId,
            caseLawIngestionFailureEvidence.sourceDocumentId,
          ),
        ),
      ),
  );

/** Whether a failure's record has no decision row of its own. */
const hasNoOwnRow = (tx: Transaction) =>
  notExists(
    tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(
            caseLawDecisions.sourceId,
            caseLawIngestionFailureEvidence.sourceId,
          ),
          eq(
            caseLawDecisions.sourceDocumentId,
            caseLawIngestionFailureEvidence.sourceDocumentId,
          ),
        ),
      ),
  );

const unreadDetailCount = async (
  tx: Transaction,
  sourceIds: ReturnType<typeof sourcesForAdapter>,
): Promise<number> => {
  const evidence = caseLawIngestionFailureEvidence;
  const rows = tx
    .selectDistinct({
      sourceId: evidence.sourceId,
      sourceDocumentId: evidence.sourceDocumentId,
    })
    .from(evidence)
    .where(
      and(
        inArray(evidence.sourceId, sourceIds),
        isNotNull(evidence.sourceDocumentId),
        eq(evidence.errorType, INGESTION_PARK_KIND.UNREAD_DETAIL),
        sql`${evidence.payload}::text::jsonb -> 'record' ->> 'type' = 'decision'`,
        hasNoOwnRow(tx),
        hasNoAttachment(tx),
      ),
    );
  return await countRows(tx, rows.as("unread_detail"));
};

const COURT_UNRECOGNIZED =
  "court_unrecognized" satisfies DecisionCourtUnrecognizedError["_tag"];

const courtUnrecognizedCounts = async (
  tx: Transaction,
  sourceIds: ReturnType<typeof sourcesForAdapter>,
): Promise<HeldDecisionAttachmentCensus["courtUnrecognized"]> => {
  const evidence = caseLawIngestionFailureEvidence;
  const records = tx
    .selectDistinct({
      sourceId: evidence.sourceId,
      sourceDocumentId: evidence.sourceDocumentId,
      waiting: sql<boolean>`${hasNoOwnRow(tx)} and ${hasNoAttachment(tx)}`.as(
        "waiting",
      ),
    })
    .from(evidence)
    .where(
      and(
        inArray(evidence.sourceId, sourceIds),
        eq(evidence.errorType, COURT_UNRECOGNIZED),
      ),
    )
    .as("court_unrecognized");
  const [counts] = await tx
    .select({
      waiting: sql<number>`count(*) filter (where ${records.waiting})::int`,
      stored: sql<number>`count(*) filter (where not ${records.waiting})::int`,
    })
    .from(records);
  return counts ?? panic("Court count aggregate returned no row");
};

const unmatchedCount = async (
  tx: Transaction,
  sourceIds: ReturnType<typeof sourcesForAdapter>,
): Promise<number> => {
  const evidence = caseLawIngestionFailureEvidence;
  const rows = tx
    .selectDistinct({
      sourceId: evidence.sourceId,
      sourceDocumentId: evidence.sourceDocumentId,
    })
    .from(evidence)
    .where(
      and(
        inArray(evidence.sourceId, sourceIds),
        eq(evidence.errorType, INGESTION_PARK_KIND.HELD_UNMATCHED),
        // Evidence outlives the attachment a later run made.
        hasNoAttachment(tx),
      ),
    );
  return await countRows(tx, rows.as("unmatched"));
};

const sourcesForAdapter = (tx: Transaction, adapterKey: string) =>
  tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(eq(caseLawSources.adapterKey, adapterKey));

/** One declaring source's census. */
const censusOf = async (
  tx: Transaction,
  [adapterKey, declaration]: Declared,
): Promise<HeldDecisionAttachmentCensus> => {
  const sourceIds = sourcesForAdapter(tx, adapterKey);
  const hostSourceIds = tx
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(
      and(
        inArray(caseLawSources.adapterKey, [...declaration.hostAdapterKeys]),
        ne(caseLawSources.adapterKey, adapterKey),
      ),
    );

  const host = alias(caseLawDecisions, "census_attachment_host");
  const vanished = and(
    inArray(caseLawHeldDecisionAttachments.sourceId, sourceIds),
    isNotNull(caseLawHeldDecisionAttachments.hostDecisionId),
    isNull(caseLawHeldDecisionAttachments.hostWithdrawnAt),
    or(isNull(host.id), sql`${host.redactedAt} IS NOT NULL`),
  );
  const vanishedFrom = () =>
    tx
      .select({
        sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
        hostDecisionId: sql<string>`${caseLawHeldDecisionAttachments.hostDecisionId}::text`,
      })
      .from(caseLawHeldDecisionAttachments)
      .leftJoin(
        host,
        eq(
          host.id,
          canonicalDecisionIdSql(caseLawHeldDecisionAttachments.hostDecisionId),
        ),
      )
      .where(vanished);
  const vanishedCount = await countRows(tx, vanishedFrom().as("vanished"));
  const vanishedSample = await sampleOf(
    vanishedFrom().orderBy(caseLawHeldDecisionAttachments.sourceDocumentId),
  );

  const ownEcli = alias(caseLawDecisionIdentifiers, "census_own_ecli");
  const hostEcli = alias(caseLawDecisionIdentifiers, "census_host_ecli");
  const hostRow = alias(caseLawDecisions, "census_host_row");
  const duplicatesFrom = () =>
    tx
      .selectDistinct({
        decisionId: sql<string>`${caseLawDecisions.id}::text`,
        hostDecisionId: sql<string>`${hostRow.id}::text`,
      })
      .from(caseLawDecisions)
      .innerJoin(
        ownEcli,
        and(
          eq(ownEcli.decisionId, caseLawDecisions.id),
          eq(ownEcli.type, DECISION_IDENTIFIER_TYPES.ECLI),
        ),
      )
      .innerJoin(
        hostEcli,
        and(
          eq(hostEcli.type, DECISION_IDENTIFIER_TYPES.ECLI),
          ecliKeysMatchSql(hostEcli.normalizedValue, ownEcli.normalizedValue),
          ne(hostEcli.decisionId, caseLawDecisions.id),
        ),
      )
      .innerJoin(
        hostRow,
        and(
          eq(hostRow.id, hostEcli.decisionId),
          inArray(hostRow.sourceId, hostSourceIds),
        ),
      )
      .where(
        and(
          inArray(caseLawDecisions.sourceId, sourceIds),
          isNull(caseLawDecisions.redactedAt),
        ),
      );
  const duplicateCount = await countRows(tx, duplicatesFrom().as("duplicates"));
  const duplicateSample = await sampleOf(duplicatesFrom().orderBy(sql`1`));

  const reviewOf = async (
    review: HeldDecisionReview,
  ): Promise<HeldDecisionReviewFinding> => {
    const parked = and(
      inArray(caseLawHeldDecisionAttachments.sourceId, sourceIds),
      isNull(caseLawHeldDecisionAttachments.hostDecisionId),
      inArray(caseLawHeldDecisionAttachments.matchBasis, [
        ...REVIEW_BASES[review],
      ]),
    );
    const count = await tx.$count(caseLawHeldDecisionAttachments, parked);
    const parkedFrom = () =>
      tx
        .select({
          sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
          matchBasis: caseLawHeldDecisionAttachments.matchBasis,
          candidateDecisionIds: sql<
            string[]
          >`${caseLawHeldDecisionAttachments.candidateDecisionIds}::text[]`,
        })
        .from(caseLawHeldDecisionAttachments)
        .where(parked);
    const sample = await sampleOf(
      parkedFrom().orderBy(caseLawHeldDecisionAttachments.sourceDocumentId),
    );
    return { count, sample };
  };
  const review = {
    [HELD_DECISION_REVIEW.SOURCE_POLICY]: await reviewOf(
      HELD_DECISION_REVIEW.SOURCE_POLICY,
    ),
    [HELD_DECISION_REVIEW.SEVERAL_HELD]: await reviewOf(
      HELD_DECISION_REVIEW.SEVERAL_HELD,
    ),
    [HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE]: await reviewOf(
      HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE,
    ),
  };
  return {
    adapterKey,
    unreadDetail: { count: await unreadDetailCount(tx, sourceIds) },
    courtUnrecognized: await courtUnrecognizedCounts(tx, sourceIds),
    unmatched: { count: await unmatchedCount(tx, sourceIds) },
    hostVanished: { count: vanishedCount, sample: vanishedSample },
    ownRowsMatchingHost: {
      count: duplicateCount,
      sample: duplicateSample,
    },
    review,
  };
};

/**
 * The projection census of held-decision attachments, per declaring source:
 * what the attach step's invariants say must be empty, compared against the
 * decision rows themselves. Read-only; the runbook reads it with
 * `src/scripts/case-law-held-attachment-census.ts`.
 */
export const readHeldDecisionAttachmentCensus = async (
  tx: Transaction,
  declarations: readonly Declared[] = declaredAttachments(),
): Promise<HeldDecisionAttachmentCensus[]> =>
  // db-await-in-loop: one census per declaring source, a handful at most
  await Promise.all(
    declarations.map(async (declared) => await censusOf(tx, declared)),
  );
