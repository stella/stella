/**
 * How a decision's stored citation count is read.
 *
 * The citation sweep (`citation-authority.ts`) counts every decision in its
 * turn and stores the count on the row. Search, the decision page, every list
 * and every tool show that count and no other, so one decision never carries
 * two. NULL reads as `not_counted`: no count is stored, which is neither zero
 * nor a count taken some other way.
 */
import { panic } from "better-result";
import * as v from "valibot";

import {
  CITATIONS_NOT_COUNTED,
  type StoredCitationCount,
} from "@stll/api-contract/case-law-decision-summary";

export const storedCitationCountSchema = v.union([
  v.number(),
  v.literal(CITATIONS_NOT_COUNTED),
]);

/** The count a row's `citation_count` holds, from the builder or raw SQL. */
export const storedCitationCountOf = (
  citationCount: unknown,
): StoredCitationCount => {
  if (citationCount === null) {
    return CITATIONS_NOT_COUNTED;
  }
  return typeof citationCount === "number"
    ? citationCount
    : panic("A decision row was read without its citation count");
};
