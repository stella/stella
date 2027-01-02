import { panic, Result } from "better-result";

import { StoredRawReadError } from "@stll/case-law-ingestion-core/ingestion-types";
import type { StoredRawResultReader } from "@stll/case-law-ingestion-core/ingestion-types";

import { CorpusMemberDigestMismatchError } from "@/api/lib/errors/tagged-errors";
import {
  checkStoredPayloadDigest,
  UNNAMED_PAYLOAD_KEY,
} from "@/api/lib/legal-search/stored-payload-digest";
import type { UnnamedPayloadKey } from "@/api/lib/legal-search/stored-payload-digest";

export const emptyUnnamedPayloadCounts = (): Record<
  UnnamedPayloadKey,
  number
> => ({
  [UNNAMED_PAYLOAD_KEY.PACKED]: 0,
  [UNNAMED_PAYLOAD_KEY.OTHER]: 0,
});

const PAYLOAD_DIGEST_MISMATCH = "payload-digest-mismatch";

type StoredPayloadMismatch = StoredRawReadError & { readonly permanent: true };

/**
 * Whether a read failed because the stored bytes are not the ones their key
 * names: one copy to repair, the same on every attempt, and no word about
 * the store or about any other payload.
 */
export const isStoredPayloadMismatch = (
  error: unknown,
): error is StoredPayloadMismatch =>
  StoredRawReadError.is(error) &&
  (error.cause === PAYLOAD_DIGEST_MISMATCH ||
    // The corpus reader compares a pack member itself and hands out none.
    CorpusMemberDigestMismatchError.is(error.cause));

export type CheckedPayloadReader<Rest extends readonly unknown[]> = {
  read: (key: string, ...rest: Rest) => ReturnType<StoredRawResultReader>;
  /** Every object read that is not the one its key names, or null. */
  mismatch: () => string | null;
  /** Objects read whose key names no digest of theirs, or undefined. */
  unnamed: () => Record<UnnamedPayloadKey, number> | undefined;
};

/**
 * The one way to the bytes of a stored source payload: each object is
 * compared with the digest its key names before anything parses it. Made per
 * row, over whichever transport reads the objects.
 *
 * A mismatch is a failed read, and it is also kept here: an adapter may
 * answer a part it could not read with a result that omits it, so a caller
 * asks `mismatch()` after the parse, before it acts on what came out.
 */
export const checkedPayloadReader = <Rest extends readonly unknown[]>(
  read: CheckedPayloadReader<Rest>["read"],
): CheckedPayloadReader<Rest> => {
  const unnamed = new Map<string, UnnamedPayloadKey>();
  const mismatches = new Map<string, string>();
  const readChecked = async (
    key: string,
    ...rest: Rest
  ): ReturnType<StoredRawResultReader> => {
    const result = await read(key, ...rest);
    if (result.isErr()) {
      // The corpus reader compares a pack member itself and hands out none.
      const { cause } = result.error;
      if (CorpusMemberDigestMismatchError.is(cause)) {
        mismatches.set(key, cause.message);
      }
      return result;
    }
    if (result.value === null) {
      return result;
    }
    const check = checkStoredPayloadDigest({ key, bytes: result.value });
    switch (check.type) {
      case "equal":
        return result;
      case "unnamed":
        unnamed.set(key, check.key);
        return result;
      case "different": {
        const message = `${key} holds bytes of SHA-256 ${check.digest}, not the ones its key names`;
        mismatches.set(key, message);
        return Result.err(
          new StoredRawReadError({
            message,
            key,
            cause: PAYLOAD_DIGEST_MISMATCH,
            permanent: true,
          }),
        );
      }
      default:
        check satisfies never;
        return panic("Unhandled stored payload digest check");
    }
  };
  return {
    read: readChecked,
    mismatch: () =>
      mismatches.size === 0 ? null : [...mismatches.values()].join("; "),
    unnamed: () => {
      const counts = emptyUnnamedPayloadCounts();
      for (const key of unnamed.values()) {
        counts[key] += 1;
      }
      return unnamed.size === 0 ? undefined : counts;
    },
  };
};
