import { expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import {
  FileDeliverySourceTooLarge,
  readOwnedFileDelivery,
} from "@/api/lib/file-delivery/owned-source";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

test("reads only the caller's live delivery directly from scoped storage", async () => {
  const store = startFakeS3();
  try {
    const organizationId = toSafeId<"organization">("org_1");
    const userId = toSafeId<"user">("user_1");
    const uploadId = toSafeId<"fileComparisonUpload">(
      "00000000-0000-4000-8000-000000000001",
    );
    const workspaceId = toSafeId<"workspace">(
      "00000000-0000-4000-8000-000000000002",
    );
    const key = fileComparisonObjectKey({ organizationId, uploadId });
    const bytes = new TextEncoder().encode("abc");
    const fileName = sanitizeFilenamePreservingExtension("artifact.txt");
    const delivery = (
      await deliverFile({
        bytes,
        contentType: "text/plain",
        fileName,
        downloadUrl: "https://storage.example.test/file",
        expiresAt: "2099-01-01T00:00:00.000Z",
        owner: {
          organizationId,
          userId,
          source: { type: "temporary", uploadId, workspaceId },
        },
      })
    ).unwrap();
    const scopedDb: ScopedDb = async (run) =>
      await run(
        transactionDouble({
          query: {
            fileComparisonUploads: {
              findFirst: async () => ({ id: uploadId }),
            },
          },
        }),
      );
    const safeDb = toSafeDbMock(scopedDb);
    const options = {
      accessibleWorkspaceIds: new Set([workspaceId]),
      now: () =>
        Temporal.Instant.from("2026-12-02T09:00:00Z").epochMilliseconds,
      organizationId,
      safeDb,
      signal: AbortSignal.timeout(10_000),
      url: delivery.downloadUrl,
      userId,
    };
    store.put(envBase.S3_BUCKET, key, "abc");
    const refused = await readOwnedFileDelivery({
      ...options,
      userId: toSafeId<"user">("user_2"),
    });
    expect(refused.isErr()).toBe(true);
    const revoked = await readOwnedFileDelivery({
      ...options,
      accessibleWorkspaceIds: new Set(),
    });
    expect(revoked.isErr()).toBe(true);
    const report = (
      await deliverFile({
        bytes,
        contentType: "application/zip",
        fileName: "invoices.zip",
        downloadUrl: "https://storage.example.test/report",
        expiresAt: "2099-01-01T00:00:00.000Z",
        owner: {
          organizationId,
          userId,
          source: {
            type: "stored",
            workspaceId: null,
            requiredWorkspaceIds: [
              workspaceId,
              "00000000-0000-4000-8000-000000000003",
            ],
            key: `exports/${organizationId}/invoice-reports/month.zip`,
            keyspace: "exports",
          },
        },
      })
    ).unwrap();
    const partial = await readOwnedFileDelivery({
      ...options,
      url: report.downloadUrl,
    });
    expect(partial.isErr()).toBe(true);
    const oversized = await readOwnedFileDelivery({ ...options, maxBytes: 2 });
    expect(
      oversized.isErr() && FileDeliverySourceTooLarge.is(oversized.error),
    ).toBe(true);
    expect(store.requests).toEqual([]);

    const saved = (await readOwnedFileDelivery(options)).unwrap();
    expect(saved).toEqual({
      bytes: bytes.buffer,
      contentType: "text/plain",
      fileName,
    });
    expect(store.requests.map(({ method }) => method)).toEqual(["HEAD", "GET"]);

    store.put(envBase.S3_BUCKET, key, "def");
    expect((await readOwnedFileDelivery(options)).isErr()).toBe(true);
  } finally {
    store.stop();
  }
});
