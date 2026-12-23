import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { entityVersions, fields } from "@/api/db/schema";
import { createPdfSigningPreviewHandler } from "@/api/handlers/entities/pdf-signing-preview";
import { createSafeId } from "@/api/lib/branded-types";
import type { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import type { AuthorizedPdfSigningSession } from "@/api/lib/files/pdf-signing/sessions";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the first test builds the PGlite schema for the RLS fixture.
setDefaultTimeout(120_000);

const testClock = createTestClock();

const PAGE_BYTES = new Uint8Array([1, 2, 3]);

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterEach(async () => {
  await testDb
    .update(entityVersions)
    .set({ deletedAt: null })
    .where(eq(entityVersions.id, ids.entityVersionA1));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const storePdf = async (thumbnailFileId: string | null) => {
  await testDb
    .update(fields)
    .set({
      content: {
        version: 1,
        type: "file",
        id: ids.fileObjectA1,
        fileName: "lease.pdf",
        mimeType: PDF_MIME_TYPE,
        sizeBytes: 1024,
        encrypted: false,
        sha256Hex: "a".repeat(64),
        pdfFileId: null,
        thumbnailFileId,
      },
    })
    .where(eq(fields.id, ids.fileFieldA1));
};

/** Runs the endpoint for a session on the fixture's version. */
const readPreview = async (onRead: () => Promise<void> = async () => {}) => {
  const keys: string[] = [];
  const definition = createPdfSigningPreviewHandler({
    readFile: async (input) => {
      keys.push(input.key);
      await onRead();
      return asTestRaw<Awaited<ReturnType<typeof readTenantStoredFile>>>({
        bytes: PAGE_BYTES.buffer,
      });
    },
  });
  const result = await definition.handler(
    createTestHandlerContext<Parameters<typeof definition.handler>[0]>({
      safeDb: NO_DB,
      scopedDb: NO_DB,
      audit: auditRecorderDouble(),
      body: { sessionToken: "a".repeat(64) },
      params: { sessionId: createSafeId<"pdfSigningSession">() },
      caller: asTestRaw<AuthorizedPdfSigningSession>({
        baseVersionId: ids.entityVersionA1,
        entityId: ids.entityA1,
        organizationId: ids.orgA,
        propertyId: ids.filePropertyA1,
        safeDb: safeDbFromScoped(transactionScopedDb(testDb)),
        sessionId: createSafeId<"pdfSigningSession">(),
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    }),
  );
  return { keys, result };
};

describe("the first page of a document being signed", () => {
  test("is the picture stored with the signed version", async () => {
    const thumbnailFileId = Bun.randomUUIDv7();
    await storePdf(thumbnailFileId);

    const { keys, result } = await readPreview();

    expect(result).toEqual({
      preview: {
        base64: PAGE_BYTES.toBase64(),
        mimeType: "image/webp",
      },
    });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain(thumbnailFileId);
  });

  test("is absent, with nothing read, when the file has no picture", async () => {
    await storePdf(null);

    const { keys, result } = await readPreview();

    expect(result).toEqual({ preview: null });
    expect(keys).toEqual([]);
  });

  test("is withheld when the version is withdrawn while it is read", async () => {
    await storePdf(Bun.randomUUIDv7());

    const { result } = await readPreview(async () => {
      await testDb
        .update(entityVersions)
        .set({ deletedAt: new Date(testClock.now()) })
        .where(eq(entityVersions.id, ids.entityVersionA1));
    });

    expect(result).toEqual({ preview: null });
  });
});
