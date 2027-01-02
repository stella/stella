import { Result } from "better-result";
import { expect, test } from "bun:test";

import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { envBase } from "@/api/env-base";
import { isStoredPayloadMismatch } from "@/api/lib/case-law/checked-payload-reader";
import { CaseLawPayloadDeniedError } from "@/api/lib/case-law/payload-denied-error";
import {
  classifyCorpusReadFailure,
  readCorpusPayloadOrFallback,
} from "@/api/lib/legal-search/corpus-storage";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

import {
  bindAdmittedCaseLawEnvelopeObjects,
  caseLawPayloadCacheKey,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
  sourceFingerprintFromStoredRaw,
} from "./payload-read-admission";

test("malformed UTF-8 cannot authorize an envelope object read", async () => {
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: "4 As 52/2022",
    generation: "1",
    redactedAt: null,
    textWithdrawnAt: null,
  });
  let reads = 0;
  const read = bindAdmittedCaseLawEnvelopeObjects({
    owner,
    envelope: Uint8Array.of(0xff),
    read: async () => {
      reads += 1;
      return await Promise.resolve(Result.ok(null));
    },
  });

  expect(await read("case-law/raw/object")).toMatchObject({
    error: {
      message: "Stored raw envelope is not valid UTF-8",
      permanent: true,
    },
  });
  expect(reads).toBe(0);
});

const storedFile = new TextEncoder().encode("The stored file of a decision.");
const storedFileKey = `case-law/raw/source/documents/row/files/${sha256Hex(storedFile)}`;
const storedEnvelope = new TextEncoder().encode(
  encodeSourceRawEnvelope(
    { listing: "{}" },
    {
      document: {
        location: storedFileKey,
        sha256: sha256Hex(storedFile),
        byteLength: storedFile.byteLength,
        contentType: "application/pdf",
      },
    },
  ),
);
const storedEnvelopeKey = `case-law/raw/source/documents/row/payloads/${sha256Hex(storedEnvelope)}`;

const fingerprintOf = async (damagedKey: string | null, bytes: Uint8Array) => {
  const fake = startFakeS3();
  try {
    fake.put(envBase.S3_BUCKET, storedFileKey, storedFile);
    fake.put(envBase.S3_BUCKET, storedEnvelopeKey, storedEnvelope);
    if (damagedKey !== null) {
      fake.put(envBase.S3_BUCKET, damagedKey, bytes);
    }
    const fingerprint = await sourceFingerprintFromStoredRaw(
      storedEnvelopeKey,
      caseLawPayloadOwnerFromRow({
        decisionId: "4 As 52/2022",
        generation: "1",
        redactedAt: null,
        textWithdrawnAt: null,
      }),
    );
    return { fingerprint, reads: fake.requests.map(({ key }) => key) };
  } finally {
    fake.stop();
  }
};

test("an intact stored payload is fingerprinted with one read of each object", async () => {
  const { fingerprint, reads } = await fingerprintOf(null, storedFile);
  expect(fingerprint.isOk()).toBe(true);
  expect(reads).toEqual([storedEnvelopeKey, storedFileKey]);
});

test.each(DAMAGED_PAYLOADS)(
  "a stored payload or file $form has no fingerprint and is named",
  async ({ damage }) => {
    for (const [key, intact] of [
      [storedEnvelopeKey, storedEnvelope],
      [storedFileKey, storedFile],
    ] as const) {
      const { fingerprint } = await fingerprintOf(key, damage(intact));
      expect(fingerprint).toMatchObject({
        error: { key, message: expect.stringContaining(key), permanent: true },
      });
      expect(
        fingerprint.isErr() && isStoredPayloadMismatch(fingerprint.error),
      ).toBe(true);
    }
  },
);

test("a denied owner cannot fall back to a retained Postgres copy", async () => {
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: "4 As 52/2022",
    generation: "1",
    redactedAt: new Date(0),
    textWithdrawnAt: null,
  });
  let fallbackReads = 0;
  const options = {
    documentId: owner.decisionId,
    key: "case-law/text/fixture",
    step: "payloadAdmission.test",
    read: async () =>
      await readAdmittedCaseLawPayload(owner, async () => "stored copy"),
    fallback: () => {
      fallbackReads += 1;
      return "Postgres copy";
    },
  };
  expect(
    await readCorpusPayloadOrFallback({ ...options, whenUnserved: "absent" }),
  ).toBeNull();
  const error = await rejectionOf(readCorpusPayloadOrFallback(options));
  expect(classifyCorpusReadFailure(error).kind).toBe("unserved");
  expect(fallbackReads).toBe(0);
});

test("the owner fence denies a legacy address without denying its other owner", async () => {
  const location = "case-law/raw/court-appeals/7966cfcd";
  const openingRow = {
    decisionId: "4 As 52/2022",
    generation: "1",
    redactedAt: null,
    textWithdrawnAt: null,
  };
  const withdrawn = caseLawPayloadOwnerFromRow(openingRow);
  const retained = caseLawPayloadOwnerFromRow({
    decisionId: "4 As 53/2022",
    generation: "1",
    redactedAt: null,
    textWithdrawnAt: null,
  });
  let reads = 0;
  const read = async () => {
    reads += 1;
    return await Promise.resolve(location);
  };
  expect(await readAdmittedCaseLawPayload(withdrawn, read)).toBe(location);
  const erased = caseLawPayloadOwnerFromRow({
    ...openingRow,
    redactedAt: new Date(0),
  });
  expect(
    await rejectionOf(readAdmittedCaseLawPayload(erased, read)),
  ).toBeInstanceOf(CaseLawPayloadDeniedError);
  expect(reads).toBe(1);
  expect(await readAdmittedCaseLawPayload(retained, read)).toBe(location);
  const republished = caseLawPayloadOwnerFromRow({
    ...openingRow,
    generation: "2",
  });
  expect(caseLawPayloadCacheKey({ ...republished, location })).not.toBe(
    caseLawPayloadCacheKey({ ...withdrawn, location }),
  );
  expect(await readAdmittedCaseLawPayload(republished, read)).toBe(location);
});
