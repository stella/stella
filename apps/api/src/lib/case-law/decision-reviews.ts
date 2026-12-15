import { panic } from "better-result";
import { and, asc, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";

import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import {
  DECISION_REVIEW_LINK_LIMIT,
  type DecisionReviewLink,
  type DecisionReviews,
} from "@stll/api-contract/case-law-reviews";

import {
  caseLawDecisionReviews,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  NOTICE_MODIFIED_AT_METADATA_KEY,
  type NoticeDate,
} from "@/api/lib/case-law/notice-modified-at";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution";
import { emptyReviewAnswerOf } from "@/api/lib/case-law/review-coverage";
import { readCappedByGroup } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

const variant = alias(publishedCaseLawDecisions, "review_variant");
const edgeReviewer = alias(publishedCaseLawDecisions, "edge_reviewer");
const higher = alias(publishedCaseLawDecisions, "reviewing_decision");
const higherSource = alias(caseLawSources, "reviewing_source");
const lower = alias(publishedCaseLawDecisions, "reviewed_decision");
const lowerSource = alias(caseLawSources, "reviewed_source");

/** Conflicting proceedings do not establish a partial disposition of one appeal. */
export const decisionReviewStatus = (
  links: readonly DecisionReviewLink[],
): Exclude<
  DecisionReviews["status"],
  "not_read" | "none_recorded" | "not_applicable"
> => {
  if (links.some(({ evidenceStatus }) => evidenceStatus === "conflict")) {
    return "unknown";
  }
  const outcomes = new Set(links.map(({ outcome }) => outcome));
  if (outcomes.size === 0) {
    return "none_found";
  }
  if (outcomes.size !== 1) {
    return "unknown";
  }
  const outcome =
    links.at(0)?.outcome ?? panic("Nonempty review outcomes have no link");
  return outcome === "pending" ? "under_review" : outcome;
};

/**
 * The work an EU language version belongs to: its CELEX, which every
 * translation carries even where one lacks the ECLI. Null outside the EU.
 */
const edgeReviewerWork = sql<
  string | null
>`CASE WHEN ${edgeReviewer.country} = 'EU' THEN COALESCE(${edgeReviewer.metadata}->>'celex', ${edgeReviewer.ecli}) END`;
/** One appeal or review proceeding: the reviewing work and its target. */
const proceeding = [
  sql`COALESCE(${edgeReviewerWork}, ${edgeReviewer.id}::text)`,
  caseLawDecisionReviews.reviewedCourt,
  caseLawDecisionReviews.reviewedCaseNumber,
  caseLawDecisionReviews.reviewedDecisionDate,
] as const;

/** A version's stored {@link NoticeDate}: its type, and its instant. */
const noticeDateType = sql`(${edgeReviewer.metadata}->${NOTICE_MODIFIED_AT_METADATA_KEY}::text->>'type')`;
const noticeInstant = sql`(CASE WHEN ${noticeDateType} = ${"dated" satisfies NoticeDate["type"]}
  THEN (${edgeReviewer.metadata}->${NOTICE_MODIFIED_AT_METADATA_KEY}::text->>'at')::timestamptz END)`;
// Fails closed: a missing or unfamiliar type is a notice that was not read.
const noticeRead = sql`COALESCE(${noticeDateType} IN (${"dated" satisfies NoticeDate["type"]}, ${"undated" satisfies NoticeDate["type"]}), false)`;
const ofProceeding = sql`OVER (PARTITION BY ${sql.join([...proceeding], sql`, `)})`;

/**
 * Whether a version takes part in its proceeding's answer. The newest notice
 * does, and so does one that states no date, which nothing places in time.
 * A version whose last notice was not read holds reviews of an unknown age:
 * it answers only where no version's notice was read. A work with a version
 * not yet replayed shows no review at all, so its order never decides here.
 */
const isCurrentVersion = sql<boolean>`(CASE WHEN ${noticeRead}
  THEN ${noticeInstant} IS NULL OR ${noticeInstant} = max(${noticeInstant}) ${ofProceeding}
  ELSE NOT bool_or(${noticeRead}) ${ofProceeding} END)`;

/**
 * Indexed lookups of an EU decision's published language versions: same
 * source and CELEX (reached through the case number index), or the same
 * ECLI. A docket alone is no work identity; it also holds opinions and orders.
 */
const languageVersionsOf = (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  decision: Record<
    | "caseNumber"
    | "country"
    | "ecli"
    | "languageGroupKey"
    | "metadata"
    | "sourceId",
    PgColumn
  >,
  only?: SQL,
) => {
  const where = (sameWork: SQL | undefined) =>
    tx
      .select({ id: variant.id })
      .from(variant)
      .where(
        and(
          eq(decision.country, "EU"),
          eq(variant.country, "EU"),
          eq(variant.sourceId, decision.sourceId),
          sameWork,
          only,
        ),
      );
  return {
    sameCelex: where(
      and(
        eq(variant.caseNumber, decision.caseNumber),
        sql`${variant.metadata}->>'celex' = ${decision.metadata}->>'celex'`,
      ),
    ),
    sameEcli: where(
      and(
        eq(variant.languageGroupKey, decision.languageGroupKey),
        eq(variant.ecli, decision.ecli),
      ),
    ),
  };
};

type ReadDecisionReviewsWithinOptions = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  tx: Pick<CaseLawPublicReadTransaction, "select">;
  countries?: readonly string[];
};

const readReviewRows = async (
  {
    decisionIds,
    tx,
    countries = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
  }: ReadDecisionReviewsWithinOptions,
  direction: "incoming" | "outgoing",
) => {
  const endpoint =
    direction === "incoming"
      ? caseLawDecisionReviews.reviewedDecisionId
      : caseLawDecisionReviews.reviewingDecisionId;
  // EU language versions of one work share their links.
  const { sameCelex, sameEcli } = languageVersionsOf(
    tx,
    publishedCaseLawDecisions,
  );
  // One version not yet replayed may have the newest notice of its work, and
  // it holds no edge that would say so. Looked up once per proceeding.
  const unreplayed = languageVersionsOf(
    tx,
    higher,
    sql`${variant.metadata}->${NOTICE_MODIFIED_AT_METADATA_KEY}::text IS NULL`,
  );
  // Translations of one proceeding collapse to a single row before the cap,
  // so the cap counts proceedings, never language versions. Each subject's
  // edges come from indexed endpoint lookups of its own language versions.
  // A capped page always keeps an overturning or pending review.
  const versions = tx
    .select({
      reviewingDecisionId: sql<
        SafeId<"caseLawDecision">
      >`${edgeReviewer.id}`.as("version_reviewing_decision_id"),
      reviewedDecisionId: caseLawDecisionReviews.reviewedDecisionId,
      reviewedCaseNumber: caseLawDecisionReviews.reviewedCaseNumber,
      reviewedCourt: caseLawDecisionReviews.reviewedCourt,
      reviewedDecisionDate: caseLawDecisionReviews.reviewedDecisionDate,
      reviewerWork: sql<string | null>`${edgeReviewerWork}`.as(
        "version_reviewer_work",
      ),
      proceedingWork: sql<string>`${proceeding[0]}`.as("proceeding_work"),
      outcome: caseLawDecisionReviews.outcome,
      source: caseLawDecisionReviews.source,
      evidence: caseLawDecisionReviews.evidenceClassification,
      current: sql<boolean>`${isCurrentVersion}`.as("is_current"),
    })
    .from(caseLawDecisionReviews)
    .innerJoin(
      edgeReviewer,
      and(
        eq(edgeReviewer.id, caseLawDecisionReviews.reviewingDecisionId),
        inArray(edgeReviewer.country, [...countries]),
      ),
    )
    .where(
      sql`${endpoint} = ANY(array_prepend(${publishedCaseLawDecisions.id}, ARRAY${sameCelex} || ARRAY${sameEcli}))`,
    )
    .as("review_versions");
  const isCurrent = sql`FILTER (WHERE ${versions.current})`;
  /**
   * Every language version of an EU work stores the answer its one notice
   * gives, so versions that disagree were read at different times. The newest
   * notice answers; versions that still disagree on it are unknown.
   */
  const conflicting = sql`(bool_or(${versions.evidence} = 'conflict') ${isCurrent} OR count(DISTINCT ${versions.outcome}) ${isCurrent} > 1)`;
  const versionProceeding = [
    versions.proceedingWork,
    versions.reviewedCourt,
    versions.reviewedCaseNumber,
    versions.reviewedDecisionDate,
  ] as const;
  const edgeScan = tx
    .select({
      reviewingDecisionId: sql<
        SafeId<"caseLawDecision">
      >`min(${versions.reviewingDecisionId}::text)::uuid`.as(
        "reviewing_decision_id",
      ),
      reviewedDecisionId:
        sql<SafeId<"caseLawDecision"> | null>`min(${versions.reviewedDecisionId}::text)::uuid`.as(
          "reviewed_decision_id",
        ),
      reviewedCaseNumber: versions.reviewedCaseNumber,
      reviewedCourt: versions.reviewedCourt,
      reviewedDecisionDate: versions.reviewedDecisionDate,
      reviewerWork: sql<string | null>`min(${versions.reviewerWork})`.as(
        "reviewer_work",
      ),
      outcome: sql<DecisionReviewLink["outcome"]>`CASE
        WHEN ${conflicting} THEN 'unknown'
        ELSE min(${versions.outcome}) ${isCurrent} END`.as("outcome"),
      source: sql<DecisionReviewLink["source"]>`min(${versions.source})`.as(
        "source",
      ),
      evidenceStatus: sql<DecisionReviewLink["evidenceStatus"]>`CASE
        WHEN ${conflicting} THEN 'conflict'
        ELSE min(${versions.evidence}) ${isCurrent} END`.as("evidence_status"),
    })
    .from(versions)
    .groupBy(...versionProceeding)
    .orderBy(
      sql`min(CASE ${versions.outcome} WHEN 'overturned' THEN 0 WHEN 'set_aside_in_whole_or_part' THEN 0 WHEN 'pending' THEN 1 WHEN 'partly' THEN 2 ELSE 3 END) ${isCurrent}`,
      ...versionProceeding.map((key) => asc(key)),
    );
  return await readCappedByGroup(edgeScan, {
    cap: DECISION_REVIEW_LINK_LIMIT,
    readRows: async (limited) => {
      const edges = limited.as("review_edges");
      return await tx
        .select({
          subjectId: publishedCaseLawDecisions.id,
          country: publishedCaseLawDecisions.country,
          court: publishedCaseLawDecisions.court,
          reviewerWork: edges.reviewerWork,
          reviewer: {
            reviewingDecisionId: higher.id,
            reviewingCaseNumber: higher.caseNumber,
            reviewingCourt: higher.court,
          },
          visible: sql<boolean>`${higherSource.id} IS NOT NULL`,
          // Arrays, not EXISTS: that one may be answered by first collecting
          // every version not yet replayed, which is the corpus at the start.
          pendingReplay: sql<boolean>`cardinality(ARRAY${unreplayed.sameCelex} || ARRAY${unreplayed.sameEcli}) > 0`,
          link: {
            // A public header can name an unavailable target; its private id cannot escape.
            reviewedDecisionId: sql<SafeId<"caseLawDecision"> | null>`CASE WHEN ${lowerSource.id} IS NOT NULL THEN ${lower.id} ELSE NULL END`,
            reviewedCaseNumber: edges.reviewedCaseNumber,
            reviewedCourt: edges.reviewedCourt,
            reviewedDecisionDate: edges.reviewedDecisionDate,
            outcome: edges.outcome,
            source: edges.source,
            evidenceStatus: edges.evidenceStatus,
          },
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          and(
            eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
            redistributableCaseLawSourceFor(caseLawSources.descriptor),
          ),
        )
        .leftJoinLateral(edges, isNotNull(edges.reviewedCaseNumber))
        .leftJoin(
          higher,
          and(
            eq(higher.id, edges.reviewingDecisionId),
            inArray(higher.country, [...countries]),
          ),
        )
        .leftJoin(
          higherSource,
          and(
            eq(higherSource.id, higher.sourceId),
            redistributableCaseLawSourceFor(higherSource.descriptor),
          ),
        )
        .leftJoin(
          lower,
          and(
            eq(lower.id, edges.reviewedDecisionId),
            inArray(lower.country, [...countries]),
          ),
        )
        .leftJoin(
          lowerSource,
          and(
            eq(lowerSource.id, lower.sourceId),
            redistributableCaseLawSourceFor(lowerSource.descriptor),
          ),
        )
        .where(
          and(
            inArray(publishedCaseLawDecisions.id, [...decisionIds]),
            inArray(publishedCaseLawDecisions.country, [...countries]),
          ),
        )
        .limit(decisionIds.length * (DECISION_REVIEW_LINK_LIMIT + 1));
    },
    groupKeyOf: ({ subjectId }) => subjectId,
  });
};

/** Two statements per page; each subject uses indexed, independently capped edges. */
export const readDecisionReviewsWithin = async (
  options: ReadDecisionReviewsWithinOptions,
): Promise<Map<SafeId<"caseLawDecision">, DecisionReviews>> => {
  const { decisionIds } = options;
  if (decisionIds.length > LIMITS.caseLawSearchPageSizeMax) {
    return panic("Review hydration exceeds the decision page limit");
  }
  const result = new Map<SafeId<"caseLawDecision">, DecisionReviews>();
  if (decisionIds.length === 0) {
    return result;
  }
  const incoming = await readReviewRows(options, "incoming");
  const outgoing = await readReviewRows(options, "outgoing");
  const bySubject = new Map<
    SafeId<"caseLawDecision">,
    {
      /** The negative answer the jurisdiction permits, or null for none. */
      empty: ReturnType<typeof emptyReviewAnswerOf>;
      /** A review is held back until every version of its work is replayed. */
      pendingReplay: boolean;
      reviewedBy: DecisionReviewLink[];
      reviews: DecisionReviewLink[];
    }
  >();
  for (const id of decisionIds) {
    bySubject.set(id, {
      empty: null,
      pendingReplay: false,
      reviewedBy: [],
      reviews: [],
    });
  }
  for (const [direction, rows] of [
    ["reviewedBy", incoming.rows],
    ["reviews", outgoing.rows],
  ] as const) {
    for (const {
      subjectId,
      link,
      reviewer,
      reviewerWork,
      visible,
      pendingReplay,
      country,
      court,
    } of rows) {
      const evidence =
        bySubject.get(subjectId) ?? panic("Unrequested review subject");
      evidence.empty ??= emptyReviewAnswerOf({ country, court });
      if (!visible || reviewer === null || link === null) {
        continue;
      }
      if (pendingReplay) {
        evidence.pendingReplay ||= direction === "reviewedBy";
        continue;
      }
      const edge = { ...link, ...reviewer };
      // The query merged the proceeding's translations; the subject stands
      // for its own work in the language it was read in.
      if (reviewerWork !== null) {
        if (direction === "reviews") {
          edge.reviewingDecisionId = subjectId;
        } else if (edge.reviewedDecisionId !== null) {
          edge.reviewedDecisionId = subjectId;
        }
      }
      evidence[direction].push(edge);
    }
  }
  for (const [id, evidence] of bySubject) {
    const reviewedByTruncated = incoming.overflowed.has(id);
    // The reviews shown do not settle the ruling while another is held back.
    const isPartial =
      reviewedByTruncated ||
      (evidence.pendingReplay && evidence.reviewedBy.length > 0);
    const status = isPartial
      ? "unknown"
      : decisionReviewStatus(evidence.reviewedBy);
    const fields = {
      basis: "available_corpus",
      reviewedBy: evidence.reviewedBy,
      reviews: evidence.reviews,
      reviewedByTruncated,
      reviewsTruncated: outgoing.overflowed.has(id),
    } as const;
    if (status !== "none_found") {
      result.set(id, { status, ...fields });
      continue;
    }
    // A review held back is no negative answer: the ruling is not read yet.
    const empty = evidence.pendingReplay ? null : evidence.empty;
    switch (empty) {
      case null:
        result.set(id, {
          status: "not_read",
          reason: "reviews_not_extracted_check_court_register",
          ...fields,
        });
        break;
      case "none_found":
        result.set(id, {
          status: "none_found",
          reason: "no_link_in_corpus",
          ...fields,
        });
        break;
      case "none_recorded":
        result.set(id, {
          status: "none_recorded",
          reason: "none_in_court_data_held",
          ...fields,
        });
        break;
      case "not_applicable":
        result.set(id, {
          status: "not_applicable",
          reason: "last_instance_court",
          ...fields,
        });
        break;
      default:
        empty satisfies never;
        return panic("Unhandled empty review answer");
    }
  }
  return result;
};

type ReadDecisionReviewsOptions = Omit<
  ReadDecisionReviewsWithinOptions,
  "tx"
> & {
  caseLawDb: CaseLawPublicReadDb;
};
export const readDecisionReviews = async ({
  caseLawDb,
  ...options
}: ReadDecisionReviewsOptions) =>
  await caseLawDb(
    async (tx) => await readDecisionReviewsWithin({ ...options, tx }),
  );

export const requireDecisionReviews = (
  reviews: ReadonlyMap<SafeId<"caseLawDecision">, DecisionReviews>,
  decisionId: SafeId<"caseLawDecision">,
): DecisionReviews =>
  reviews.get(decisionId) ??
  panic("Decision review hydration omitted a requested decision");
