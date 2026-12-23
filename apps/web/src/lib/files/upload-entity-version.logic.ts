import { panic, Result } from "better-result";

import { detached } from "@/lib/detached";
import { ClientOperationError } from "@/lib/errors/client";
import { finalizeFailureKeepsUpload } from "@/lib/workspaces/mutations/file-entity-upload.logic";

/**
 * Waits between attempts to finalize the same stored bytes. Together they
 * outlast `FINALIZE_CLAIM_TIMEOUT_MS`: until then the server refuses to take
 * over an attempt that was cut off.
 */
export const FINALIZE_RETRY_DELAYS_MS = [
  1000, 2000, 4000, 8000, 16_000, 32_000,
] as const;

type CompleteEntityVersionUploadOptions<TResult> = {
  /** Best effort, so nobody waits for its answer. */
  abort: () => Promise<void>;
  finalize: () => Promise<TResult>;
  put: () => Promise<Response>;
  /** Rejects when the upload is cancelled. */
  wait: (milliseconds: number) => Promise<void>;
};

/**
 * Finalize names the upload it completes, so repeating it answers with the
 * version it already saved. A new upload of the same file would add another.
 */
const finalizeStoredUpload = async <TResult>({
  finalize,
  wait,
}: Pick<
  CompleteEntityVersionUploadOptions<TResult>,
  "finalize" | "wait"
>): Promise<TResult> => {
  for (const delay of [...FINALIZE_RETRY_DELAYS_MS, null]) {
    const attempt = await Result.tryPromise({
      try: finalize,
      catch: (error) => error,
    });
    if (Result.isOk(attempt)) {
      return attempt.value;
    }
    if (delay === null || !finalizeFailureKeepsUpload(attempt.error)) {
      throw attempt.error;
    }
    await wait(delay);
  }
  return panic("The last finalize attempt neither saved nor failed");
};

export const completeEntityVersionUpload = async <TResult>({
  abort,
  finalize,
  put,
  wait,
}: CompleteEntityVersionUploadOptions<TResult>): Promise<TResult> => {
  let putResponse: Response;
  try {
    putResponse = await put();
  } catch (error) {
    detached(abort(), "upload-entity-version.abort");
    throw error;
  }

  if (!putResponse.ok) {
    detached(abort(), "upload-entity-version.abort");
    throw new ClientOperationError({
      action: "upload-version-to-s3",
      message: `S3 rejected upload (${putResponse.status})`,
    });
  }

  return await finalizeStoredUpload({ finalize, wait });
};
