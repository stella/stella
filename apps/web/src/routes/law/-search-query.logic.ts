import * as v from "valibot";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";

export const optionalBrowseStringSchema = (maxLength: number) =>
  v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(maxLength),
      v.transform((value) => (value.length > 0 ? value : undefined)),
    ),
  );

export const optionalLawCountrySchema = optionalBrowseStringSchema(3);
export const optionalLawSearchQuerySchema = optionalBrowseStringSchema(
  SEARCH_QUERY_MAX_LENGTH,
);
