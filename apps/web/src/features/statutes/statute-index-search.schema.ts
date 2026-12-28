import * as v from "valibot";

import { lawYearSearchSchema } from "@stll/api-contract/law-year";
import { LEGISLATION_LIST_VALIDITIES } from "@stll/api-contract/legislation-status";
import { STATUTE_LIST_SORTS } from "@stll/api-contract/statute-list-sort";
import { parsePlainDate } from "@stll/time";

import {
  publicLawPageSearchSchema,
  publicLawPageSizeSearchSchema,
} from "@/components/public-law-table/public-law-pagination.logic";
import { routeSearchSchema } from "@/route-search-params";

export const STATUTE_MAX_QUERY_LENGTH = 256;

const optionalStringSchema = (maxLength: number) =>
  v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(maxLength),
      v.transform((value) => (value.length > 0 ? value : undefined)),
    ),
  );

export const statutesIndexSearchSchema = routeSearchSchema({
  page: publicLawPageSearchSchema,
  pageSize: publicLawPageSizeSearchSchema,
  q: optionalStringSchema(STATUTE_MAX_QUERY_LENGTH),
  asOf: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.isoDate(),
      v.check((value) => parsePlainDate(value) !== null),
    ),
  ),
  type: optionalStringSchema(128),
  year: lawYearSearchSchema,
  // A link is public and may be edited by hand or by a crawler; a status this
  // build does not know is not an error page, it is every status.
  validity: v.fallback(
    v.optional(v.picklist(LEGISLATION_LIST_VALIDITIES)),
    undefined,
  ),
  // A column order; read only alongside a year (`statuteListSortIsBounded`).
  // An order this build does not know reads as the default order. Named
  // apart from the case-law list's `sort`, whose values differ: a navigation
  // between the two lists carries the other list's search along.
  order: v.fallback(v.optional(v.picklist(STATUTE_LIST_SORTS)), undefined),
});

export type StatutesIndexSearch = v.InferOutput<
  typeof statutesIndexSearchSchema
>;
