import * as v from "valibot";

import {
  NUMBER_SERIES_DOCUMENT_TYPES,
  NUMBER_SERIES_LIMITS,
} from "@stll/api-contract/billing";

import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";

export const numberSeriesParams = v.object({
  numberSeriesId: resourceIdSchema("numberSeries"),
});

const documentType = v.picklist(NUMBER_SERIES_DOCUMENT_TYPES);
const name = displayNameSchema({
  maxLength: NUMBER_SERIES_LIMITS.nameMaxLength,
});
const pattern = v.pipe(
  v.string(),
  v.minLength(NUMBER_SERIES_LIMITS.patternMinLength),
  v.maxLength(NUMBER_SERIES_LIMITS.patternMaxLength),
);
const padding = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(NUMBER_SERIES_LIMITS.paddingMin),
  v.maxValue(NUMBER_SERIES_LIMITS.paddingMax),
);

export const createNumberSeriesBody = v.object({
  documentType,
  name,
  pattern,
  padding,
  sellerProfileId: v.optional(resourceIdSchema("sellerProfile")),
});

export const updateNumberSeriesBody = v.object({
  name: v.optional(name),
  pattern: v.optional(pattern),
  padding: v.optional(padding),
  sellerProfileId: v.optional(v.nullable(resourceIdSchema("sellerProfile"))),
});
