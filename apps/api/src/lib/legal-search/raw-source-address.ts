import type { SourceRawObjectRef } from "@stll/case-law-ingestion-core/ingestion-types";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { RAW_SOURCE_FAMILY } from "@/api/lib/legal-search/raw-source-family";

type RawSourceFamily =
  (typeof RAW_SOURCE_FAMILY)[keyof typeof RAW_SOURCE_FAMILY];

/** The stored document one raw object belongs to. */
export type RawDocumentOwner = {
  family: RawSourceFamily;
  sourceId: string;
  /** The stored document (a decision's row id) the object was served for. */
  documentId: string;
};

/**
 * Every raw object one document owns lives under this prefix, and nothing
 * else does, so erasing the document is deleting the prefix.
 *
 * Per document rather than per source: two decisions served the same bytes
 * each hold their own copy, so erasing one can never remove the other's.
 */
export const rawDocumentPrefix = ({
  family,
  sourceId,
  documentId,
}: RawDocumentOwner): string =>
  `${family}/raw/${sourceId}/documents/${documentId}/`;

export type SourceBinaryInput = RawDocumentOwner & {
  bytes: Uint8Array;
  contentType: string;
};

/** A file's key within its document, from its digest. */
export const sourceBinaryKey = (
  owner: RawDocumentOwner,
  sha256: string,
): string => `${rawDocumentPrefix(owner)}${sha256}`;

/**
 * The reference one publisher file is addressed by, from its owner and its
 * bytes alone.
 *
 * Separate from the write so the address is a function of the payload and
 * not of a response: a caller that has to state what a stored envelope will
 * say, before or without the write, derives it here instead of spelling the
 * key format a second time. The address is written in the corpus location
 * form: standalone today, and a packed address once these files are packed,
 * which changes this function and nothing that reads its result.
 */
export const sourceBinaryRef = ({
  bytes,
  contentType,
  ...owner
}: SourceBinaryInput): SourceRawObjectRef => {
  const sha256 = hashSha256Hex(bytes);
  return {
    location: formatCorpusLocation({
      type: "object",
      key: sourceBinaryKey(owner, sha256),
    }),
    sha256,
    contentType,
    byteLength: bytes.byteLength,
  };
};
