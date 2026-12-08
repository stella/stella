import * as v from "valibot";

import { LIMITS } from "@/api/lib/limits";

/**
 * The longest work identifier a query string carries, in UTF-8 bytes. Works
 * are named by ELIs and URNs, which are ASCII URIs, so the identifier's 512
 * stored characters are 512 bytes; the byte bound keeps the parameter inside
 * a query string's limit whatever is sent.
 */
export const WORK_IDENTIFIER_PARAM_MAX_BYTES = 512;

/** A work's identifier (`/eli/cz/sb/2012/89`) as a query parameter. */
export const workIdentifierParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(LIMITS.legislationEliMaxChars),
  v.maxBytes(WORK_IDENTIFIER_PARAM_MAX_BYTES),
);

/**
 * The longest case or statute reference a resolve query carries, in UTF-8
 * bytes. A docket, an ECLI or a written statute citation runs to a few dozen
 * bytes; anything longer is prose and belongs in a text search.
 */
export const LEGAL_REFERENCE_PARAM_MAX_BYTES = 256;

/** One written case or statute reference, as a resolve query parameter. */
export const legalReferenceParam = v.pipe(
  v.string(),
  v.maxLength(LIMITS.caseLawIdentifierMaxLength),
  v.maxBytes(LEGAL_REFERENCE_PARAM_MAX_BYTES),
);
