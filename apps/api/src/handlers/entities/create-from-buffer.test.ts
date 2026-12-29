import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  documentProcessingRuns,
  entities,
  fields,
  pendingUploads,
  searchProjectionRepairQueue,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import type {
  CreateEntityFromBufferDependencies,
  CreateEntityFromBufferInput,
} from "@/api/lib/entities/create-from-buffer";
import {
  detectFileEncryption,
  serverBuiltFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { requestNativeExtractionRun } from "@/api/lib/search/process-extraction";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { createEncryptedPdf } from "@/api/tests/helpers/signed-pdf";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

/** A document a member asked for, or one the service files by itself. */
const CREATORS = ["member", "service"] as const;
type Creator = (typeof CREATORS)[number];

const BYTES = new TextEncoder().encode("generated document");

let database: TestDatabase;
let ids: TestIds;
let fake: FakeS3;
/** What the creation handed to the background after its commit. */
let started: { work: string; [detail: string]: unknown }[] = [];

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await database
    .delete(pendingUploads)
    .where(eq(pendingUploads.workspaceId, ids.wsA1));
  fake = startFakeS3();
  started = [];
});

afterEach(() => {
  fake.stop();
});

const dependencies: CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: (workspaceId, resource) => {
    started.push({ resource, work: "announce", workspaceId });
  },
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async (file) => {
    started.push({ ...file, work: "thumbnail" });
    await Promise.resolve();
  },
  enqueuePdfDerivativeOrMarkFailed: async (file) => {
    started.push({ ...file, work: "pdf" });
    await Promise.resolve();
  },
  flushEntitySearchRepairs: async (entityIds) => {
    started.push({ entityIds, work: "search" });
    return await Promise.resolve({ failed: 0, repaired: 0 });
  },
  processExtraction: async (entityId) => {
    started.push({ entityId, work: "extraction" });
    await Promise.resolve();
  },
  requestNativeExtractionRun,
};

const scopedDbOf = (creator: Creator): ScopedDb =>
  driverScopedDb(
    createScopedDb(
      database,
      [ids.wsA1, ids.wsA2],
      ids.orgA,
      creator === "member" ? ids.userA1 : null,
    ),
  );

const createAs = async (
  creator: Creator,
  input: Partial<CreateEntityFromBufferInput> = {},
) =>
  await createEntityFromBuffer({
    authority: CALLER_AUTHORIZED,
    buffer: BYTES,
    dependencies,
    encryption: serverBuiltFileEncryption(),
    fileName: "Agreement.txt",
    mimeType: "text/plain",
    organizationId: ids.orgA,
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      request: new Request("https://example.test/documents"),
      server: null,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
    scopedDb: scopedDbOf(creator),
    userId: creator === "member" ? ids.userA1 : null,
    workspaceId: ids.wsA1,
    ...input,
  });

const failureOf = async (creating: Promise<unknown>): Promise<unknown> => {
  const outcome = await Result.tryPromise({
    try: async () => await creating,
    catch: (cause) => cause,
  });
  return Result.isError(outcome)
    ? outcome.error
    : panic("The creation answered instead of failing");
};

const requestedKeys = (method: "DELETE" | "PUT"): string[] =>
  fake.requests
    .filter((request) => request.method === method)
    .map(({ key }) => key);

const uploadedKey = (): string =>
  requestedKeys("PUT").at(0) ?? panic("No file was uploaded");

const uploadedFileId = (): string =>
  uploadedKey().split("/").at(-1)?.split(".").at(0) ?? panic("No file id");

const storedKeys = (): string[] => [...fake.objects.keys()];

/** The files the matter's claims name: by id and type, or by key. */
const claimedFiles = async () => {
  const uploads = await database
    .select({
      mimeType: pendingUploads.declaredMime,
      purposeData: pendingUploads.purposeData,
    })
    .from(pendingUploads)
    .where(eq(pendingUploads.workspaceId, ids.wsA1));
  const objects = await database
    .select({ objectKey: bufferObjectCleanupIntents.objectKey })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.workspaceId, ids.wsA1));
  return [...uploads, ...objects];
};

/** Every open or settled claim on a file of the matter. */
const reservations = async (): Promise<string[]> => {
  const uploads = await database
    .select({ status: pendingUploads.status })
    .from(pendingUploads)
    .where(eq(pendingUploads.workspaceId, ids.wsA1));
  const objects = await database
    .select({ status: bufferObjectCleanupIntents.status })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.workspaceId, ids.wsA1));
  return [...uploads, ...objects].map(({ status }) => status);
};

const storeEntity = async (
  values: Pick<typeof entities.$inferInsert, "kind" | "name" | "workspaceId">,
): Promise<SafeId<"entity">> => {
  const id = createSafeId<"entity">();
  await database.insert(entities).values({ ...values, id });
  return id;
};

/** The only table a refused creation may leave a row in. */
const RESERVATION_TABLES = { member: ["pending_uploads"], service: [] };

describe.each(CREATORS)("a document created for the %s", (creator) => {
  test("a file over the size limit is neither reserved nor uploaded", async () => {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await createAs(creator, {
          buffer: new Uint8Array(FILE_SIZE_LIMIT_BYTES.document + 1),
        }),
    });

    expect(result).toMatchObject({
      status: "error",
      error: {
        _tag: "DocumentTooLargeError",
        message: `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
      },
    });
    expect(changes).toEqual({});
    expect(fake.requests).toEqual([]);
  });

  test("the file is claimed before it is uploaded and the claim ends with the document", async () => {
    const put = fake.holdNext({ method: "PUT", keyIncludes: ids.wsA1 });
    const creating = createAs(creator);
    await put.reached;
    expect(await reservations()).toEqual([
      creator === "member" ? "scanning" : "writing",
    ]);
    // The clean-up removes what the claim names, so it names this upload.
    expect(await claimedFiles()).toMatchObject([
      creator === "member"
        ? {
            mimeType: "text/plain",
            purposeData: { reservedFileId: uploadedFileId() },
          }
        : { objectKey: uploadedKey() },
    ]);
    put.release();

    const { entityId, entityVersionId, fieldId } = (await creating).unwrap();
    expect(await reservations()).toEqual(
      creator === "member" ? ["finalized"] : [],
    );
    expect(
      await database.query.entities.findFirst({
        where: { id: { eq: entityId } },
        columns: { createdBy: true, currentVersionId: true, name: true },
      }),
    ).toEqual({
      createdBy: creator === "member" ? ids.userA1 : null,
      currentVersionId: entityVersionId,
      name: "Agreement.txt",
    });
    const [field] = await database
      .select({ content: fields.content, versionId: fields.entityVersionId })
      .from(fields)
      .where(eq(fields.id, fieldId));
    expect(field).toMatchObject({
      content: {
        fileName: "Agreement.txt",
        sha256Hex: sha256Hex(BYTES),
        sizeBytes: BYTES.byteLength,
      },
      versionId: entityVersionId,
    });
    // What the document names is what the store holds.
    expect(field?.content.type === "file" && field.content.id).toBe(
      uploadedFileId(),
    );
    expect([...fake.objects.values()]).toEqual([
      { bytes: BYTES, contentType: "text/plain" },
    ]);
    expect(requestedKeys("DELETE")).toEqual([]);
  });

  test("what follows the commit is started for the document and its creator", async () => {
    const { entityId, fieldId } = (await createAs(creator)).unwrap();

    const file = {
      encrypted: false,
      entityId,
      fieldId,
      mimeType: "text/plain",
      organizationId: ids.orgA,
      userId: creator === "member" ? ids.userA1 : null,
      workspaceId: ids.wsA1,
    };
    expect(started).toEqual([
      { entityId, work: "extraction" },
      { entityIds: [entityId], work: "search" },
      { ...file, work: "pdf" },
      { ...file, work: "thumbnail" },
      {
        resource: { id: entityId, type: "entity" },
        work: "announce",
        workspaceId: ids.wsA1,
      },
    ]);
  });

  test.each([
    { limits: false, failure: { name: "AccessDenied" } },
    { limits: true, failure: { reason: "storage_unavailable" } },
  ])(
    "a failed upload creates nothing and keeps its claim for the clean-up (limits: $limits)",
    async ({ limits, failure }) => {
      testState.setConfig("FEATURE_FILE_USAGE_LIMITS", limits);
      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
      fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });

      const { changes, result } = await changedRows(database, {
        // With limits the refusal is an answer, without them it is thrown.
        act: async () =>
          limits
            ? await createAs(creator)
            : Result.err(await failureOf(createAs(creator))),
      });

      expect(result).toMatchObject({ status: "error", error: failure });
      expect(Object.keys(changes)).toEqual([
        creator === "member"
          ? "pending_uploads"
          : "buffer_object_cleanup_intents",
      ]);
      // The upload may still land, so the claim outlives this first removal.
      expect(await reservations()).toEqual([
        creator === "member" ? "scanning" : "recovering",
      ]);
      expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
      expect(started).toEqual([]);
    },
  );

  test("a matter archived before the file is claimed is refused and stores nothing", async () => {
    await database
      .update(workspaces)
      .set({ status: WORKSPACE_STATUS.archived })
      .where(eq(workspaces.id, ids.wsA1));

    const { changes, result } = await changedRows(database, {
      act: async () => await createAs(creator),
    });

    expect(result).toMatchObject({
      status: "error",
      error: { code: "workspace-not-active" },
    });
    expect(changes).toEqual({});
    expect(fake.requests).toEqual([]);
    expect(started).toEqual([]);
  });

  test("a matter archived while the file is uploaded receives nothing", async () => {
    const put = fake.holdNext({ method: "PUT", keyIncludes: ids.wsA1 });
    const { changes, result } = await changedRows(database, {
      act: async () => {
        const creating = createAs(creator);
        await put.reached;
        await database
          .update(workspaces)
          .set({ status: WORKSPACE_STATUS.archived })
          .where(eq(workspaces.id, ids.wsA1));
        put.release();
        return await creating;
      },
      neighbors: [ids.wsA2],
    });

    expect(result).toMatchObject({
      status: "error",
      error: { code: "workspace-not-active" },
    });
    expect(Object.keys(changes)).toEqual([
      ...RESERVATION_TABLES[creator],
      "workspaces",
    ]);
    expect(await reservations()).toEqual(
      creator === "member" ? ["rejected"] : [],
    );
    expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
    expect(storedKeys()).toEqual([]);
    expect(started).toEqual([]);
  });

  test("a failure after the document was written takes all of it back", async () => {
    const { changes, result } = await changedRows(database, {
      act: async () =>
        await failureOf(
          createAs(creator, {
            afterCreate: async () =>
              await Promise.reject(new TypeError("The link is refused")),
          }),
        ),
    });

    expect(result).toMatchObject({ message: "The link is refused" });
    expect(Object.keys(changes)).toEqual(RESERVATION_TABLES[creator]);
    expect(await reservations()).toEqual(
      creator === "member" ? ["rejected"] : [],
    );
    expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
    expect(storedKeys()).toEqual([]);
    expect(started).toEqual([]);
  });

  test("a file that cannot be removed after a failure stays claimed for the clean-up", async () => {
    fake.failNext({ method: "DELETE", code: "AccessDenied", status: 403 });

    expect(
      await failureOf(
        createAs(creator, {
          afterCreate: async () =>
            await Promise.reject(new TypeError("The link is refused")),
        }),
      ),
    ).toMatchObject({ message: "The link is refused" });

    expect(await reservations()).toEqual([
      creator === "member" ? "scanning" : "orphaned",
    ]);
    expect(storedKeys()).toEqual([`${envBase.S3_BUCKET}/${uploadedKey()}`]);
  });

  /**
   * The creator's database, which ends the first transaction that wrote a
   * document as a deadlock's victim, after its last write.
   */
  const losingOneDeadlock = (afterLoss?: () => Promise<void>) => {
    const scopedDb = scopedDbOf(creator);
    const attempts: SafeId<"entity">[] = [];
    let lost = false;
    return {
      attempts,
      input: {
        afterCreate: async (_tx, { entityId }) => {
          attempts.push(entityId);
          await Promise.resolve();
        },
        scopedDb: async (run) => {
          try {
            return await scopedDb(async (tx) => {
              const value = await run(tx);
              if (attempts.length === 1 && !lost) {
                lost = true;
                await tx.execute(
                  sql`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`,
                );
              }
              return value;
            });
          } catch (error) {
            await afterLoss?.();
            throw error;
          }
        },
      } satisfies Partial<CreateEntityFromBufferInput>,
    };
  };

  test("a creation that loses a deadlock is repeated with the file it already stored", async () => {
    const { attempts, input } = losingOneDeadlock();

    const { entityId, fileName } = (await createAs(creator, input)).unwrap();

    expect(attempts).toEqual([entityId, entityId]);
    expect(fileName).toBe("Agreement.txt");
    expect(requestedKeys("PUT")).toHaveLength(1);
    expect(requestedKeys("DELETE")).toEqual([]);
    expect(storedKeys()).toEqual([`${envBase.S3_BUCKET}/${uploadedKey()}`]);
    expect(await reservations()).toEqual(
      creator === "member" ? ["finalized"] : [],
    );
    const documents = await database
      .select({ id: entities.id })
      .from(entities)
      .where(eq(entities.workspaceId, ids.wsA1));
    expect(new Set(documents.map(({ id }) => id))).toEqual(
      new Set([ids.entityA1, entityId]),
    );
    expect(documents).toHaveLength(2);
    expect(
      await database.$count(auditLogs, eq(auditLogs.resourceId, entityId)),
    ).toBe(1);
    expect(
      await database.$count(
        documentProcessingRuns,
        eq(documentProcessingRuns.entityId, entityId),
      ),
    ).toBe(1);
    expect(started.map(({ work }) => work)).toEqual([
      "extraction",
      "search",
      "pdf",
      "thumbnail",
      "announce",
    ]);
  });

  test("a repeat the matter refuses leaves neither the document nor its file", async () => {
    const { attempts, input } = losingOneDeadlock(async () => {
      await database
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, ids.wsA1));
    });

    expect(await createAs(creator, input)).toMatchObject({
      status: "error",
      error: { code: "workspace-not-active" },
    });

    expect(attempts).toHaveLength(1);
    expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
    expect(storedKeys()).toEqual([]);
    expect(await reservations()).toEqual(
      creator === "member" ? ["rejected"] : [],
    );
    expect(started).toEqual([]);
  });

  test("a lost answer to the commit keeps the document and its file", async () => {
    const scopedDb = scopedDbOf(creator);
    let created: SafeId<"entity"> | undefined;

    expect(
      await failureOf(
        createAs(creator, {
          afterCreate: async (_tx, { entityId }) => {
            created = entityId;
            await Promise.resolve();
          },
          scopedDb: async (run) => {
            const value = await scopedDb(run);
            if (created !== undefined) {
              throw new TypeError("The connection closed");
            }
            return value;
          },
        }),
      ),
    ).toMatchObject({ message: "The connection closed" });

    const entityId = created ?? panic("The document was never written");
    expect(await database.$count(entities, eq(entities.id, entityId))).toBe(1);
    expect(storedKeys()).toEqual([`${envBase.S3_BUCKET}/${uploadedKey()}`]);
    expect(requestedKeys("DELETE")).toEqual([]);
    expect(await reservations()).toEqual(
      creator === "member" ? ["finalized"] : [],
    );
    // Nothing starts now, so what makes the document readable and findable
    // is already on record.
    expect(started).toEqual([]);
    expect(
      await database.$count(
        documentProcessingRuns,
        eq(documentProcessingRuns.entityId, entityId),
      ),
    ).toBe(1);
    expect(
      await database.$count(
        searchProjectionRepairQueue,
        eq(searchProjectionRepairQueue.sourceId, entityId),
      ),
    ).toBe(1);
  });
});

test("a protected file filed into a folder records where it came from", async () => {
  const folder = await storeEntity({
    kind: "folder",
    name: "Exhibits",
    workspaceId: ids.wsA1,
  });
  const pdf = new Uint8Array(await createEncryptedPdf()).slice();
  const detection = await detectFileEncryption({
    mimeType: PDF_MIME_TYPE,
    scanned: testScannedFile({ bytes: pdf.buffer, mimeType: PDF_MIME_TYPE }),
  });
  expect(detection.status).toBe("known");
  const provenance = {
    part: "attachment:0",
    sourceEntityId: ids.entityA1,
    sourceFieldId: ids.fileFieldA1,
    sourceWorkspaceId: ids.wsA1,
    type: "file_part",
  } as const;

  const created = await createAs("member", {
    buffer: pdf,
    encryption: detection.encryption,
    fileName: "Protected.pdf",
    mimeType: PDF_MIME_TYPE,
    parentId: folder,
    provenance,
  });

  const { entityId, fieldId } = created.unwrap();
  expect(created).toMatchObject({
    value: { fileName: "Protected.pdf", renamed: false },
  });
  const entity = await database.query.entities.findFirst({
    where: { id: { eq: entityId } },
    columns: { parentId: true },
  });
  expect(entity).toEqual({ parentId: folder });
  const field = await database.query.fields.findFirst({
    where: { id: { eq: fieldId } },
    columns: { content: true },
  });
  expect(field).toMatchObject({ content: { encrypted: true } });
  expect(
    await database
      .select({
        action: auditLogs.action,
        changes: auditLogs.changes,
        provenance: auditLogs.metadata,
        userId: auditLogs.userId,
      })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, entityId)),
  ).toEqual([
    {
      action: "create",
      changes: {
        created: {
          new: {
            fileName: "Protected.pdf",
            kind: "document",
            mimeType: PDF_MIME_TYPE,
            parentId: folder,
            propertyId: ids.filePropertyA1,
            sizeBytes: pdf.byteLength,
          },
          old: null,
        },
      },
      provenance: expect.objectContaining({ provenance }),
      userId: ids.userA1,
    },
  ]);
  expect(started).toMatchObject([
    { work: "extraction" },
    { work: "search" },
    { encrypted: true, work: "pdf" },
    { encrypted: true, work: "thumbnail" },
    { work: "announce" },
  ]);
});

test.each([
  {
    parent: "a folder that is gone",
    message: "Parent entity not found in this workspace",
    parentOf: async () => await Promise.resolve(createSafeId<"entity">()),
  },
  {
    parent: "a folder of another matter",
    message: "Parent entity not found in this workspace",
    parentOf: async () =>
      await storeEntity({
        kind: "folder",
        name: "Elsewhere",
        workspaceId: ids.wsA2,
      }),
  },
  {
    parent: "a document",
    message: "Parent entity must be a folder",
    parentOf: async () => await Promise.resolve(ids.entityA1),
  },
])("a document is not filed under $parent", async ({ message, parentOf }) => {
  const parentId = await parentOf();

  const { changes, result } = await changedRows(database, {
    act: async () => await createAs("member", { parentId }),
  });

  expect(result).toMatchObject({
    status: "error",
    error: { _tag: "InvalidParentError", message },
  });
  expect(Object.keys(changes)).toEqual(["pending_uploads"]);
  expect(await reservations()).toEqual(["rejected"]);
  expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
  expect(storedKeys()).toEqual([]);
});

test("a taken name gets the next free number, in the document and in its file", async () => {
  for (const name of [
    "report_2024.txt",
    "report_2024_1.txt",
    "report_2024_3.txt",
  ]) {
    // db-await-in-loop: three rows of a fixture.
    await storeEntity({ kind: "folder", name, workspaceId: ids.wsA1 });
  }

  const input = { fileName: "report_2024.txt" };
  const results = [
    (await createAs("service", input)).unwrap(),
    (await createAs("member", input)).unwrap(),
  ];

  expect(results).toMatchObject([
    { fileName: "report_2024_2.txt", renamed: true },
    { fileName: "report_2024_4.txt", renamed: true },
  ]);
  expect(
    await database
      .select({ name: entities.name })
      .from(entities)
      .where(
        inArray(
          entities.id,
          results.map(({ entityId }) => entityId),
        ),
      )
      .orderBy(entities.name),
  ).toEqual([{ name: "report_2024_2.txt" }, { name: "report_2024_4.txt" }]);
  for (const { fieldId, fileName } of results) {
    // db-await-in-loop: one read for each of two documents.
    const field = await database.query.fields.findFirst({
      where: { id: { eq: fieldId } },
      columns: { content: true },
    });
    expect(field).toMatchObject({ content: { fileName } });
  }
  expect(
    await database
      .select({ result: pendingUploads.finalizedResult })
      .from(pendingUploads)
      .where(eq(pendingUploads.workspaceId, ids.wsA1)),
  ).toMatchObject([
    {
      result: {
        entityId: results.at(1)?.entityId,
        fileName: "report_2024_4.txt",
        renamed: true,
      },
    },
  ]);
});
