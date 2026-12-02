import { expect, test } from "bun:test";

import { envBase } from "@/api/env-base";
import { writeS3ObjectWithRetry } from "@/api/lib/s3";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

import { readExistingFileMetadata } from "./existing-object";

test("stored-file metadata reports the byte digest with or without an S3 checksum", async () => {
  const store = startFakeS3();
  const signal = AbortSignal.timeout(10_000);
  const key = "stored-files/agreement.docx";
  const body = "abc";
  const sha256 =
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  try {
    store.put(envBase.S3_BUCKET, key, body);
    expect((await readExistingFileMetadata(key, signal)).unwrap()).toEqual({
      sha256,
      sizeBytes: 3,
    });
    expect(store.requests.map(({ method }) => method)).toEqual(["HEAD", "GET"]);
    store.failNext({ method: "GET", status: 404, code: "NoSuchKey", key });
    expect((await readExistingFileMetadata(key, signal)).unwrap()).toBeNull();

    await writeS3ObjectWithRetry(
      {
        checksumAlgorithm: "SHA256",
        data: body,
        key,
        signal,
      },
      { type: "fixture" },
    );
    const requestCount = store.requests.length;
    expect((await readExistingFileMetadata(key, signal)).unwrap()).toEqual({
      sha256,
      sizeBytes: 3,
    });
    expect(
      store.requests.slice(requestCount).map(({ method }) => method),
    ).toEqual(["HEAD"]);

    expect(
      (await readExistingFileMetadata(`${key}/missing`, signal)).unwrap(),
    ).toBeNull();
  } finally {
    store.stop();
  }
});
