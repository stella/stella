import * as v from "valibot";

import {
  DECISION_REVIEW_BRANCHES,
  DECISION_REVIEW_LINK_LIMIT,
  decisionReviewLinkSchema,
} from "@stll/api-contract/case-law-reviews";
import { keyedVariant } from "@stll/api-contract/keyed-variant";

import { passthroughId, projectionBranch } from "./projection-fields";

const link = v.strictObject({
  ...decisionReviewLinkSchema.entries,
  reviewingDecisionId: passthroughId(),
  reviewedDecisionId: v.nullable(passthroughId()),
});
const links = v.pipe(v.array(link), v.maxLength(DECISION_REVIEW_LINK_LIMIT));
const edges = { reviewedBy: links, reviews: links };

const reviewed = projectionBranch(
  v.strictObject({ ...DECISION_REVIEW_BRANCHES.upheld.entries, ...edges }),
);

/**
 * Derive the wire branches, annotating only public corpus handles for chat.
 * Keyed by every status the contract knows, so a status it adds and this
 * projection lacks does not compile.
 */
export const DECISION_REVIEWS_PROJECTION = keyedVariant("status", {
  none_found: projectionBranch(
    v.strictObject({
      ...DECISION_REVIEW_BRANCHES.none_found.entries,
      ...edges,
    }),
  ),
  none_recorded: projectionBranch(
    v.strictObject({
      ...DECISION_REVIEW_BRANCHES.none_recorded.entries,
      ...edges,
    }),
  ),
  not_read: projectionBranch(
    v.strictObject({ ...DECISION_REVIEW_BRANCHES.not_read.entries, ...edges }),
  ),
  not_applicable: projectionBranch(
    v.strictObject({
      ...DECISION_REVIEW_BRANCHES.not_applicable.entries,
      ...edges,
    }),
  ),
  upheld: reviewed,
  overturned: reviewed,
  partly: reviewed,
  set_aside_in_whole_or_part: reviewed,
  under_review: reviewed,
  unknown: reviewed,
} satisfies Record<keyof typeof DECISION_REVIEW_BRANCHES, unknown>);
