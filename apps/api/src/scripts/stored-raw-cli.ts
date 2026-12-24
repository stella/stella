import { Result } from "better-result";

import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import type {
  CaseLawPayloadOwner,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import type { CaseLawScriptReads } from "@/api/lib/case-law/read-brake";
import {
  type CorpusTombstoneReader,
  sessionTombstoneReader,
} from "@/api/lib/legal-search/corpus-tombstones";
import { createStoredRawS3Reader } from "@/api/lib/legal-search/stored-raw";
import { LIMITS } from "@/api/lib/limits";
import { readS3ObjectIfPresent } from "@/api/lib/s3";

type StoredRawCliReaderOptions = {
  /**
   * How the reader's own session asks for withdrawn payloads. A dry run holds
   * no lane and writes nothing, so it reads as a walk.
   */
  reads: CaseLawScriptReads;
  maxPackedBytes?: number;
  readTombstones?: CorpusTombstoneReader;
  scheduleTimeout?: Parameters<typeof createStoredRawS3Reader>[1];
};

type OperatorSession = Awaited<ReturnType<typeof openCaseLawReadOnlySession>>;

/**
 * One session for the reader, opened by its first question: its reads share
 * the load verdict. One that did not open is not kept, so the next question
 * opens it again.
 */
const operatorTombstones = (
  reads: CaseLawScriptReads,
): CorpusTombstoneReader => {
  let opened: Promise<OperatorSession> | null = null;
  return sessionTombstoneReader(async (work) => {
    opened ??= openCaseLawReadOnlySession({ reads });
    const opening = opened;
    const session = await Result.tryPromise({
      try: async () => await opening,
      catch: (cause) => cause,
    });
    if (session.isErr()) {
      if (opened === opening) {
        opened = null;
      }
      throw session.error;
    }
    return await session.value.ingestionDb(work);
  });
};

/** CLI replay and backfill historically read plain objects without a byte ceiling. */
export const createStoredRawCliReader = (
  runAdmitted: typeof readAdmittedCaseLawPayload,
  {
    reads,
    maxPackedBytes = LIMITS.corpusPayloadMaxDecompressedBytes,
    readTombstones = operatorTombstones(reads),
    scheduleTimeout,
  }: StoredRawCliReaderOptions,
) => {
  const readObject: Parameters<typeof createStoredRawS3Reader>[0] = async ({
    key,
    signal,
  }) => {
    const bytes = await readS3ObjectIfPresent(key, signal);
    return bytes === null ? null : new Uint8Array(bytes);
  };
  const read = createStoredRawS3Reader(
    readObject,
    scheduleTimeout,
    readTombstones,
  );
  return async (key: string, owner: CaseLawPayloadOwner) => {
    const result = await runAdmitted(
      owner,
      async () => await read(key, maxPackedBytes),
    );
    if (result.isErr()) {
      throw result.error.cause;
    }
    return result.value;
  };
};
