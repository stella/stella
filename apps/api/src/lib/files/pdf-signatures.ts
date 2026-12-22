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

/**
 * Name tokens that only a signature (or a certification pointing at one) puts
 * into a file. `/ByteRange` sits in every signature dictionary, including
 * document timestamps, and those dictionaries are never compressed into object
 * streams: their /Contents must be left out of the signed bytes in place.
 */
const SIGNATURE_NAMES = new Set(["ByteRange", "DocMDP"]);

// A PDF name token: a slash, then regular characters or #xx escapes.
const ESCAPED_NAME =
  /\/((?:[^\s/<>[\]()%{}#]|#[\da-f]{2})*#[\da-f]{2}(?:[^\s/<>[\]()%{}#]|#[\da-f]{2})*)/giu;

const decodeName = (name: string) =>
  name.replaceAll(/#([\da-f]{2})/giu, (_, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );

/**
 * Whether the raw file carries a signature in any revision. A later revision
 * can remove the field, move its /V onto an inherited parent, or drop SigFlags,
 * none of which unsigns the earlier bytes, so this reads the source itself
 * rather than the current form. A stray match only keeps a file unchanged.
 */
export const rawBytesCarrySignature = (source: Uint8Array): boolean => {
  const text = Buffer.from(
    source.buffer,
    source.byteOffset,
    source.byteLength,
  ).toString("latin1");
  for (const name of SIGNATURE_NAMES) {
    if (text.includes(`/${name}`)) {
      return true;
    }
  }
  for (const match of text.matchAll(ESCAPED_NAME)) {
    if (SIGNATURE_NAMES.has(decodeName(match[1] ?? ""))) {
      return true;
    }
  }
  return false;
};
