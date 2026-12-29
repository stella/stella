import * as v from "valibot";

import {
  NUMBER_SERIES_DOCUMENT_TYPES,
  NUMBER_SERIES_LIMITS,
} from "@stll/api-contract/billing";
import { numberFromString } from "@stll/api-contract/http-input";
import {
  MAX_NUMBER_SEQUENCE,
  MIN_NUMBER_SEQUENCE,
} from "@stll/api-contract/number-sequence";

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

const nextSequence = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(MIN_NUMBER_SEQUENCE),
  v.maxValue(MAX_NUMBER_SEQUENCE),
  v.description(
    "The number the series counts on from in the current period (the organization's day). Numbers already used are stepped over; numbers skipped by a higher start stay unused.",
  ),
);

export const createNumberSeriesBody = v.object({
  documentType,
  name,
  pattern,
  padding,
  sellerProfileId: v.optional(resourceIdSchema("sellerProfile")),
  nextSequence: v.optional(nextSequence),
});

export const updateNumberSeriesBody = v.object({
  name: v.optional(name),
  pattern: v.optional(pattern),
  padding: v.optional(padding),
  sellerProfileId: v.optional(v.nullable(resourceIdSchema("sellerProfile"))),
  nextSequence: v.optional(nextSequence),
});

/** A series as edited, before it is saved. */
export const previewNumberSeriesDraftQuery = v.strictObject({
  numberSeriesId: v.optional(resourceIdSchema("numberSeries")),
  documentType,
  pattern,
  padding: numberFromString(padding),
  sellerProfileId: v.optional(resourceIdSchema("sellerProfile")),
  nextSequence: v.optional(numberFromString(nextSequence)),
});
