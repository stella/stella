import * as v from "valibot";

import { keyedVariant } from "@stll/api-contract/keyed-variant";
import { stripDangerousChars } from "@stll/legal-ast/text-sanitize";
import { parsePlainDate } from "@stll/time";

const text = v.pipe(v.string(), v.transform(stripDangerousChars));
const date = v.pipe(
  v.string(),
  v.maxLength(32),
  v.check((value) => parsePlainDate(value) !== null, "Invalid amendment date"),
);
const conditionText = v.pipe(
  text,
  v.maxLength(8192),
  v.check((value) => value.trim().length > 0, "Empty amendment condition"),
);

/**
 * Every branch of {@link legislationAmendmentEffectSchema} under its type. A
 * schema derived from it keys its own branches by these types.
 */
export const LEGISLATION_AMENDMENT_EFFECT_BRANCHES = {
  date: v.object({ type: v.literal("date"), on: date }),
  "not-stated": v.object({
    type: v.literal("not-stated"),
    text: v.nullable(text),
  }),
  conditional: v.object({
    type: v.literal("conditional"),
    condition: v.object({
      text: conditionText,
      label: v.nullable(v.pipe(text, v.maxLength(8192))),
    }),
    workingDate: v.nullable(date),
    actualDate: v.nullable(date),
  }),
} as const;

/** Shared admission schema for ingestion and publisher-channel spools. */
export const legislationAmendmentEffectSchema = keyedVariant(
  "type",
  LEGISLATION_AMENDMENT_EFFECT_BRANCHES,
);

export type LegislationAmendmentEffect = v.InferOutput<
  typeof legislationAmendmentEffectSchema
>;
