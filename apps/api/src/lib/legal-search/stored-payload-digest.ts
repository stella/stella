import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { parseCorpusLocation } from "@/api/lib/legal-search/corpus-location";

export const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** The digest an object's key ends in; null for a key that names none. */
export const digestNamedByKey = (key: string): string | null => {
  const name = key.slice(key.lastIndexOf("/") + 1);
  return SHA256_HEX.test(name) ? name : null;
};

/** Why a stored key cannot say which bytes it should hold. */
export const UNNAMED_PAYLOAD_KEY = {
  /**
   * A pack member. Its address carries the digest of the compressed frame,
   * which the corpus reader compares before it decompresses, so the payload
   * handed out has no digest of its own.
   */
  PACKED: "packed",
  /** An object key that does not end in a digest. */
  OTHER: "other",
} as const;

export type UnnamedPayloadKey =
  (typeof UNNAMED_PAYLOAD_KEY)[keyof typeof UNNAMED_PAYLOAD_KEY];

export type StoredPayloadDigestCheck =
  | { type: "equal" }
  | { type: "different"; digest: string }
  | { type: "unnamed"; key: UnnamedPayloadKey };

/**
 * Whether bytes read from storage are the ones `rawSourcePayloadKey` named
 * their object by. Takes the bytes as stored: decoding drops a byte order
 * mark and replaces a broken sequence.
 */
export const checkStoredPayloadDigest = ({
  key,
  bytes,
}: {
  key: string;
  bytes: Uint8Array;
}): StoredPayloadDigestCheck => {
  if (parseCorpusLocation(key).type === "packed") {
    return { type: "unnamed", key: UNNAMED_PAYLOAD_KEY.PACKED };
  }
  const named = digestNamedByKey(key);
  if (named === null) {
    return { type: "unnamed", key: UNNAMED_PAYLOAD_KEY.OTHER };
  }
  const digest = hashSha256Hex(bytes);
  return digest === named ? { type: "equal" } : { type: "different", digest };
};
