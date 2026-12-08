import * as v from "valibot";

/**
 * Model providers and local harnesses mint tool call ids and promise no
 * character set, so a path carrying one bounds it in UTF-8 bytes: each byte
 * percent-encodes to at most three.
 */
export const TOOL_CALL_ID_MAX_BYTES = 256;

/** A tool call id as a request path segment. */
export const toolCallIdParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxBytes(TOOL_CALL_ID_MAX_BYTES),
);
