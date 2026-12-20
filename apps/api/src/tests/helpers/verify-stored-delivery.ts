import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import {
  type OwnedDeliveryFile,
  ownedDeliveryFileFromUrl,
} from "@/api/lib/file-delivery/grant";
import { readS3ArrayBuffer } from "@/api/lib/s3";

export type StoredDelivery = Pick<
  OwnedDeliveryFile,
  "organizationId" | "userId" | "fileName" | "contentType"
> & {
  source: Omit<
    Extract<OwnedDeliveryFile["source"], { type: "stored" }>,
    "key"
  > & { keyPrefix: string };
};

// The grant and object key are generated per request. Follow the returned
// link to check its ownership and bytes instead of masking dynamic fields.
export const verifyStoredDelivery = async (
  value: unknown,
  delivery: StoredDelivery,
) => {
  const response = v.parse(fileDeliverySchema, value);
  const grant = (
    await ownedDeliveryFileFromUrl(response.downloadUrl, delivery)
  ).unwrap();
  ok(grant?.source.type === "stored");
  const { key } = grant.source;
  const { keyPrefix, ...source } = delivery.source;
  ok(key.startsWith(keyPrefix));
  const bytes = new Uint8Array(await readS3ArrayBuffer(key));
  const metadata = {
    fileName: delivery.fileName,
    contentType: delivery.contentType,
    sizeBytes: bytes.length,
    sha256: sha256Hex(bytes),
  };
  deepStrictEqual(grant, {
    ...delivery,
    source: { ...source, key },
    ...metadata,
  });
  deepStrictEqual(response, {
    ...metadata,
    text: { status: "not_requested" },
    downloadUrl: response.downloadUrl,
    expiresAt: response.expiresAt,
  });
};
