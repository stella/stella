import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  type CorpusTombstoneReader,
  corpusTombstoneReaderForTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { createStoredRawS3Reader } from "@/api/lib/legal-search/stored-raw";
import { LIMITS } from "@/api/lib/limits";
import { readS3ObjectIfPresent } from "@/api/lib/s3";

type StoredRawCliReaderOptions = {
  maxPackedBytes?: number;
  readTombstones?: CorpusTombstoneReader;
};

const readOperatorTombstones: CorpusTombstoneReader = async (locations) => {
  const { rootDb } = await openCaseLawReadOnlySession();
  return await withAggregateTransaction(
    rootDb,
    async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
  );
};

/** CLI replay and backfill historically read plain objects without a byte ceiling. */
export const createStoredRawCliReader = ({
  maxPackedBytes = LIMITS.corpusPayloadMaxDecompressedBytes,
  readTombstones = readOperatorTombstones,
}: StoredRawCliReaderOptions = {}) => {
  const read = createStoredRawS3Reader(
    async ({ key, signal }) => {
      const bytes = await readS3ObjectIfPresent(key, signal);
      return bytes === null ? null : new Uint8Array(bytes);
    },
    undefined,
    readTombstones,
  );
  return async (key: string) => {
    const result = await read(key, maxPackedBytes);
    if (result.isErr()) {
      throw result.error.cause;
    }
    return result.value;
  };
};

export const readStoredRawCliBytes = createStoredRawCliReader();
