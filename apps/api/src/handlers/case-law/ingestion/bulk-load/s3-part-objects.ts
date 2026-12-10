import { panic } from "better-result";

import {
  BULK_PART_SHARDS_MAX,
  type BulkPartObjects,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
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
 * The transform's output and its extract in one bucket, read and tagged
 * through the S3 owner (`lib/s3`). A missing object, or a missing version of
 * one, reads as null; every other failure throws, and stops the load.
 */
export const s3BulkPartObjects = ({
  bucket,
  extractPrefix,
  signal,
}: {
  bucket: string;
  /** Where the extract's parts are: `<extractPrefix><part>/manifest.json`. */
  extractPrefix: string;
  signal: AbortSignal;
}): {
  objects: BulkPartObjects;
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
  tagLoaded: (keys: readonly string[]) => Promise<void>;
} => ({
  objects: {
    read: async (key) =>
      await readBucketObjectBoundedIfPresent({
        bucket,
        key,
        maxBytes: BULK_OBJECT_MAX_BYTES,
        signal,
      }),
    list: async (prefix) => {
      const keys = await listS3ObjectKeys({
        bucket,
        prefix,
        maxKeys: BULK_LISTING_KEYS_MAX,
        signal,
      });
      return keys.length > BULK_LISTING_KEYS_MAX
        ? panic(`${prefix} holds more than ${BULK_LISTING_KEYS_MAX} objects`)
        : keys;
    },
  },
  readExtractManifest: async ({ part, manifestVersionId }) =>
    await readBucketObjectBoundedIfPresent({
      bucket,
      key: `${extractPrefix}${part}/manifest.json`,
      versionId: manifestVersionId,
      maxBytes: BULK_OBJECT_MAX_BYTES,
      signal,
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
            signal,
          }),
      ),
    );
  },
});
