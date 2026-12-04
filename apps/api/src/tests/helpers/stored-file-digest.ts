import { panic } from "better-result";
import { expect } from "bun:test";

import { sha256Hex } from "@stll/sha256/bun";

import { envBase } from "@/api/env-base";
import { readExistingFileMetadata } from "@/api/lib/files/existing-object";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";

/**
 * States that a stored file's download metadata comes from the object's head
 * alone: its write recorded the SHA-256 of the bytes the store holds, so the
 * reader opens no body.
 */
export const expectDigestFromHead = async (
  store: FakeS3,
  key: string,
): Promise<void> => {
  const bytes =
    store.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes ??
    panic(`No stored object under ${key}`);
  const before = store.requests.length;
  const metadata = await readExistingFileMetadata(
    key,
    AbortSignal.timeout(10_000),
  );
  expect(metadata.unwrap()).toEqual({
    sha256: sha256Hex(bytes),
    sizeBytes: bytes.byteLength,
  });
  expect(store.requests.slice(before).map(({ method }) => method)).toEqual([
    "HEAD",
  ]);
};
