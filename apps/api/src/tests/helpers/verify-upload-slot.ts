import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";
import { sha256HexToBase64 } from "@stll/sha256";
import { sha256Hex } from "@stll/sha256/bun";

import { TEMP_UPLOAD_TAGGING } from "@/api/lib/s3";
import { PRESIGN_URL_EXPIRY_SECONDS } from "@/api/lib/uploads/runtime";

export type ExpectedUploadSlot = {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  /** What the store holds where the server looks for this upload. */
  readStored: (uploadId: string) => Uint8Array | undefined;
};

const slotSchema = v.strictObject({
  uploadId: v.pipe(v.string(), v.uuid()),
  url: v.pipe(v.string(), v.url()),
  headers: v.record(v.string(), v.string()),
  expiresAt: v.pipe(v.string(), v.isoTimestamp()),
});

const UPLOAD_TIMEOUT_MS = 10_000;

/**
 * The address is signed and dated per request. Use it as a client would, so
 * the check is where the file arrives, not what the address looks like.
 */
export const verifyUploadSlot = async (
  value: unknown,
  { bytes, contentType, readStored }: ExpectedUploadSlot,
) => {
  const { uploadId, url, headers, expiresAt } = v.parse(slotSchema, value);
  deepStrictEqual(headers, {
    "content-type": contentType,
    "content-length": String(bytes.byteLength),
    "x-amz-checksum-sha256": sha256HexToBase64(sha256Hex(bytes)),
    "x-amz-sdk-checksum-algorithm": "SHA256",
    "x-amz-tagging": TEMP_UPLOAD_TAGGING,
  });
  const signed = new URL(url).searchParams;
  deepStrictEqual(
    signed.get("X-Amz-SignedHeaders")?.split(";").toSorted(),
    [...Object.keys(headers), "host"].toSorted(),
    "the address must bind every header",
  );
  deepStrictEqual(
    signed.get("X-Amz-Expires"),
    String(PRESIGN_URL_EXPIRY_SECONDS),
  );
  const remainingMs = Date.parse(expiresAt) - Date.now();
  ok(remainingMs > 0 && remainingMs <= PRESIGN_URL_EXPIRY_SECONDS * 1000);
  deepStrictEqual(readStored(uploadId), undefined, "the slot is not empty");
  const response = await fetchWithTimeout(url, {
    method: "PUT",
    headers,
    body: bytes,
    timeout: { type: "total", ms: UPLOAD_TIMEOUT_MS },
  });
  ok(response.ok, "the slot refused the file it was reserved for");
  deepStrictEqual(readStored(uploadId), bytes);
};
