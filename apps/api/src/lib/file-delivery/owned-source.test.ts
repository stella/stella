import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db-types";
import { fileComparisonUploads } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import {
  FileDeliverySourceTooLarge,
  FileDeliverySourceUnavailable,
  readOwnedFileDelivery,
} from "@/api/lib/file-delivery/owned-source";
import { sanitizeFilenamePreservingExtension } from "@/api/lib/sanitize-filename";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const NOW = Temporal.Instant.from("2026-12-02T09:00:00Z");
const BYTES = new TextEncoder().encode("abc");
const FILE_NAME = sanitizeFilenamePreservingExtension("artifact.txt");

let database: TestDatabase;
let store: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  store = startFakeS3();
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  store.stop();
  await releaseTestDb();
});

type StoredDelivery = typeof fileComparisonUploads.$inferInsert;

/** A file delivered to user A1 in matter A1, whose stored row `changes` may alter. */
const delivered = async (changes: Partial<StoredDelivery> = {}) => {
  const uploadId = createSafeId<"fileComparisonUpload">();
  await database.insert(fileComparisonUploads).values({
    id: uploadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    kind: "delivery",
    declaredName: FILE_NAME,
    declaredSize: BYTES.byteLength,
    status: "ready",
    expiresAt: new Date(NOW.add({ minutes: 1 }).epochMilliseconds),
    ...changes,
  });
  const key = fileComparisonObjectKey({ organizationId: ids.orgA, uploadId });
  store.put(envBase.S3_BUCKET, key, "abc");
  const { downloadUrl } = (
    await deliverFile({
      bytes: BYTES,
      contentType: "text/plain",
      fileName: FILE_NAME,
      downloadUrl: "https://storage.example.test/file",
      expiresAt: "2099-01-01T00:00:00.000Z",
      owner: {
        organizationId: ids.orgA,
        userId: ids.userA1,
        source: { type: "temporary", uploadId, workspaceId: ids.wsA1 },
      },
    })
  ).unwrap();
  return { key, url: downloadUrl };
};

const safeDbOf = (userId: SafeId<"user">) =>
  asTestRaw<SafeDb>(createSafeDb(database, [ids.wsA1], ids.orgA, userId));

type ReadOptions = Partial<Parameters<typeof readOwnedFileDelivery>[0]> & {
  url: string;
};

/** What the read answers, and which storage calls it made. */
const read = async (options: ReadOptions) => {
  const before = store.requests.length;
  const answer = await readOwnedFileDelivery({
    accessibleWorkspaceIds: new Set([ids.wsA1]),
    now: () => NOW.epochMilliseconds,
    organizationId: ids.orgA,
    safeDb: safeDbOf(ids.userA1),
    signal: AbortSignal.timeout(10_000),
    userId: ids.userA1,
    ...options,
  });
  return {
    answer,
    storageCalls: store.requests.slice(before).map(({ method }) => method),
  };
};

/** The read is refused as unavailable before storage is asked. */
const refused = async (options: ReadOptions) => {
  const { answer, storageCalls } = await read(options);
  expect(answer.isErr() && FileDeliverySourceUnavailable.is(answer.error)).toBe(
    true,
  );
  expect(storageCalls).toEqual([]);
};

describe("a delivered file", () => {
  test("is read by the person it was delivered to while they can open its matter", async () => {
    const { url } = await delivered();
    const { answer, storageCalls } = await read({ url });
    expect(answer.unwrap()).toEqual({
      bytes: BYTES.buffer,
      contentType: "text/plain",
      fileName: FILE_NAME,
    });
    expect(storageCalls).toEqual(["HEAD", "GET"]);

    await refused({
      url,
      userId: ids.userA2,
      safeDb: safeDbOf(ids.userA2),
    });
    await refused({ url, accessibleWorkspaceIds: new Set() });
  });

  test.each([
    ["has expired", { expiresAt: new Date(NOW.epochMilliseconds) }],
    ["is not ready", { status: "pending" }],
    ["is an input", { kind: "input", declaredSha256: "e".repeat(64) }],
    ["has another size", { declaredSize: BYTES.byteLength + 1 }],
    ["has another name", { declaredName: "other.txt" }],
    ["is someone else's", { userId: ids.userA2 }],
  ] satisfies [string, Partial<StoredDelivery>][])(
    "is refused when its stored record %s",
    async (_state, changes) => {
      await refused(await delivered(changes));
    },
  );

  test("over the size limit, or replaced in storage, is refused", async () => {
    const { key, url } = await delivered();
    const oversized = await read({ url, maxBytes: 2 });
    expect(
      oversized.answer.isErr() &&
        FileDeliverySourceTooLarge.is(oversized.answer.error),
    ).toBe(true);
    expect(oversized.storageCalls).toEqual([]);

    store.put(envBase.S3_BUCKET, key, "def");
    const { answer } = await read({ url });
    expect(
      answer.isErr() && FileDeliverySourceUnavailable.is(answer.error),
    ).toBe(true);
  });

  test("made from several matters needs access to every one of them", async () => {
    const key = `exports/${ids.orgA}/invoice-reports/${Bun.randomUUIDv7()}.zip`;
    store.put(envBase.S3_BUCKET, key, "abc");
    const { downloadUrl: url } = (
      await deliverFile({
        bytes: BYTES,
        contentType: "application/zip",
        fileName: "invoices.zip",
        downloadUrl: "https://storage.example.test/report",
        expiresAt: "2099-01-01T00:00:00.000Z",
        owner: {
          organizationId: ids.orgA,
          userId: ids.userA1,
          source: {
            type: "stored",
            workspaceId: null,
            requiredWorkspaceIds: [ids.wsA1, ids.wsA2],
            key,
            keyspace: "exports",
          },
        },
      })
    ).unwrap();
    await refused({ url });
    const { answer } = await read({
      url,
      accessibleWorkspaceIds: new Set([ids.wsA1, ids.wsA2]),
    });
    expect(answer.unwrap().bytes).toEqual(BYTES.buffer);
  });
});
