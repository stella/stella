import * as v from "valibot";

import { LIMITS } from "@/api/lib/limits";

/** A tool call id as a request path segment. */
export const toolCallIdParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxBytes(LIMITS.chatToolCallIdBytesMax),
);
