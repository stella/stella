import { envBase } from "@/api/env-base";
import type { FileKey } from "@/api/lib/file-key";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { mintScannedFile } from "@/api/lib/file-scan/scanned-file";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { readS3BytesBounded, readS3ObjectBounded } from "@/api/lib/s3";
import type { S3SigningScope } from "@/api/lib/s3-presign";
import { readTenantS3ArrayBuffer } from "@/api/lib/s3-presign";

type StoredFileIdentity = {
  key: FileKey;
  mimeType: string;
  fileName?: string;
};

type ReadStoredFileInput = StoredFileIdentity & {
  signal?: AbortSignal;
  maxBytes?: number;
  /**
   * This read is not confined to a tenant: one that must be goes through
   * {@link readTenantStoredFile}.
   */
  scope?: never;
};

export type ReadTenantStoredFileInput = StoredFileIdentity & {
  /** The organization and workspace the key must lie in. */
  scope: S3SigningScope;
  signal: AbortSignal;
  maxBytes?: number;
};

const readBytes = async (input: ReadStoredFileInput): Promise<ArrayBuffer> => {
  let bytes: Uint8Array;
  if (input.signal === undefined) {
    bytes = await readS3BytesBounded({
      key: input.key,
      maxBytes: input.maxBytes ?? FILE_SIZE_LIMIT_BYTES.document,
    });
  } else {
    bytes = await readS3ObjectBounded({
      bucket: envBase.S3_BUCKET,
      key: input.key,
      maxBytes: input.maxBytes ?? FILE_SIZE_LIMIT_BYTES.document,
      signal: input.signal,
    });
  }
  // The read is the only holder of `bytes`, so an exact-fit buffer is
  // handed on as-is rather than copied a second time.
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
};

const storedScannedFile = (
  { fileName, key, mimeType }: StoredFileIdentity,
  bytes: ArrayBuffer,
): ScannedFile =>
  mintScannedFile({
    bytes,
    fileName: fileName ?? key,
    mimeType,
    source: { type: "stored", key },
  });

/**
 * Reads a file key from the documents bucket as a `ScannedFile`. Objects reach
 * a file key only after a scan or as server-built derivatives of one, so the
 * bytes this function reads itself need no second scan.
 */
export const readStoredFile = async (
  input: ReadStoredFileInput,
): Promise<ScannedFile> => storedScannedFile(input, await readBytes(input));

/**
 * {@link readStoredFile} through a session confined to one organization or
 * workspace: the store itself refuses a key outside `scope`.
 */
export const readTenantStoredFile = async ({
  maxBytes,
  scope,
  signal,
  ...file
}: ReadTenantStoredFileInput): Promise<ScannedFile> =>
  storedScannedFile(
    file,
    await readTenantS3ArrayBuffer({
      key: file.key,
      scope,
      signal,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }),
  );
