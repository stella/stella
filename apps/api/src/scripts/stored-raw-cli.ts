import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { createStoredRawBytesReader } from "@/api/lib/legal-search/stored-raw";
import { LIMITS } from "@/api/lib/limits";
import { readS3ObjectIfPresent } from "@/api/lib/s3";

type StoredRawCliReaderOptions = {
  maxPackedBytes?: number;
  readTombstones?: CorpusTombstoneReader;
};

/** CLI replay and backfill historically read plain objects without a byte ceiling. */
export const createStoredRawCliReader = ({
  maxPackedBytes = LIMITS.corpusPayloadMaxDecompressedBytes,
  readTombstones,
}: StoredRawCliReaderOptions = {}) => {
  const read = createStoredRawBytesReader({
    readObject: async ({ key, signal }) => {
      const bytes = await readS3ObjectIfPresent(key, signal);
      return bytes === null ? null : new Uint8Array(bytes);
    },
    ...(readTombstones === undefined ? {} : { readTombstones }),
  });
  return async (key: string) => await read(key, maxPackedBytes);
};

export const readStoredRawCliBytes = createStoredRawCliReader();
