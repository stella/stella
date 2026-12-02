import { expect, test } from "bun:test";

import { deliverFile } from "@/api/lib/file-delivery/delivery";
import {
  ownedDeliveryFileFromUrl,
  redeemFileDeliveryLink,
} from "@/api/lib/file-delivery/grant";

test("an expiring stella link describes its bytes and identifies storage only to its owner", async () => {
  const signedUrl =
    "https://storage.example.test/object?X-Amz-Date=20261202T090000Z&X-Amz-Expires=60";
  const owner = { organizationId: "org", userId: "user" };
  const download = await deliverFile({
    bytes: new Uint8Array([97, 98, 99]),
    contentType: "text/plain",
    fileName: "example.txt",
    downloadUrl: signedUrl,
    expiresAt: "2026-12-02T09:05:00.000Z",
    source_url: "https://publisher.example.test/example.txt",
    owner: {
      ...owner,
      source: {
        type: "temporary",
        uploadId: "00000000-0000-4000-8000-000000000001",
      },
    },
  });
  expect(download).toMatchObject({
    fileName: "example.txt",
    sizeBytes: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    expiresAt: "2026-12-02T09:01:00.000Z",
    source_url: "https://publisher.example.test/example.txt",
    text: { status: "not_requested" },
  });
  expect(download).not.toHaveProperty("sourceUrl");
  const grant = new URL(download.downloadUrl).pathname.split("/").at(-1) ?? "";
  const expiry = Date.parse(download.expiresAt);
  expect(redeemFileDeliveryLink(grant, expiry - 1)).toBe(signedUrl);
  expect(redeemFileDeliveryLink(grant, expiry)).toBeNull();
  expect(
    ownedDeliveryFileFromUrl(download.downloadUrl, owner, expiry - 1),
  ).toMatchObject({ ...owner, fileName: download.fileName });
  expect(
    ownedDeliveryFileFromUrl(
      download.downloadUrl,
      { ...owner, userId: "other" },
      expiry - 1,
    ),
  ).toBeNull();
  expect(
    ownedDeliveryFileFromUrl(
      download.downloadUrl,
      { ...owner, organizationId: "other" },
      expiry - 1,
    ),
  ).toBeNull();
});
