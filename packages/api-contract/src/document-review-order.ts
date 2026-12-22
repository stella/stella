import { POSITION_SEVERITIES } from "./document-review";

type OrderedReviewFinding = {
  finding: { severity: (typeof POSITION_SEVERITIES)[number] };
  order: number;
};

/** Break ties by confirmed position order, independent of grading completion. */
export const compareReviewFindingOrder = (
  a: OrderedReviewFinding,
  b: OrderedReviewFinding,
): number =>
  POSITION_SEVERITIES.indexOf(a.finding.severity) -
    POSITION_SEVERITIES.indexOf(b.finding.severity) || a.order - b.order;
