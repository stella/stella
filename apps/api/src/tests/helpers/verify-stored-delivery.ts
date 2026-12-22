import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import {
  type OwnedDeliveryFile,
  ownedDeliveryFileFromUrl,
} from "@/api/lib/file-delivery/grant";
import { fileDeliveryOutputAliases } from "@/api/lib/file-delivery/output-aliases";
import { readS3ArrayBuffer } from "@/api/lib/s3";
import type { FillDiagnostics } from "@/api/lib/templates/template-fill-completion";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";

type DeliveryMetadata = Pick<
  OwnedDeliveryFile,
  "organizationId" | "userId" | "fileName" | "contentType"
>;

type DeliveryExpectation = DeliveryMetadata &
  (
    | {
        diagnostics: FillDiagnostics;
      }
    | {
        source: Omit<
          Extract<OwnedDeliveryFile["source"], { type: "stored" }>,
          "key"
        > & { keyPrefix: string };
        /** What the answer says beside a download it nests and repeats. */
        beside?: Record<string, unknown>;
      }
  );

export type StoredDelivery = {
  metadata: DeliveryExpectation;
  readContents: (bytes: Uint8Array) => Promise<unknown>;
  expectedContents: unknown;
};

// The grant and object key are generated per request. Follow the returned
// link to check its ownership and bytes instead of masking dynamic fields.
export const verifyStoredDelivery = async (
  value: unknown,
  { metadata: delivery, readContents, expectedContents }: StoredDelivery,
) => {
  const wrapped = "diagnostics" in delivery;
  const beside = "beside" in delivery ? delivery.beside : undefined;
  const response =
    wrapped || beside
      ? v.parse(v.looseObject({ download: fileDeliverySchema }), value).download
      : v.parse(fileDeliverySchema, value);
  if (wrapped) {
    deepStrictEqual(value, {
      download: response,
      diagnostics: delivery.diagnostics,
    });
  }
  if (beside) {
    deepStrictEqual(value, {
      download: response,
      ...fileDeliveryOutputAliases.flatDownload.project(response),
      ...beside,
    });
  }
  const grant = (
    await ownedDeliveryFileFromUrl(response.downloadUrl, delivery)
  ).unwrap();
  ok(grant);
  let key: string;
  let source: OwnedDeliveryFile["source"];
  if (wrapped) {
    ok(grant.source.type === "temporary");
    source = { type: "temporary", uploadId: grant.source.uploadId };
    key = fileComparisonObjectKey({
      organizationId: toSafeId<"organization">(delivery.organizationId),
      uploadId: toSafeId<"fileComparisonUpload">(source.uploadId),
    });
  } else {
    ok(grant.source.type === "stored");
    key = grant.source.key;
    const { keyPrefix, ...stored } = delivery.source;
    ok(key.startsWith(keyPrefix));
    source = { ...stored, key };
  }
  const bytes = new Uint8Array(await readS3ArrayBuffer(key));
  const metadata = {
    fileName: delivery.fileName,
    contentType: delivery.contentType,
    sizeBytes: bytes.length,
    sha256: sha256Hex(bytes),
  };
  deepStrictEqual(grant, {
    organizationId: delivery.organizationId,
    userId: delivery.userId,
    source,
    ...metadata,
  });
  deepStrictEqual(response, {
    ...metadata,
    text: { status: "not_requested" },
    downloadUrl: response.downloadUrl,
    expiresAt: response.expiresAt,
  });
  deepStrictEqual(
    await readContents(bytes),
    expectedContents,
    "download link delivered unexpected contents",
  );
};
