import * as v from "valibot";

/** A decimal destination port. Zero is reserved for dynamic binding. */
export const destinationPortSchema = v.pipe(
  v.string(),
  v.digits(),
  v.toNumber(),
  v.integer(),
  v.minValue(1),
  v.maxValue(65_535),
);
