import * as v from "valibot";

import { PUBLIC_DECISION_MATCH } from "@/features/case-law/public-decision-match";
import { routeSearchSchema } from "@/route-search-params";

const optionalPublicDecisionSearchQuerySchema = v.optional(
  v.pipe(
    v.string(),
    v.trim(),
    v.maxLength(512),
    v.transform((value) => (value.length > 0 ? value : undefined)),
  ),
);

export const publicDecisionSearchSchema = routeSearchSchema({
  caseFileCursor: v.optional(v.string()),
  // A stale or hand-edited value drops the note rather than failing the page.
  match: v.fallback(
    v.optional(v.picklist(Object.values(PUBLIC_DECISION_MATCH))),
    undefined,
  ),
  q: optionalPublicDecisionSearchQuerySchema,
});

export type PublicDecisionSearch = v.InferOutput<
  typeof publicDecisionSearchSchema
>;

/**
 * Whether the decision page should note that its case file may hold others.
 * Takes any route's search, so the viewer can read it from the location.
 */
export const fileMayHoldOthersOf = (search: {
  readonly match?: unknown;
}): boolean => search.match === PUBLIC_DECISION_MATCH.FILE_INCOMPLETE;
