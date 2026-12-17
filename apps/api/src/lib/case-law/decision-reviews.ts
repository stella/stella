import { panic } from "better-result";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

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
  publishedDecisionAmong,
  publishedDecisionAt,
} from "@/api/lib/case-law/decision-id-read";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution";
import { readsDecisionReviews } from "@/api/lib/case-law/review-coverage";
import { readCappedByGroup } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

const higher = alias(publishedCaseLawDecisions, "reviewing_decision");
const higherSource = alias(caseLawSources, "reviewing_source");
const lower = alias(publishedCaseLawDecisions, "reviewed_decision");
const lowerSource = alias(caseLawSources, "reviewed_source");

/** Conflicting proceedings do not establish a partial disposition of one appeal. */
export const decisionReviewStatus = (
  links: readonly DecisionReviewLink[],
): Exclude<DecisionReviews["status"], "not_read"> => {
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

type ReadDecisionReviewsWithinOptions = {
  /** The decisions the ids opened (`resolveDecisionIds`), never an absorbed row. */
  decisionIds: readonly ResolvedDecisionId[];
  tx: Pick<CaseLawPublicReadTransaction, "select">;
  countries?: readonly string[];
};

/** Two statements per page; each subject uses indexed, independently capped edges. */
export const readDecisionReviewsWithin = async ({
  decisionIds,
  tx,
  countries = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
}: ReadDecisionReviewsWithinOptions): Promise<
  Map<SafeId<"caseLawDecision">, DecisionReviews>
> => {
  if (decisionIds.length > LIMITS.caseLawSearchPageSizeMax) {
    return panic("Review hydration exceeds the decision page limit");
  }
  const result = new Map<SafeId<"caseLawDecision">, DecisionReviews>();
  if (decisionIds.length === 0) {
    return result;
  }
  const rowsFor = async (direction: "incoming" | "outgoing") => {
    // Cap the indexed edge scan before publication joins: hidden records must
    // not turn a bounded summary into a walk of the whole incoming graph.
    const edgeScan = tx
      .select({
        reviewingDecisionId: caseLawDecisionReviews.reviewingDecisionId,
        reviewedDecisionId: caseLawDecisionReviews.reviewedDecisionId,
        reviewedCaseNumber: caseLawDecisionReviews.reviewedCaseNumber,
        reviewedCourt: caseLawDecisionReviews.reviewedCourt,
        reviewedDecisionDate: caseLawDecisionReviews.reviewedDecisionDate,
        outcome: caseLawDecisionReviews.outcome,
        source: caseLawDecisionReviews.source,
        evidenceStatus: caseLawDecisionReviews.evidenceClassification,
      })
      .from(caseLawDecisionReviews)
      .where(
        eq(
          direction === "incoming"
            ? caseLawDecisionReviews.reviewedDecisionId
            : caseLawDecisionReviews.reviewingDecisionId,
          publishedCaseLawDecisions.id,
        ),
      )
      .orderBy(
        asc(caseLawDecisionReviews.reviewingDecisionId),
        asc(caseLawDecisionReviews.reviewedCourt),
        asc(caseLawDecisionReviews.reviewedCaseNumber),
        asc(caseLawDecisionReviews.reviewedDecisionDate),
      );
    return await readCappedByGroup(edgeScan, {
      cap: DECISION_REVIEW_LINK_LIMIT,
      readRows: async (limited) => {
        const edges = limited.as("review_edges");
        return await tx
          .select({
            subjectId: publishedCaseLawDecisions.id,
            country: publishedCaseLawDecisions.country,
            reviewer: {
              reviewingDecisionId: higher.id,
              reviewingCaseNumber: higher.caseNumber,
              reviewingCourt: higher.court,
            },
            visible: sql<boolean>`${higherSource.id} IS NOT NULL`,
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
              isNotNull(higher.id),
              publishedDecisionAt(edges.reviewingDecisionId, higher),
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
              publishedDecisionAt(edges.reviewedDecisionId, lower),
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
              publishedDecisionAmong(decisionIds),
              inArray(publishedCaseLawDecisions.country, [...countries]),
            ),
          )
          .limit(decisionIds.length * (DECISION_REVIEW_LINK_LIMIT + 1));
      },
      groupKeyOf: ({ subjectId }) => subjectId,
    });
  };
  const incoming = await rowsFor("incoming");
  const outgoing = await rowsFor("outgoing");
  const bySubject = new Map<
    SafeId<"caseLawDecision">,
    {
      /** Whether appeals are extracted for the decision's jurisdiction. */
      coverage: "not_extracted" | "extracted";
      reviewedBy: DecisionReviewLink[];
      reviews: DecisionReviewLink[];
    }
  >();
  for (const id of decisionIds) {
    bySubject.set(decisionIdOf(id), {
      coverage: "not_extracted",
      reviewedBy: [],
      reviews: [],
    });
  }
  for (const { subjectId, link, reviewer, visible, country } of incoming.rows) {
    const evidence =
      bySubject.get(subjectId) ?? panic("Unrequested review subject");
    if (readsDecisionReviews(country)) {
      evidence.coverage = "extracted";
    }
    if (visible && reviewer !== null && link !== null) {
      evidence.reviewedBy.push({ ...link, ...reviewer });
    }
  }
  for (const { subjectId, link, reviewer, visible } of outgoing.rows) {
    const evidence =
      bySubject.get(subjectId) ?? panic("Unrequested review subject");
    if (visible && reviewer !== null && link !== null) {
      evidence.reviews.push({ ...link, ...reviewer });
    }
  }
  for (const [id, evidence] of bySubject) {
    const reviewedByTruncated = incoming.overflowed.has(id);
    const status = reviewedByTruncated
      ? "unknown"
      : decisionReviewStatus(evidence.reviewedBy);
    const fields = {
      basis: "available_corpus",
      reviewedBy: evidence.reviewedBy,
      reviews: evidence.reviews,
      reviewedByTruncated,
      reviewsTruncated: outgoing.overflowed.has(id),
    } as const;
    if (status === "none_found" && evidence.coverage === "not_extracted") {
      result.set(id, {
        status: "not_read",
        reason: "reviews_not_extracted_check_court_register",
        ...fields,
      });
      continue;
    }
    result.set(
      id,
      status === "none_found"
        ? { status, reason: "no_link_in_corpus", ...fields }
        : { status, ...fields },
    );
  }
  return result;
};

type ReadDecisionReviewsOptions = Omit<
  ReadDecisionReviewsWithinOptions,
  "tx"
> & { caseLawDb: CaseLawPublicReadDb };
export const readDecisionReviews = async ({
  caseLawDb,
  ...options
}: ReadDecisionReviewsOptions) =>
  await caseLawDb(
    async (tx) => await readDecisionReviewsWithin({ ...options, tx }),
  );

type ReadDecisionReviewsByIdsOptions = {
  /** Ids as named, before `resolveDecisionIds`. */
  decisionIds: readonly SafeId<"caseLawDecision">[];
  caseLawDb: CaseLawPublicReadDb;
};

/**
 * The reviews of the decision each id opens, keyed by the id named. The ids
 * are resolved and the reviews read in one transaction: one primary-key
 * probe more than `readDecisionReviews`, for callers holding ids no gate has
 * resolved.
 */
export const readDecisionReviewsByIds = async ({
  decisionIds,
  caseLawDb,
}: ReadDecisionReviewsByIdsOptions): Promise<
  Map<SafeId<"caseLawDecision">, DecisionReviews>
> =>
  await caseLawDb(async (tx) => {
    const resolutions = await resolveDecisionIds(tx, decisionIds);
    const reviews = await readDecisionReviewsWithin({
      decisionIds: resolvedDecisionIdsOf(resolutions),
      tx,
    });
    return new Map(
      [...resolutions.values()].flatMap(({ requestedId, decisionId }) => {
        const found = reviews.get(decisionIdOf(decisionId));
        return found === undefined ? [] : [[requestedId, found] as const];
      }),
    );
  });

export const requireDecisionReviews = (
  reviews: ReadonlyMap<SafeId<"caseLawDecision">, DecisionReviews>,
  decisionId: SafeId<"caseLawDecision">,
): DecisionReviews =>
  reviews.get(decisionId) ??
  panic("Decision review hydration omitted a requested decision");
