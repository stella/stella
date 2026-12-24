import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { envBase } from "@/api/env-base";
import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import {
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { zstdCompress, zstdCompressBound } from "@/api/lib/compression";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  corpusMemberDigest,
  encodePack,
} from "@/api/lib/legal-search/corpus-pack";
import {
  createStoredRawS3Reader,
  StoredRawBudgetError,
} from "@/api/lib/legal-search/stored-raw";
import { createStoredRawCliReader } from "@/api/scripts/stored-raw-cli";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

test.each(["case-law-source-backfill.ts", "replay-case-law-source.ts"])(
  "%s uses the CLI raw payload reader",
  async (script) => {
    const source = await Bun.file(new URL(script, import.meta.url)).text();
    expect(source).toMatch(
      /\breadStoredRaw:\s*createStoredRawCliReader\(readAdmittedCaseLawPayload[,)]/u,
    );
  },
);

test("the CLI accepts the same payload as a plain object and bounds it as a packed envelope", async () => {
  const maxPackedBytes = 32;
  const envelope = new TextEncoder().encode("Rozsudek soudu. ".repeat(128));
  const frame = zstdCompress(envelope);
  expect(envelope.byteLength).toBeGreaterThan(maxPackedBytes);
  expect(frame.byteLength).toBeLessThanOrEqual(
    zstdCompressBound(maxPackedBytes),
  );
  const pack = await encodePack({
    jurisdiction: "CZE",
    members: [
      {
        kind: "raw",
        documentId: "4-as-52-2022",
        contentHash: corpusMemberDigest(envelope),
        bytes: frame,
      },
    ],
  });
  const { location } = pack.entries.at(0) ?? expect.unreachable();
  const address = formatCorpusLocation(location);
  const key = "case-law/raw/4-as-52-2022";
  const visibility = {
    decisionId: "4-as-52-2022",
    generation: "2022-10-17T10:00:00Z",
    redactedAt: null,
    textWithdrawnAt: null,
  };
  const owner = caseLawPayloadOwnerFromRow(visibility);
  const denied = caseLawPayloadOwnerFromRow({
    ...visibility,
    textWithdrawnAt: new Date("2022-10-18T10:00:00Z"),
  });
  const store = startFakeS3();
  try {
    store.put(envBase.S3_BUCKET, key, envelope);
    store.put(
      envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
      pack.packKey,
      pack.bytes,
    );
    const readTombstones = async () => await Promise.resolve(new Set<string>());
    const read = createStoredRawCliReader(readAdmittedCaseLawPayload, {
      reads: "paged",
      maxPackedBytes,
      readTombstones,
    });
    expect(await rejectionOf(read(key, denied))).toBeInstanceOf(
      CaseLawPayloadDeniedError,
    );
    expect(store.requests).toEqual([]);
    expect(await read(key, owner)).toEqual(envelope);
    expect(await rejectionOf(read(address, owner))).toBeInstanceOf(
      StoredRawBudgetError,
    );
    const boundedRead = createStoredRawS3Reader();
    const boundedObject = await boundedRead(key, maxPackedBytes);
    expect(
      boundedObject.isErr() &&
        StoredRawBudgetError.is(boundedObject.error.cause),
    ).toBe(true);
    const readWithRoom = createStoredRawCliReader(readAdmittedCaseLawPayload, {
      reads: "paged",
      maxPackedBytes: envelope.byteLength,
      readTombstones,
    });
    expect(await readWithRoom(address, owner)).toEqual(envelope);
  } finally {
    store.stop();
  }
});
