import { TaggedError } from "better-result";

import {
  eraseFromPriorSave,
  PRIOR_SAVE_MIME_TYPE,
} from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readCorpusS3ObjectIfPresent,
  replaceCorpusS3ObjectIfUnchanged,
} from "@/api/lib/s3";

/** The largest stored save an erasure reads: a chunk's is a few megabytes. */
const STORED_SAVE_MAX_BYTES = 128 * 1024 * 1024;

/** Other erasures may rewrite the same save meanwhile. */
const REWRITE_ATTEMPTS = 4;

class PriorSaveContendedError extends TaggedError("PriorSaveContendedError")<{
  message: string;
}> {}

/**
 * Rewrite one save without a decision's former row, leaving a line that says
 * it was erased. The write takes effect only over the version that was read,
 * so two erasures of one save never bring each other's row back.
 *
 * `clear` once the save is there and does not hold the row, `absent` where
 * there is no save.
 */
export const eraseDecisionFromSave = async ({
  saveKey,
  decisionId,
  signal,
}: {
  saveKey: string;
  decisionId: SafeId<"caseLawDecision">;
  signal: AbortSignal;
}): Promise<"clear" | "absent"> => {
  for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt += 1) {
    const stored = await readCorpusS3ObjectIfPresent({
      key: saveKey,
      maxBytes: STORED_SAVE_MAX_BYTES,
      signal,
    });
    if (stored.type === "absent") {
      return "absent";
    }
    const rewritten = await eraseFromPriorSave(stored.bytes, decisionId);
    if (rewritten === null) {
      return "clear";
    }
    const written = await replaceCorpusS3ObjectIfUnchanged({
      key: saveKey,
      bytes: rewritten,
      mimeType: PRIOR_SAVE_MIME_TYPE,
      etag: stored.etag,
      signal,
    });
    if (written === "replaced") {
      return "clear";
    }
  }
  return await Promise.reject(
    new PriorSaveContendedError({
      message: `The save ${saveKey} changed under ${REWRITE_ATTEMPTS} rewrites`,
    }),
  );
};
