import * as v from "valibot";

import { keyedVariant } from "./keyed-variant";

/**
 * Review edges are procedural history, independent of precedential citations.
 * `set_aside_in_whole_or_part` is what the Court of Justice's structured data
 * can say of a General Court ruling it declared void: set aside, without
 * telling whether entirely.
 */
export const DECISION_REVIEW_OUTCOMES = [
  "upheld",
  "overturned",
  "partly",
  "set_aside_in_whole_or_part",
  "unknown",
  "pending",
] as const;

export const DECISION_REVIEW_LINK_LIMIT = 32;
export const DECISION_REVIEW_SOURCES = [
  "metadata",
  "opening",
  "history",
] as const;
export const DECISION_REVIEW_EVIDENCE_STATUSES = [
  "consistent",
  "metadata_only",
  "opening_only",
  "conflict",
] as const;

/**
 * Why a remedy against a Court of Justice ruling is linked to no ruling. The
 * Court's data names only the docket, and the docket:
 * - `deciding_ruling_absent`: holds no ruling that decided the case.
 * - `deciding_ruling_withheld`: holds it, and it is not published.
 * - `deciding_ruling_unidentified`: holds an act that may be it, and whose
 *   record does not say so.
 * - `several_deciding_rulings`: holds more than one.
 */
export const REMEDY_UNLINKED_REASONS = [
  "deciding_ruling_absent",
  "deciding_ruling_withheld",
  "deciding_ruling_unidentified",
  "several_deciding_rulings",
] as const;
export type RemedyUnlinkedReason = (typeof REMEDY_UNLINKED_REASONS)[number];

/**
 * What a review link is, derived when it is read from the reviewing act's
 * own record, never stored:
 * - `appeal`: an appeal, and every link outside the EU.
 * - `review`: a Court of Justice review (`RX`) of a General Court ruling.
 * - `revision`, `rectification`: a remedy against a Court of Justice ruling.
 *   Neither sets the ruling's appeal status.
 * - `unclassified`: a remedy whose kind the Court's codes do not name. It is
 *   shown without appeal wording.
 */
export const DECISION_REVIEW_KINDS = [
  "appeal",
  "review",
  "revision",
  "rectification",
  "unclassified",
] as const;

const boundedText = (max: number) => v.pipe(v.string(), v.maxLength(max));

export const decisionReviewLinkSchema = v.strictObject({
  kind: v.picklist(DECISION_REVIEW_KINDS),
  reviewingDecisionId: boundedText(36),
  reviewingCaseNumber: boundedText(1024),
  reviewingCourt: boundedText(2048),
  reviewedDecisionId: v.nullable(boundedText(36)),
  reviewedCaseNumber: boundedText(1024),
  reviewedCourt: boundedText(2048),
  reviewedDecisionDate: v.nullable(boundedText(32)),
  outcome: v.picklist(DECISION_REVIEW_OUTCOMES),
  source: v.picklist(DECISION_REVIEW_SOURCES),
  evidenceStatus: v.picklist(DECISION_REVIEW_EVIDENCE_STATUSES),
});

const reviewEvidence = {
  basis: v.literal("available_corpus"),
  reviewedBy: v.pipe(
    v.array(decisionReviewLinkSchema),
    v.maxLength(DECISION_REVIEW_LINK_LIMIT),
  ),
  reviews: v.pipe(
    v.array(decisionReviewLinkSchema),
    v.maxLength(DECISION_REVIEW_LINK_LIMIT),
  ),
  reviewedByTruncated: v.boolean(),
  reviewsTruncated: v.boolean(),
};

const reviewedStatus = v.strictObject({
  status: v.picklist([
    "upheld",
    "overturned",
    "partly",
    "set_aside_in_whole_or_part",
    "under_review",
    "unknown",
  ]),
  ...reviewEvidence,
});

/**
 * Every branch of {@link decisionReviewsSchema} under each status it accepts.
 * A schema derived from it keys its own branches by these statuses.
 */
export const DECISION_REVIEW_BRANCHES = {
  none_found: v.strictObject({
    status: v.literal("none_found"),
    reason: v.literal("no_link_in_corpus"),
    ...reviewEvidence,
  }),
  // An EU appeal can exist without a relation in the Court's data, so the
  // absence of one never means that no appeal was brought.
  none_recorded: v.strictObject({
    status: v.literal("none_recorded"),
    reason: v.literal("none_in_court_data_held"),
    ...reviewEvidence,
  }),
  not_read: v.strictObject({
    status: v.literal("not_read"),
    reason: v.literal("reviews_not_extracted_check_court_register"),
    ...reviewEvidence,
  }),
  // A court of last instance: nothing is said about appeals against it, and
  // `reviews` still names the rulings it reviewed. The other reasons are of the
  // same court, where `reviewedBy` is not every remedy: `remedy_unlinked`, the
  // corpus holds a remedy on the ruling's docket that is linked to no ruling;
  // `remedies_partial`, the list was cut or a remedy waits to be read. No
  // appeal status, not even an unknown one, is ever said of a final ruling.
  not_applicable: v.strictObject({
    status: v.literal("not_applicable"),
    reason: v.picklist([
      "last_instance_court",
      "remedies_partial",
      "remedy_unlinked",
    ]),
    ...reviewEvidence,
  }),
  upheld: reviewedStatus,
  overturned: reviewedStatus,
  partly: reviewedStatus,
  set_aside_in_whole_or_part: reviewedStatus,
  under_review: reviewedStatus,
  unknown: reviewedStatus,
} as const;

/** Status describes incoming reviews of this decision; `reviews` names lower targets.
 * No incoming link is evidence of absence only within the available corpus. */
export const decisionReviewsSchema = keyedVariant(
  "status",
  DECISION_REVIEW_BRANCHES,
);

export type DecisionReviewLink = v.InferOutput<typeof decisionReviewLinkSchema>;
export type DecisionReviewKind = DecisionReviewLink["kind"];
export type DecisionReviews = v.InferOutput<typeof decisionReviewsSchema>;

/** Empty corpus evidence never asserts that no remedy was filed. */
export const noDecisionReviewFound = (): DecisionReviews => ({
  status: "none_found",
  basis: "available_corpus",
  reason: "no_link_in_corpus",
  reviewedBy: [],
  reviews: [],
  reviewedByTruncated: false,
  reviewsTruncated: false,
});
