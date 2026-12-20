import * as v from "valibot";

import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import { utf8ByteBounds } from "@/api/lib/custom-schema";

export const MAX_QUOTATIONS = 4;
export const DECISION_TARGET = "decision";
export const quotationSchema = v.strictObject({
  target: v.literal(DECISION_TARGET),
  quotation: v.pipe(
    v.string(),
    v.maxLength(DECISION_READER_PROSE_BYTES),
    utf8ByteBounds({ maxBytes: DECISION_READER_PROSE_BYTES }),
  ),
});
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const provisionQuotationsSchema = v.strictObject({
  items: v.pipe(v.array(quotationSchema), v.maxLength(MAX_QUOTATIONS)),
  quoted: count,
  omitted: count,
  unavailable: count,
});
