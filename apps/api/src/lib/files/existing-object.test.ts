import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { envBase } from "@/api/env-base";
import { writeScannedObject } from "@/api/lib/file-scan/stored-object";
import { logger } from "@/api/lib/observability/logger";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { expectDigestFromHead } from "@/api/tests/helpers/stored-file-digest";

import {
  fullObjectSha256Hex,
  readExistingFileMetadata,
} from "./existing-object";

const ABC_SHA256 =
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

const store = startFakeS3();
afterEach(() => {
  store.requests.length = 0;
});
afterAll(() => {
  store.stop();
});

test("a stored file written with its digest is described from its head alone", async () => {
  const key = "stored-files/written.docx";
  await writeScannedObject(
    { file: testDocxFile(new TextEncoder().encode("abc")), key },
    { type: "fixture" },
  );
  await expectDigestFromHead(store, key);
});

test("a stored file without a digest is hashed once per request and never rewritten", async () => {
  const key = "stored-files/legacy.docx";
  store.put(envBase.S3_BUCKET, key, "abc");
  const warnings = spyOn(logger, "warn").mockImplementation(() => {});
  const readOnce = async () => {
    const before = store.requests.length;
    expect(
      (
        await readExistingFileMetadata(key, AbortSignal.timeout(10_000))
      ).unwrap(),
    ).toEqual({ sha256: ABC_SHA256, sizeBytes: 3 });
    expect(store.requests.slice(before).map(({ method }) => method)).toEqual([
      "HEAD",
      "GET",
    ]);
  };
  try {
    await readOnce();
    await readOnce();
    expect(store.objects.get(`${envBase.S3_BUCKET}/${key}`)?.bytes).toEqual(
      new TextEncoder().encode("abc"),
    );
    expect(warnings.mock.calls).toEqual([
      ["stored_file.digest_missing", { checksumType: "none" }],
      ["stored_file.digest_missing", { checksumType: "none" }],
    ]);
  } finally {
    warnings.mockRestore();
  }
});

test("a stored file gone before or during the read is reported missing", async () => {
  const key = "stored-files/vanishing.docx";
  expect(
    (await readExistingFileMetadata(key, AbortSignal.timeout(10_000))).unwrap(),
  ).toBeNull();
  store.put(envBase.S3_BUCKET, key, "abc");
  store.failNext({ method: "GET", status: 404, code: "NoSuchKey", key });
  const warnings = spyOn(logger, "warn").mockImplementation(() => {});
  try {
    expect(
      (
        await readExistingFileMetadata(key, AbortSignal.timeout(10_000))
      ).unwrap(),
    ).toBeNull();
  } finally {
    warnings.mockRestore();
  }
});

test("only a whole-object checksum states the digest", () => {
  const checksumSHA256 = Buffer.from(ABC_SHA256, "hex").toString("base64");
  const singlePartEtag = '"900150983cd24fb0d6963f7d28e17f72"';
  expect(
    fullObjectSha256Hex({ checksumSHA256, checksumType: "FULL_OBJECT" }),
  ).toBe(ABC_SHA256);
  expect(
    fullObjectSha256Hex({ checksumSHA256, checksumType: "COMPOSITE" }),
  ).toBeNull();
  // A store that omits the type: trusted only for a single-part upload.
  expect(fullObjectSha256Hex({ checksumSHA256, etag: singlePartEtag })).toBe(
    ABC_SHA256,
  );
  expect(
    fullObjectSha256Hex({
      checksumSHA256,
      etag: '"900150983cd24fb0d6963f7d28e17f72-3"',
    }),
  ).toBeNull();
  expect(fullObjectSha256Hex({ checksumSHA256 })).toBeNull();
  expect(
    fullObjectSha256Hex({
      checksumSHA256: `${checksumSHA256}-3`,
      etag: singlePartEtag,
    }),
  ).toBeNull();
  expect(
    fullObjectSha256Hex({
      checksumSHA256: Buffer.alloc(16).toString("base64"),
      checksumType: "FULL_OBJECT",
    }),
  ).toBeNull();
  expect(
    fullObjectSha256Hex({ checksumSHA256: null, checksumType: "FULL_OBJECT" }),
  ).toBeNull();
});
