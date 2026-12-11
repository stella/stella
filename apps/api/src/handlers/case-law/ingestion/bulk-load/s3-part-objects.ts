import { panic, Result } from "better-result";

import {
  BULK_PART_SHARDS_MAX,
  type BulkPartObjects,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import {
  BULK_SHARD_FILES,
  type BulkPartClaim,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  addS3ObjectTag,
  listS3ObjectKeys,
  readBucketObjectBoundedIfPresent,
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
 * loader lists one part's shards, or one shard's files, never more.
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
} as const;

/**
 * The transform's output and its extract in one bucket, read and tagged
 * through the S3 owner (`lib/s3`). A missing object, or a missing version of
 * one, reads as null; every other failure throws, and stops the load.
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
  tagLoaded: (keys: readonly string[]) => Promise<void>;
} => {
  const within = (operation: keyof typeof BULK_OBJECT_DEADLINE_MS) => {
    const operationSignal = AbortSignal.any([
      signal,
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
      read: async (key) =>
        await readBucketObjectBoundedIfPresent({
          bucket,
          key,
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
    // A shard has a handful of objects: tagged side by side.
    tagLoaded: async (keys) => {
      await Promise.all(
        keys.map(
          async (key) =>
            await addS3ObjectTag({
              bucket,
              key,
              tag: BULK_LOAD_LOADED_TAG,
              ...within("tag"),
            }),
        ),
      );
    },
  };
};
