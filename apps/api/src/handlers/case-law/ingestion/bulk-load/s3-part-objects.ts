import { panic, Result } from "better-result";

import type { BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { PRIOR_SAVE_MIME_TYPE } from "@/api/handlers/case-law/ingestion/bulk-load/prior-save";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  BULK_PART_SHARDS_MAX,
  BULK_SHARD_FILES,
  type BulkPartClaim,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  addS3ObjectTag,
  createCorpusS3ObjectBefore,
  headBucketObjectVersion,
  listS3ObjectKeys,
  readBucketObjectBoundedIfPresent,
  readBucketObjectVersionIfPresent,
} from "@/api/lib/s3";

/**
 * The tag a loaded shard's objects carry: the transform prefix's lifecycle
 * expires tagged objects a day later, and every object after a backstop.
 */
const BULK_LOAD_LOADED_TAG = { Key: "stella:loaded", Value: "true" };

/**
 * The largest object of the transform's output the loader reads: a shard's
 * file never decodes to more than the shard reader's line bound, and its
 * compressed bytes are fewer.
 */
const BULK_OBJECT_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Keys a listing may hold: every file of every shard one part can number. The
 * loader lists only one part to discover shard manifests.
 */
const BULK_LISTING_KEYS_MAX =
  BULK_PART_SHARDS_MAX * Object.keys(BULK_SHARD_FILES).length;

/**
 * How long one store operation may take before the load stops on it: a read
 * of the largest object at a few megabytes a second, a listing of the
 * largest part page by page, one object's tag. A stalled store stops the
 * load rather than holding it, and a rerun resumes from the ledger.
 */
const BULK_OBJECT_DEADLINE_MS = {
  read: 15 * 60_000,
  list: 10 * 60_000,
  tag: 60_000,
  put: 60_000,
} as const;

/**
 * The transform's output and its extract in one bucket, read and tagged
 * through the S3 owner (`lib/s3`). A missing object, or a missing version of
 * one, reads as null; every other failure throws, and stops the load.
 * `putPrior` saves what a replacement writes over into the legal-corpus
 * bucket, so a caller that reads the saves back names that bucket.
 */
export const s3BulkPartObjects = ({
  bucket,
  extractPrefix,
  signal,
  deadlinesMs = BULK_OBJECT_DEADLINE_MS,
}: {
  bucket: string;
  /** Where the extract's parts are: `<extractPrefix><part>/manifest.json`. */
  extractPrefix: string;
  signal: AbortSignal;
  deadlinesMs?: Record<keyof typeof BULK_OBJECT_DEADLINE_MS, number>;
}): {
  objects: BulkPartObjects;
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
  tagLoaded: (
    key: string,
    versionId: string,
  ) => ReturnType<typeof addS3ObjectTag>;
  putPrior: (
    key: string,
    bytes: Uint8Array,
    options: { signal: AbortSignal; sendBeforeMs: number },
  ) => Promise<void>;
} => {
  const within = (
    operation: keyof typeof BULK_OBJECT_DEADLINE_MS,
    ...signals: readonly AbortSignal[]
  ) => {
    const operationSignal = AbortSignal.any([
      signal,
      ...signals,
      AbortSignal.timeout(deadlinesMs[operation]),
    ]);
    return {
      signal: operationSignal,
      s3Policy: {
        mode: "maintenance-strict" as const,
        signal: operationSignal,
      },
    };
  };
  return {
    objects: {
      headVersion: async (key) =>
        await headBucketObjectVersion({ bucket, key, ...within("read") }),
      read: async (key, versionId) =>
        await readBucketObjectVersionIfPresent({
          bucket,
          key,
          ...(versionId && { versionId }),
          maxBytes: BULK_OBJECT_MAX_BYTES,
          ...within("read"),
        }),
      list: async (prefix) => {
        const listing = await listS3ObjectKeys({
          bucket,
          prefix,
          maxKeys: BULK_LISTING_KEYS_MAX,
          ...within("list"),
        });
        if (listing.isErr()) {
          return Result.err(
            new BulkLoadRefusedError({
              message: listing.error.message,
              refusal: { type: "part-unloadable" },
            }),
          );
        }
        return listing.value.length > BULK_LISTING_KEYS_MAX
          ? panic(`${prefix} holds more than ${BULK_LISTING_KEYS_MAX} objects`)
          : Result.ok(listing.value);
      },
    },
    readExtractManifest: async ({ part, manifestVersionId }) =>
      await readBucketObjectBoundedIfPresent({
        bucket,
        key: `${extractPrefix}${part}/manifest.json`,
        versionId: manifestVersionId,
        maxBytes: BULK_OBJECT_MAX_BYTES,
        ...within("read"),
      }),
    tagLoaded: async (key, versionId) =>
      await addS3ObjectTag({
        bucket,
        key,
        versionId,
        tag: BULK_LOAD_LOADED_TAG,
        ...within("tag"),
      }),
    putPrior: async (key, bytes, { signal: chunkSignal, sendBeforeMs }) =>
      await createCorpusS3ObjectBefore({
        key,
        bytes,
        mimeType: PRIOR_SAVE_MIME_TYPE,
        sendBeforeMs,
        ...within("put", chunkSignal),
      }),
  };
};
