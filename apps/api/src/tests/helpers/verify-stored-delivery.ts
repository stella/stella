import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import {
  type OwnedDeliveryFile,
  ownedDeliveryFileFromUrl,
} from "@/api/lib/file-delivery/grant";
import { readS3ArrayBuffer } from "@/api/lib/s3";
import type { FillDiagnostics } from "@/api/lib/templates/template-fill-completion";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";

type DeliveryMetadata = Pick<
  OwnedDeliveryFile,
  "organizationId" | "userId" | "rights" | "fileName" | "contentType"
>;

type DeliveryExpectation = DeliveryMetadata &
  (
    | {
        diagnostics: FillDiagnostics;
      }
    | {
        /** The one result of a comparison, without its file name, its link
         *  and the generated block ids of its changes. */
        comparison: Record<string, unknown>;
        workspaceId: string;
      }
    | {
        source: Omit<
          Extract<OwnedDeliveryFile["source"], { type: "stored" }>,
          "key"
        > & { keyPrefix: string };
      }
  );

export type StoredDelivery = {
  metadata: DeliveryExpectation;
  readContents: (bytes: Uint8Array) => Promise<unknown>;
  expectedContents: unknown;
  /**
   * Set for a response that nests the delivery under `download`, repeats its
   * link, expiry and file name beside it, and adds these fields of its own.
   */
  besideDownload?: Record<string, unknown>;
};

const comparedSchema = v.strictObject({
  results: v.strictTuple([
    v.looseObject({
      download: fileDeliverySchema,
      changes: v.array(
        v.looseObject({
          baseBlockId: v.pipe(v.string(), v.nonEmpty()),
          targetBlockId: v.pipe(v.string(), v.nonEmpty()),
        }),
      ),
    }),
  ]),
});

/** The delivery inside a comparison's answer, once the rest of it is as expected. */
const comparedDelivery = (
  value: unknown,
  { comparison, fileName }: { comparison: object; fileName: string },
) => {
  const { download, changes, ...result } = v.parse(comparedSchema, value)
    .results[0];
  deepStrictEqual(
    {
      ...result,
      changes: changes.map(
        ({ baseBlockId: _base, targetBlockId: _target, ...change }) => change,
      ),
    },
    { ...comparison, fileName },
  );
  return download;
};

const deliveryIn = (value: unknown, nested: boolean) =>
  nested
    ? v.parse(v.looseObject({ download: fileDeliverySchema }), value).download
    : v.parse(fileDeliverySchema, value);

// The grant and object key are generated per request. Follow the returned
// link to check its ownership and bytes instead of masking dynamic fields.
export const verifyStoredDelivery = async (
  value: unknown,
  {
    metadata: delivery,
    readContents,
    expectedContents,
    besideDownload,
  }: StoredDelivery,
) => {
  const wrapped = "diagnostics" in delivery;
  ok(
    !wrapped || besideDownload === undefined,
    "a delivery has diagnostics or declared fields, not both",
  );
  const nested = wrapped || besideDownload !== undefined;
  const response =
    "comparison" in delivery
      ? comparedDelivery(value, delivery)
      : deliveryIn(value, nested);
  if (wrapped) {
    deepStrictEqual(value, {
      download: response,
      diagnostics: delivery.diagnostics,
    });
  } else if (besideDownload !== undefined) {
    deepStrictEqual(value, {
      ...besideDownload,
      download: response,
      downloadUrl: response.downloadUrl,
      expiresAt: response.expiresAt,
      fileName: response.fileName,
    });
  }
  const grant = (
    await ownedDeliveryFileFromUrl(response.downloadUrl, delivery)
  ).unwrap();
  ok(grant);
  let key: string;
  let source: OwnedDeliveryFile["source"];
  if (wrapped || "comparison" in delivery) {
    ok(grant.source.type === "temporary");
    source = {
      type: "temporary",
      uploadId: grant.source.uploadId,
      // A comparison's file belongs to the matter of its documents.
      ...("comparison" in delivery
        ? { workspaceId: delivery.workspaceId }
        : {}),
    };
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
    rights: delivery.rights,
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
