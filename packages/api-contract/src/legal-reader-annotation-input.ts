import * as v from "valibot";

import { READER_TEXT_QUOTE_CONTEXT_LENGTH } from "@stll/legal-ast/reader-text-quote";

import {
  READER_ANNOTATION_BLOCK_ANCHOR_MAX_LENGTH,
  READER_ANNOTATION_MAX_SPANS,
  READER_ANNOTATION_MIN_SPANS,
  READER_ANNOTATION_QUOTE_MAX_LENGTH,
} from "./legal-reader-annotations";

const READER_ANNOTATION_SPAN_LIMITS = {
  startOffsetMin: 0,
  endOffsetMin: 1,
} as const;

const quoteContextSchema = v.pipe(
  v.string(),
  v.maxLength(READER_TEXT_QUOTE_CONTEXT_LENGTH),
);

/**
 * Where on the document one paragraph's share of the annotation sits, and
 * the words it covers with their context: after a re-parse the position can
 * name other words, the quote cannot.
 */
const spanSchema = v.object({
  blockAnchorId: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(READER_ANNOTATION_BLOCK_ANCHOR_MAX_LENGTH),
  ),
  startOffset: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(READER_ANNOTATION_SPAN_LIMITS.startOffsetMin),
  ),
  endOffset: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(READER_ANNOTATION_SPAN_LIMITS.endOffsetMin),
  ),
  quote: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(READER_ANNOTATION_QUOTE_MAX_LENGTH),
  ),
  // Optional so a reader page loaded before the context was kept can still
  // save: a span without it is stored with none, and placed by its stored
  // position and words like a mark made before the context existed.
  quotePrefix: v.optional(quoteContextSchema, ""),
  quoteSuffix: v.optional(quoteContextSchema, ""),
});

export const readerAnnotationSpansSchema = v.pipe(
  v.array(spanSchema),
  v.minLength(READER_ANNOTATION_MIN_SPANS),
  v.maxLength(READER_ANNOTATION_MAX_SPANS),
);

export const strictReaderAnnotationSpansSchema = v.pipe(
  v.array(v.strictObject(spanSchema.entries)),
  v.minLength(READER_ANNOTATION_MIN_SPANS),
  v.maxLength(READER_ANNOTATION_MAX_SPANS),
);
