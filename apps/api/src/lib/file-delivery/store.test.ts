import { expect, mock, test } from "bun:test";

import { sha256Base64, sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  FileDeliveryDigestMismatchError,
  storeFileDelivery,
  type StoreFileDeliveryDependencies,
  type StoreFileDeliveryOptions,
} from "@/api/lib/file-delivery/store";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const bytes = new TextEncoder().encode("annual report");

const setup = () => {
  const inserted: unknown[] = [];
  const scopedDb: ScopedDb = async (callback) =>
    await callback(
      transactionDouble({
        insert: () => ({
          values: async (row: unknown) => {
            inserted.push(row);
          },
        }),
      }),
    );
  const putObject = mock<StoreFileDeliveryDependencies["putObject"]>(
    async () => undefined,
  );
  const dependencies: StoreFileDeliveryDependencies = {
    putObject,
    presignDownloadUrl: async () =>
      "https://storage.example.test/object?X-Amz-Date=20991231T000000Z&X-Amz-Expires=900",
  };
  const options: StoreFileDeliveryOptions = {
    bytes,
    contentType: "application/pdf",
    fileName: "annual-report.pdf",
    kind: "redline",
    organizationId: mintAuthProviderId<"organization">(),
    readSessionAuthority: async () => null,
    rights: {
      permissions: { workspace: ["read"] },
      featureId: null,
      scopes: ["stella:read"],
    },
    scopedDb,
    signal: AbortSignal.any([]),
    source: { kind: "background", reason: "MCP credential request" },
    userId: mintAuthProviderId<"user">(),
  };
  return { dependencies, inserted, options, putObject };
};

test("asks the store to verify the bytes it keeps against their SHA-256", async () => {
  const { dependencies, options, putObject } = setup();
  const stored = await storeFileDelivery(
    { ...options, expectedSha256: sha256Hex(bytes) },
    dependencies,
  );
  expect(stored.isOk()).toBe(true);
  expect(putObject.mock.calls.at(0)?.at(0)?.digest).toEqual({
    sha256Base64: sha256Base64(bytes),
  });
  expect(stored.isOk() && stored.value.delivery.sha256).toBe(sha256Hex(bytes));
});

test("refuses bytes that differ from the producer's digest before storing", async () => {
  const { dependencies, inserted, options, putObject } = setup();
  const stored = await storeFileDelivery(
    { ...options, expectedSha256: sha256Hex("another file") },
    dependencies,
  );
  expect(stored.isErr() && stored.error.cause).toBeInstanceOf(
    FileDeliveryDigestMismatchError,
  );
  expect(inserted).toEqual([]);
  expect(putObject).not.toHaveBeenCalled();
});
