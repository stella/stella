import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import { entities, entityVersions, fields } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  loadEntityVersionDocxBuffer,
  loadEntityVersionFileBuffer,
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const clock = createTestClock();
const BYTES = new Uint8Array([1, 2, 3]);

let ids: ReturnType<typeof createTestIds>;
let database: TestDatabase;
let store: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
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

type StoredFile = Extract<FieldContent, { type: "file" }>;

const pdf = (changes: Partial<StoredFile> = {}): StoredFile => ({
  encrypted: false,
  fileName: "brief.pdf",
  id: ids.fileObjectA1,
  mimeType: PDF_MIME_TYPE,
  pdfFileId: null,
  sha256Hex: "a".repeat(64),
  sizeBytes: 1024,
  type: "file",
  version: 1,
  ...changes,
});

const storeField = async (content: FieldContent) =>
  await database
    .update(fields)
    .set({ content })
    .where(eq(fields.id, ids.fileFieldA1));

/** A new current version, whose file has a field of its own. */
const addVersion = async (): Promise<SafeId<"field">> => {
  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  await database.insert(entityVersions).values({
    entityId: ids.entityA1,
    id: versionId,
    versionNumber: 2,
    workspaceId: ids.wsA1,
  });
  await database.insert(fields).values({
    content: pdf({ fileName: "second.pdf" }),
    entityVersionId: versionId,
    id: fieldId,
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, ids.entityA1));
  return fieldId;
};

const baseOptions = () => ({
  entityId: ids.entityA1,
  fileFieldId: ids.fileFieldA1,
  safeDb: createSafeDb(
    applicationRoleDatabase(database),
    [ids.wsA1],
    ids.orgA,
    ids.userA1,
  ),
  workspaceId: ids.wsA1,
});

type ResolveOptions = Partial<Parameters<typeof resolveEntityVersionFile>[0]>;

const resolve = async (options: ResolveOptions = {}) =>
  await resolveEntityVersionFile({ ...baseOptions(), ...options });

/** The error's status, or `null` for a success, which no status matches. */
const errorStatus = <T>(
  result: Result<T, { status: number }>,
): number | null => (Result.isError(result) ? result.error.status : null);

describe("the file of a document's version", () => {
  test("is named with its version, column and type", async () => {
    await storeField(pdf());

    expect((await resolve()).unwrap()).toEqual({
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      fileId: toSafeId<"userFile">(ids.fileObjectA1),
      fileName: "brief.pdf",
      filePropertyId: ids.filePropertyA1,
      mimeType: PDF_MIME_TYPE,
      sizeBytes: 1024,
      workspaceId: ids.wsA1,
    });
  });

  test("is refused when it is encrypted, of another type, or no file", async () => {
    await storeField(pdf());
    expect(errorStatus(await resolve({ expectMimeType: DOCX_MIME_TYPE }))).toBe(
      400,
    );

    await storeField(pdf({ encrypted: true }));
    expect(errorStatus(await resolve())).toBe(400);

    expect(errorStatus(await resolve({ fileFieldId: ids.fieldA1 }))).toBe(400);
  });

  test("of a read-only document is only for a caller that writes nothing back", async () => {
    await database
      .update(entities)
      .set({ readOnly: true })
      .where(eq(entities.id, ids.entityA1));

    expect(errorStatus(await resolve())).toBe(409);
    expect((await resolve({ allowReadOnly: true })).isOk()).toBe(true);
  });

  test("is the current one, and an earlier one only when it is named", async () => {
    await storeField(pdf());
    const currentFieldId = await addVersion();

    expect(errorStatus(await resolve())).toBe(400);
    expect(
      (await resolve({ fileFieldId: currentFieldId })).unwrap().fileName,
    ).toBe("second.pdf");
    expect(
      (await resolve({ entityVersionId: ids.entityVersionA1 })).unwrap()
        .fileName,
    ).toBe("brief.pdf");
  });

  test("is not served once that version was withdrawn", async () => {
    await addVersion();
    await database
      .update(entityVersions)
      .set({ deletedAt: new Date(clock.now()) })
      .where(eq(entityVersions.id, ids.entityVersionA1));

    expect(
      errorStatus(await resolve({ entityVersionId: ids.entityVersionA1 })),
    ).toBe(404);
  });

  test("proposed for an earlier version answers that the document changed", async () => {
    await addVersion();

    const resolved = await resolve({
      expectedCurrentVersionId: ids.entityVersionA1,
    });

    expect(resolved.isErr() && resolved.error).toMatchObject({
      code: "current_version_changed",
      status: 409,
    });
  });

  test("is not found for a document of another matter, or without a version", async () => {
    expect(errorStatus(await resolve({ entityId: ids.entityA2 }))).toBe(404);

    await database
      .update(entities)
      .set({ currentVersionId: null })
      .where(eq(entities.id, ids.entityA1));
    expect(errorStatus(await resolve())).toBe(404);
  });
});

describe("the bytes of a document's version", () => {
  test("are read under the file's own key", async () => {
    await storeField(pdf());
    const key = createFileKey({
      fileId: ids.fileObjectA1,
      mimeType: PDF_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    });
    store.put(envBase.S3_BUCKET, key, BYTES, PDF_MIME_TYPE);

    const loaded = (
      await loadEntityVersionFileBuffer({
        ...baseOptions(),
        organizationId: ids.orgA,
      })
    ).unwrap();

    expect(new Uint8Array(loaded.buffer)).toEqual(BYTES);
    expect(loaded.mimeType).toBe(PDF_MIME_TYPE);
    expect(
      store.requests
        .filter((request) => request.method === "GET")
        .map((request) => request.key),
    ).toEqual([key]);
  });

  test("are not read for an editor that takes only DOCX", async () => {
    await storeField(pdf());

    expect(
      errorStatus(
        await loadEntityVersionDocxBuffer({
          ...baseOptions(),
          organizationId: ids.orgA,
        }),
      ),
    ).toBe(400);
    expect(store.requests).toEqual([]);
  });

  test("are not read above the size limit", async () => {
    await storeField(pdf({ sizeBytes: FILE_SIZE_LIMIT_BYTES.document + 1 }));

    const result = await readEntityVersionFile(
      (await resolve()).unwrap(),
      ids.orgA,
    );

    expect(result.isErr() && result.error.code).toBe("document_too_large");
    expect(store.requests).toEqual([]);
  });
});
