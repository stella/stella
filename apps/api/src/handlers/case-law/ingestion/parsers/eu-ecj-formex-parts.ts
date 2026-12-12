// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: Retained ZIP directory markers contain no document text; original archive bytes remain stored.
// parser-output-unchanged: imports byte-identical raw-envelope codecs from their pure owner.
import { panic } from "better-result";

import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
} from "@stll/case-law-ingestion-core/source-raw-envelope";

export const FORMEX_ARCHIVE_PREFIX = "formex-archive:";

/** Keep archive member bytes and names, including non-XML assets. */
export const encodeEcjFormexArchive = (
  entries: readonly (readonly [string, Uint8Array])[],
): string =>
  FORMEX_ARCHIVE_PREFIX +
  encodeSourceRawEnvelope(
    Object.fromEntries(
      // parser-output-unchanged: [eu-ecj] Uint8Array.toBase64() emits the same padded base64 as Buffer.from(bytes).toBase64().
      entries.map(([name, bytes]) => [name, bytes.toBase64()]),
    ),
  );

/** Historical raw parts contain a single XML stream instead of an archive. */
export const ecjFormexDocuments = (payload: string): readonly string[] => {
  if (!payload.startsWith(FORMEX_ARCHIVE_PREFIX)) {
    return [payload];
  }
  const entries = decodeSourceRawEnvelope(
    payload.slice(FORMEX_ARCHIVE_PREFIX.length),
  );
  if (entries === null) {
    panic("Invalid stored Formex archive envelope");
  }
  return Object.entries(entries)
    .filter(([name]) => !name.endsWith("/"))
    .map(([, encoded]) => Buffer.from(encoded, "base64").toString("utf-8"));
};
