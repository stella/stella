import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { MCP_MAX_INLINE_FILE_BASE64_LENGTH } from "@/api/mcp/constants";

/**
 * Ceilings on the two ways a DOCX reaches `create_template`. Owned here rather
 * than in the tool module so the workflow reference renders the same numbers
 * the schema enforces instead of restating them in prose.
 */

export const MAX_INLINE_DOCX_BASE64_LENGTH = MCP_MAX_INLINE_FILE_BASE64_LENGTH;

export const MAX_INLINE_DOCX_BYTES = Math.floor(
  (MAX_INLINE_DOCX_BASE64_LENGTH / 4) * 3,
);

/** Derived so the advertised ceiling cannot drift from the enforced one. */
export const MAX_DOCX_MEGABYTES = Math.floor(
  FILE_SIZE_LIMIT_BYTES.document / (1024 * 1024),
);
