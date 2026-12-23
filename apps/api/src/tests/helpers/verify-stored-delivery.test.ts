import { test } from "bun:test";
import { rejects } from "node:assert";

import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import { deliverFile } from "@/api/lib/file-delivery/delivery";

import { startFakeS3 } from "./fake-s3";
import { verifyStoredDelivery } from "./verify-stored-delivery";

test("a valid delivery link cannot hide replacement of the stored bytes", async () => {
  const store = startFakeS3();
  try {
    const owner = {
      organizationId: "org",
      userId: "user",
      rights: {
        permissions: { workspace: ["read" as const] },
        featureId: null,
        scopes: ["stella:read"] as const,
      },
    };
    const source = {
      type: "stored" as const,
      keyspace: "exports" as const,
      workspaceId: null,
      requiredWorkspaceIds: [],
    };
    const metadata = {
      contentType: PLAIN_TEXT_MIME_TYPE,
      fileName: "note.txt",
    };
    const keyPrefix = "exports/org/";
    const key = `${keyPrefix}note.txt`;
    const bytes = new Uint8Array([65]);
    store.put(envBase.S3_BUCKET, key, bytes);
    const response = (
      await deliverFile({
        ...metadata,
        bytes,
        downloadUrl: "https://storage.example.test/note.txt",
        expiresAt: Temporal.Now.instant().add({ minutes: 5 }).toString(),
        owner: { ...owner, source: { ...source, key } },
      })
    ).unwrap();
    const expected = {
      metadata: { ...owner, ...metadata, source: { ...source, keyPrefix } },
      readContents: async (contents: Uint8Array) =>
        new TextDecoder().decode(contents),
      expectedContents: "A",
    };
    await verifyStoredDelivery(response, expected);
    const nested = {
      download: response,
      downloadUrl: response.downloadUrl,
      expiresAt: response.expiresAt,
      fileName: response.fileName,
      format: "text",
    };
    const besideDownload = { format: "text" };
    await verifyStoredDelivery(nested, { ...expected, besideDownload });
    await rejects(
      verifyStoredDelivery(
        { ...nested, undeclared: true },
        { ...expected, besideDownload },
      ),
      /undeclared/u,
    );
    store.put(envBase.S3_BUCKET, key, new Uint8Array([66]));
    await rejects(verifyStoredDelivery(response, expected), /sha256/u);
  } finally {
    store.stop();
  }
});
