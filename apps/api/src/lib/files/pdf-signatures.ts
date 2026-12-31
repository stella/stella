/**
 * Signature checks shared by the PDF writers.
 *
 * A digital signature covers the exact bytes of the revision it was made over.
 * A full save renumbers and re-encodes every object, so the covered ranges no
 * longer hash to what was signed. An appended update keeps those bytes, but a
 * validator still reports page content added after signing as a modification,
 * and no certification level permits it. So a signed PDF is never rewritten:
 * callers keep the stored original and put derived data somewhere else. The
 * one change appended to a signed file is a reader's marks, as annotations,
 * which approval signatures and the annotation certification level allow.
 *
 * Encrypted input is left alone too: a rewrite would either need the password
 * or silently change the document's protection.
 */

import { TaggedError } from "better-result";

/** An appended revision was asked for where only a rewrite is possible. */
export class PdfRevisionAppendError extends TaggedError(
  "PdfRevisionAppendError",
)<{ blocker: string; message: string }> {}
