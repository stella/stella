import { panic } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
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
import {
  appealReviewLinks,
  reviewKindOf,
} from "@/api/handlers/case-law/ingestion/review-kind";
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
import { logger } from "@/api/lib/observability/logger";

const variant = alias(publishedCaseLawDecisions, "review_variant");
const edgeReviewer = alias(publishedCaseLawDecisions, "edge_reviewer");
const representative = alias(publishedCaseLawDecisions, "work_representative");
const workVersion = alias(publishedCaseLawDecisions, "work_version");
const versionReview = alias(caseLawDecisionReviews, "version_review");
const higher = alias(publishedCaseLawDecisions, "reviewing_decision");
const higherSource = alias(caseLawSources, "reviewing_source");
const lower = alias(publishedCaseLawDecisions, "reviewed_decision");
const lowerSource = alias(caseLawSources, "reviewed_source");

/**
 * Conflicting proceedings do not establish a partial disposition of one
 * appeal. Only appeals and reviews set the status; a remedy against a final
 * ruling is listed and settles nothing.
 */
export const decisionReviewStatus = (
  incoming: readonly DecisionReviewLink[],
): Exclude<
  DecisionReviews["status"],
  "not_read" | "none_recorded" | "not_applicable"
> => {
  const links = appealReviewLinks(incoming);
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

type DecisionColumns<TName extends string> = Record<TName, PgColumn>;

/**
 * The work an EU language version belongs to: its CELEX, which every
 * translation carries even where one lacks the ECLI. Null outside the EU.
 */
const euWorkOf = (decision: DecisionColumns<"country" | "ecli" | "metadata">) =>
  sql<
    string | null
  >`CASE WHEN ${decision.country} = 'EU' THEN COALESCE(${decision.metadata}->>'celex', ${decision.ecli}) END`;
/** The work a decision stands for; outside the EU, the decision itself. */
const workOf = (
  decision: DecisionColumns<"country" | "ecli" | "id" | "metadata">,
) => sql<string>`COALESCE(${euWorkOf(decision)}, ${decision.id}::text)`;

/** Whether a stored {@link NoticeDate} is one of a notice that was read. */
// Fails closed: a missing or unfamiliar type is a notice that was not read.
const isReadDate = (date: SQL) =>
  sql`COALESCE(${date}->>'type' IN (${"dated" satisfies NoticeDate["type"]}, ${"undated" satisfies NoticeDate["type"]}), false)`;
const noticeDate = sql`(${workVersion.metadata}->${NOTICE_MODIFIED_AT_METADATA_KEY}::text)`;
const noticeRead = isReadDate(noticeDate);
/** The date of the notice the version's stored reviews were read from. */
// Only a notice that was not read keeps an earlier date beside it.
const sourceDate = sql`COALESCE(${noticeDate}->${"lastRead" satisfies keyof Extract<NoticeDate, { type: "unread" }>}::text, ${noticeDate})`;
const sourceDateKept = isReadDate(sourceDate);
const sourceInstant = sql`(CASE WHEN ${sourceDate}->>'type' = ${"dated" satisfies NoticeDate["type"]}
  THEN (${sourceDate}->>'at')::timestamptz END)`;

/**
 * Whether a version takes part in its proceeding's answer, by the notice its
 * reviews were read from:
 * - its notice was read: it does as the newest of those read, or where it
 *   states no date, since nothing places it in time;
 * - its last notice was not read: a newer notice of another version
 *   supersedes it, read or not. As the newest of all it takes part beside the
 *   newest one read, so a difference leaves the answer open until it is read;
 * - it never kept a date: it answers only where no version keeps one.
 *
 * A version without a review of the proceeding's target takes part too where
 * it keeps a date: that notice states that there is none.
 */
const isCurrentVersion = (ofProceeding: SQL) =>
  sql<boolean>`(CASE WHEN ${noticeRead}
  THEN ${sourceInstant} IS NULL OR ${sourceInstant} = max(${sourceInstant}) FILTER (WHERE ${noticeRead}) ${ofProceeding}
  WHEN ${sourceDateKept}
  THEN ${sourceInstant} IS NULL OR ${sourceInstant} = max(${sourceInstant}) ${ofProceeding}
  ELSE ${versionReview.reviewingDecisionId} IS NOT NULL AND NOT bool_or(${sourceDateKept}) ${ofProceeding} END)`;

/** A version not yet replayed may hold the newest notice of its work. */
const isAwaitingReplay = sql<boolean>`(${workVersion.country} = 'EU' AND ${workVersion.metadata}->${NOTICE_MODIFIED_AT_METADATA_KEY}::text IS NULL)`;

/**
 * The ids of a decision and, in the EU, of its published language versions:
 * those of its CELEX, or of its ECLI where a version lacks one. The CELEX has
 * no index of its own, so it is reached through the case number, and through
 * the docket family for a version whose case number is spelled otherwise. A
 * docket alone is no work identity; it also holds opinions and orders.
 */
const versionIdsOf = (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  decision: DecisionColumns<
    | "caseNumber"
    | "country"
    | "docketFamilyKey"
    | "ecli"
    | "id"
    | "languageGroupKey"
    | "metadata"
    | "sourceId"
  >,
) => {
  const sameCelex = sql`${variant.metadata}->>'celex' = ${decision.metadata}->>'celex'`;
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
        ),
      );
  const byCaseNumber = where(
    and(eq(variant.caseNumber, decision.caseNumber), sameCelex),
  );
  const byDocketFamily = where(
    and(
      eq(variant.docketFamilyKey, decision.docketFamilyKey),
      // The others are found above; reading their metadata again is the cost.
      ne(variant.caseNumber, decision.caseNumber),
      sameCelex,
    ),
  );
  const byEcli = where(
    and(
      eq(variant.languageGroupKey, decision.languageGroupKey),
      eq(variant.ecli, decision.ecli),
    ),
  );
  return sql`array_prepend(${decision.id}, ARRAY${byCaseNumber} || ARRAY${byDocketFamily} || ARRAY${byEcli})`;
};

type ReadDecisionReviewsWithinOptions = {
  decisionIds: readonly SafeId<"caseLawDecision">[];
  tx: Pick<CaseLawPublicReadTransaction, "select">;
  countries?: readonly string[];
};

type ReviewDirection = "incoming" | "outgoing";

/**
 * Every published version of each work that reviews the outer query's subject
 * (or that the subject's own work reviews), with its review of the target or
 * without one: an edge alone cannot say that a newer notice of the work has
 * dropped the relation.
 */
const reviewVersionsOf = (
  {
    tx,
    countries,
  }: Required<Pick<ReadDecisionReviewsWithinOptions, "countries" | "tx">>,
  direction: ReviewDirection,
) => {
  const endpoint =
    direction === "incoming"
      ? caseLawDecisionReviews.reviewedDecisionId
      : caseLawDecisionReviews.reviewingDecisionId;
  const work = workOf(edgeReviewer);
  // A proceeding is the reviewing work and its target. Translations collapse
  // to it before the cap, so the cap counts proceedings, never language
  // versions. Each subject's edges come from indexed endpoint lookups of its
  // own language versions, which in the EU share their links.
  const proceedings = tx
    .select({
      representativeId: sql<
        SafeId<"caseLawDecision">
      >`min(${edgeReviewer.id}::text)::uuid`.as("representative_id"),
      work: sql<string>`${work}`.as("proceeding_work"),
      reviewedCourt: caseLawDecisionReviews.reviewedCourt,
      reviewedCaseNumber: caseLawDecisionReviews.reviewedCaseNumber,
      reviewedDecisionDate: caseLawDecisionReviews.reviewedDecisionDate,
      targetIds:
        sql`array_agg(${caseLawDecisionReviews.reviewedDecisionId})`.as(
          "target_ids",
        ),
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
      sql`${endpoint} = ANY(${versionIdsOf(tx, publishedCaseLawDecisions)})`,
    )
    .groupBy(
      work,
      caseLawDecisionReviews.reviewedCourt,
      caseLawDecisionReviews.reviewedCaseNumber,
      caseLawDecisionReviews.reviewedDecisionDate,
    )
    .as("review_proceedings");
  const proceeding = [
    proceedings.work,
    proceedings.reviewedCourt,
    proceedings.reviewedCaseNumber,
    proceedings.reviewedDecisionDate,
  ] as const;
  return tx
    .select({
      representativeId: proceedings.representativeId,
      proceedingWork: sql<string>`${proceedings.work}`.as("version_work"),
      reviewedCourt: proceedings.reviewedCourt,
      reviewedCaseNumber: proceedings.reviewedCaseNumber,
      reviewedDecisionDate: proceedings.reviewedDecisionDate,
      reviewerWork: sql<string | null>`${euWorkOf(workVersion)}`.as(
        "version_reviewer_work",
      ),
      reviewedDecisionId: versionReview.reviewedDecisionId,
      reviewedCitationKey: versionReview.reviewedCitationKey,
      // A docket may hold several acts. The subject is reviewed only by a
      // version whose review names the subject's own act.
      concernsSubject: (direction === "incoming"
        ? sql<boolean>`COALESCE(${versionReview.reviewedDecisionId} = ANY(${proceedings.targetIds}), false)`
        : sql<boolean>`${versionReview.reviewingDecisionId} IS NOT NULL`
      ).as("concerns_subject"),
      outcome: versionReview.outcome,
      source: versionReview.source,
      evidence: versionReview.evidenceClassification,
      current:
        sql<boolean>`${isCurrentVersion(sql`OVER (PARTITION BY ${sql.join([...proceeding], sql`, `)})`)}`.as(
          "is_current",
        ),
      awaitingReplay: sql<boolean>`${isAwaitingReplay}`.as("awaiting_replay"),
    })
    .from(proceedings)
    .innerJoin(
      representative,
      eq(representative.id, proceedings.representativeId),
    )
    .innerJoin(
      workVersion,
      and(
        sql`${workVersion.id} = ANY(${versionIdsOf(tx, representative)})`,
        sql`${workOf(workVersion)} = ${proceedings.work}`,
      ),
    )
    .leftJoin(
      versionReview,
      and(
        eq(versionReview.reviewingDecisionId, workVersion.id),
        eq(versionReview.reviewedCourt, proceedings.reviewedCourt),
        eq(versionReview.reviewedCaseNumber, proceedings.reviewedCaseNumber),
        sql`${versionReview.reviewedDecisionDate} IS NOT DISTINCT FROM ${proceedings.reviewedDecisionDate}`,
      ),
    )
    .as("review_versions");
};

const readReviewRows = async (
  {
    decisionIds,
    tx,
    countries = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
  }: ReadDecisionReviewsWithinOptions,
  direction: ReviewDirection,
) => {
  const versions = reviewVersionsOf({ tx, countries }, direction);
  const isCurrent = sql`FILTER (WHERE ${versions.current})`;
  const concernsSubject = sql`FILTER (WHERE ${versions.current} AND ${versions.concernsSubject})`;
  const withReview = sql`FILTER (WHERE ${versions.current} AND ${versions.outcome} IS NOT NULL)`;
  const pendingReplay = sql<boolean>`bool_or(${versions.awaitingReplay})`;
  /**
   * The deciding reviews name different acts on the docket: their keys
   * differ, and so do the rulings they are linked to. One key is one act,
   * and two keys of one act are linked to one ruling.
   */
  const namesSeveralActs = sql`(min(${versions.reviewedCitationKey}) ${withReview} <> max(${versions.reviewedCitationKey}) ${withReview}
    AND (min(${versions.reviewedDecisionId}::text) ${withReview} <> max(${versions.reviewedDecisionId}::text) ${withReview}
      OR bool_or(${versions.reviewedDecisionId} IS NULL) ${withReview}))`;
  /**
   * Every language version of an EU work stores the answer its one notice
   * gives, so versions that disagree were read at different times. The newest
   * notice answers; versions that still disagree on it, on the act it names,
   * or on whether it states the relation at all, are unknown.
   */
  const conflicting = sql`(bool_or(${versions.evidence} = 'conflict') ${isCurrent}
    OR min(${versions.outcome}) ${isCurrent} <> max(${versions.outcome}) ${isCurrent}
    OR bool_or(${versions.outcome} IS NULL) ${isCurrent}
    OR ${namesSeveralActs})`;
  const versionProceeding = [
    versions.proceedingWork,
    versions.reviewedCourt,
    versions.reviewedCaseNumber,
    versions.reviewedDecisionDate,
  ] as const;
  // A capped page always keeps an overturning or pending review.
  const pageOrder = sql.join(
    [
      sql`min(CASE ${versions.outcome} WHEN 'overturned' THEN 0 WHEN 'set_aside_in_whole_or_part' THEN 0 WHEN 'pending' THEN 1 WHEN 'partly' THEN 2 ELSE 3 END) ${isCurrent}`,
      ...versionProceeding.map((key) => asc(key)),
    ],
    sql`, `,
  );
  const reviewedDecisionId = sql`min(${versions.reviewedDecisionId}::text) ${concernsSubject}`;
  const edgeScan = tx
    .select({
      reviewingDecisionId: versions.representativeId,
      // What a ruling reviews is no one act where its versions name several.
      reviewedDecisionId: sql<SafeId<"caseLawDecision"> | null>`(${
        direction === "incoming"
          ? reviewedDecisionId
          : sql`CASE WHEN ${namesSeveralActs} THEN NULL ELSE ${reviewedDecisionId} END`
      })::uuid`.as("reviewed_decision_id"),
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
      pendingReplay: sql<boolean>`${pendingReplay}`.as("pending_replay"),
      position: sql<number>`row_number() OVER (ORDER BY ${pageOrder})`.as(
        "page_position",
      ),
    })
    .from(versions)
    .groupBy(...versionProceeding, versions.representativeId)
    // A relation the deciding notices no longer state, or state of another
    // act, is no review. While a version waits for its replay that is open,
    // and the hold must be seen.
    .having(
      sql`${pendingReplay} OR bool_or(${versions.concernsSubject}) ${isCurrent}`,
    )
    .orderBy(pageOrder);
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
          reviewerCountry: higher.country,
          // The reviewing act's own record, read once with its row: the kind
          // owner derives the link's kind from it.
          reviewerFacts: sql<unknown>`CASE WHEN ${higher.country} = 'EU' THEN jsonb_strip_nulls(jsonb_build_object(
            'celex', ${higher.metadata}->'celex',
            'procedureType', ${higher.metadata}->'procedureType',
            'noticeTitle', ${higher.metadata}->'noticeTitle',
            'caseIdentifier', ${higher.metadata}->'caseIdentifier')) END`,
          visible: sql<boolean>`${higherSource.id} IS NOT NULL`,
          pendingReplay: edges.pendingReplay,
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
        // The cap keeps each subject's first rows as they are read here; the
        // joins above promise no order of their own.
        .orderBy(asc(publishedCaseLawDecisions.id), asc(edges.position))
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
  let unclassified = 0;
  for (const [direction, rows] of [
    ["reviewedBy", incoming.rows],
    ["reviews", outgoing.rows],
  ] as const) {
    for (const {
      subjectId,
      link,
      reviewer,
      reviewerCountry,
      reviewerFacts,
      reviewerWork,
      visible,
      pendingReplay,
      country,
      court,
    } of rows) {
      const evidence =
        bySubject.get(subjectId) ?? panic("Unrequested review subject");
      evidence.empty ??= emptyReviewAnswerOf({ country, court });
      if (
        !visible ||
        reviewer === null ||
        reviewerCountry === null ||
        link === null
      ) {
        continue;
      }
      if (pendingReplay) {
        evidence.pendingReplay ||= direction === "reviewedBy";
        continue;
      }
      const edge = {
        ...link,
        ...reviewer,
        kind: reviewKindOf({
          country: reviewerCountry,
          reviewerMetadata: reviewerFacts,
          reviewedCourt: link.reviewedCourt,
        }),
      };
      if (edge.kind === "unclassified") {
        unclassified += 1;
      }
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
  if (unclassified > 0) {
    // A remedy whose kind the Court's codes do not name; the planner logged
    // its codes when it stored the link.
    logger.warn("case_law.decision_reviews.unclassified_links", {
      count: unclassified,
    });
  }
  for (const [id, evidence] of bySubject) {
    const reviewedByTruncated = incoming.overflowed.has(id);
    const fields = {
      basis: "available_corpus",
      reviewedBy: evidence.reviewedBy,
      reviews: evidence.reviews,
      reviewedByTruncated,
      reviewsTruncated: outgoing.overflowed.has(id),
    } as const;
    // No appeal lies against a final ruling, so it has no appeal status to
    // be unknown: an incomplete reading says only that remedies may be missing.
    if (evidence.empty === "not_applicable") {
      result.set(id, {
        status: "not_applicable",
        reason:
          reviewedByTruncated || evidence.pendingReplay
            ? "last_instance_court_remedies_partial"
            : "last_instance_court",
        ...fields,
      });
      continue;
    }
    // The reviews shown do not settle the ruling while another is held back.
    const isPartial =
      reviewedByTruncated ||
      (evidence.pendingReplay && evidence.reviewedBy.length > 0);
    const status = isPartial
      ? "unknown"
      : decisionReviewStatus(evidence.reviewedBy);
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
