import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Base64, sha256Hex } from "@stll/sha256/bun";

import { fileComparisonUploads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  FileDeliveryCapacityError,
  FileDeliveryDigestMismatchError,
  storeFileDelivery,
  type StoreFileDeliveryOptions,
} from "@/api/lib/file-delivery/store";
import { headObject } from "@/api/lib/s3-presign";
import {
  FILE_COMPARISON_ORGANIZATION_OUTSTANDING_BYTE_LIMIT,
  FILE_COMPARISON_ORGANIZATION_OUTSTANDING_ROW_LIMIT,
  FILE_COMPARISON_OUTSTANDING_BYTE_LIMIT,
  FILE_COMPARISON_OUTSTANDING_ROW_LIMIT,
  FILE_COMPARISON_REDLINE_TTL_SECONDS,
  fileComparisonObjectKey,
} from "@/api/lib/uploads/file-comparison/uploads";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installFileComparisonCapacity } from "@/api/tests/helpers/file-comparison-capacity";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const BYTES = new TextEncoder().encode("annual report");
const FILE_NAME = "annual-report.pdf";
const EXPIRES_AT = new Date("2099-01-01T00:00:00.000Z");

let ids: ReturnType<typeof createTestIds>;
let database: TestDatabase;
let store: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await installFileComparisonCapacity(database);
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  store = startFakeS3();
});

afterEach(() => {
  store.stop();
});

afterAll(async () => {
  await releaseTestDb();
});

const deliver = async (options: Partial<StoreFileDeliveryOptions> = {}) =>
  await storeFileDelivery({
    bytes: BYTES,
    contentType: PDF_MIME_TYPE,
    fileName: FILE_NAME,
    kind: "delivery",
    organizationId: ids.orgA,
    readSessionAuthority: async () => null,
    scopedDb: executeRowsScopedDb(
      createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    signal: AbortSignal.any([]),
    source: { kind: "background", reason: "file delivery test" },
    userId: ids.userA1,
    ...options,
  });

const storedUploads = async () =>
  await database.query.fileComparisonUploads.findMany({
    columns: {
      declaredName: true,
      declaredSize: true,
      id: true,
      kind: true,
      status: true,
      userId: true,
    },
    where: { organizationId: { eq: ids.orgA } },
  });

/** What someone of the firm still has in temporary storage. */
const occupy = async (
  userId: SafeId<"user">,
  { rows, sizeBytes }: { rows: number; sizeBytes: number },
) => {
  // The seed's own files are not counted in.
  await database
    .delete(fileComparisonUploads)
    .where(eq(fileComparisonUploads.organizationId, ids.orgA));
  await database.insert(fileComparisonUploads).values(
    Array.from({ length: rows }, () => ({
      declaredName: FILE_NAME,
      declaredSize: sizeBytes,
      expiresAt: EXPIRES_AT,
      id: createSafeId<"fileComparisonUpload">(),
      kind: "delivery" as const,
      organizationId: ids.orgA,
      status: "ready" as const,
      userId,
    })),
  );
};

test("a delivery is recorded for its person, and storage verifies its bytes", async () => {
  await database
    .delete(fileComparisonUploads)
    .where(eq(fileComparisonUploads.organizationId, ids.orgA));

  const { delivery, uploadId } = (
    await deliver({ expectedSha256: sha256Hex(BYTES) })
  ).unwrap();

  expect(await storedUploads()).toEqual([
    {
      declaredName: FILE_NAME,
      declaredSize: BYTES.byteLength,
      id: uploadId,
      kind: "delivery",
      status: "ready",
      userId: ids.userA1,
    },
  ]);
  const key = fileComparisonObjectKey({ organizationId: ids.orgA, uploadId });
  expect((await headObject(key)).unwrap()).toMatchObject({
    checksumSHA256: sha256Base64(BYTES),
    contentLength: BYTES.byteLength,
  });
  expect(delivery.sha256).toBe(sha256Hex(BYTES));
});

test.each(["delivery", "redline"] as const)(
  "bytes of a %s that differ from their producer's digest are neither recorded nor stored",
  async (kind) => {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await deliver({ expectedSha256: sha256Hex("another file"), kind }),
    });

    expect(result.isErr() && result.error.cause).toBeInstanceOf(
      FileDeliveryDigestMismatchError,
    );
    expect(changes).toEqual({});
    expect(store.requests).toEqual([]);
  },
);

test("a delivery whose bytes were not stored keeps its record for the clean-up", async () => {
  await database
    .delete(fileComparisonUploads)
    .where(eq(fileComparisonUploads.organizationId, ids.orgA));
  store.failNext({ code: "AccessDenied", method: "PUT", status: 403 });

  const result = await deliver();

  expect(result.isErr() && result.error.step).toBe("store");
  expect(await storedUploads()).toHaveLength(1);
  // It is due as soon as the download of a stored one would have ended.
  expect(
    await database.$count(
      fileComparisonUploads,
      and(
        eq(fileComparisonUploads.organizationId, ids.orgA),
        sql`${fileComparisonUploads.expiresAt} BETWEEN now() AND now() + ${FILE_COMPARISON_REDLINE_TTL_SECONDS} * interval '1 second'`,
      ),
    ),
  ).toBe(1);
  expect(store.objects.size).toBe(0);
});

const COLLEAGUE = "a colleague";
const ONESELF = "the person";

/** The last state each limit still lets one more delivery into. */
const LIMITS_OF_STORAGE = [
  {
    holder: ONESELF,
    limit: "files of one person",
    rows: FILE_COMPARISON_OUTSTANDING_ROW_LIMIT - 1,
    sizeBytes: 1,
    over: { rows: 1, sizeBytes: 0 },
  },
  {
    holder: ONESELF,
    limit: "bytes of one person",
    rows: 1,
    sizeBytes: FILE_COMPARISON_OUTSTANDING_BYTE_LIMIT - BYTES.byteLength,
    over: { rows: 0, sizeBytes: 1 },
  },
  {
    holder: COLLEAGUE,
    limit: "files of the firm",
    rows: FILE_COMPARISON_ORGANIZATION_OUTSTANDING_ROW_LIMIT - 1,
    sizeBytes: 1,
    over: { rows: 1, sizeBytes: 0 },
  },
  {
    holder: COLLEAGUE,
    limit: "bytes of the firm",
    rows: 1,
    sizeBytes:
      FILE_COMPARISON_ORGANIZATION_OUTSTANDING_BYTE_LIMIT - BYTES.byteLength,
    over: { rows: 0, sizeBytes: 1 },
  },
] as const;

describe("temporary storage", () => {
  test.each(LIMITS_OF_STORAGE)(
    "takes a delivery up to the limit for the $limit, held by $holder",
    async ({ holder, over, rows, sizeBytes }) => {
      const userId = holder === ONESELF ? ids.userA1 : ids.userA2;
      await occupy(userId, { rows, sizeBytes });
      expect((await deliver()).isOk()).toBe(true);

      await occupy(userId, {
        rows: rows + over.rows,
        sizeBytes: sizeBytes + over.sizeBytes,
      });
      const sent = store.requests.length;
      const { changes, result } = await changedRows(database, {
        act: async () => await deliver(),
      });

      expect(result.isErr() && result.error.cause).toBeInstanceOf(
        FileDeliveryCapacityError,
      );
      expect(changes).toEqual({});
      expect(store.requests).toHaveLength(sent);
    },
  );

  test("takes the result of a comparison whose files were let in before", async () => {
    await occupy(ids.userA1, {
      rows: FILE_COMPARISON_OUTSTANDING_ROW_LIMIT,
      sizeBytes: 1,
    });

    expect((await deliver({ kind: "redline" })).isOk()).toBe(true);
  });
});

test("the stored object is the delivered file", async () => {
  const { uploadId } = (await deliver()).unwrap();

  const key = fileComparisonObjectKey({ organizationId: ids.orgA, uploadId });
  expect(
    [...store.objects].map(([id, { bytes, contentType }]) => ({
      bytes: new TextDecoder().decode(bytes),
      contentType,
      id,
    })),
  ).toEqual([
    {
      bytes: "annual report",
      contentType: PDF_MIME_TYPE,
      id: `${envBase.S3_BUCKET}/${key}`,
    },
  ]);
});
