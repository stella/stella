/**
 * Duplicating a document or a folder: what the copy is called, what it holds,
 * and what a request sent twice under the same new id answers.
 */

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  auditLogs,
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import {
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { requestNativeExtractionRuns } from "@/api/lib/search/process-extraction";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import type { copyFileObjects } from "./copy-utils";
import { createDuplicateEntity } from "./duplicate";

type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObjects>[0]["fileUsageDb"]
>;

const ids = createTestIds();
let database: TestDatabase;
let store: FakeS3;
let workspaceId: SafeId<"workspace">;
let documentColumn: SafeId<"property">;
let attachmentColumn: SafeId<"property">;

/** Runs once, after a request read its source and before it copies files. */
let beforeFilesAreCopied: (() => Promise<void>) | null = null;
/** What reached the queues once a copy was stored. */
const queued: { runs: string[]; searched: string[] } = {
  runs: [],
  searched: [],
};

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  store = startFakeS3();
  queued.runs.length = 0;
  queued.searched.length = 0;
  beforeFilesAreCopied = null;
  workspaceId = createSafeId<"workspace">();
  documentColumn = createSafeId<"property">();
  attachmentColumn = createSafeId<"property">();
  await database.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Lease of the mill",
    reference: workspaceId.slice(-8),
  });
  await database.insert(properties).values(
    [
      { id: documentColumn, name: "Documents", system: true },
      { id: attachmentColumn, name: "Attachment", system: false },
    ].map((column) => ({
      ...column,
      workspaceId,
      content: { type: "file", version: 1 } as const,
      tool: { type: "manual-input", version: 1 } as const,
      status: "fresh" as const,
      kinds: ["document" as const],
    })),
  );
});

afterEach(() => {
  store.stop();
});

const fileUsageDb: FileUsageDb = {
  transaction: async (run) => {
    const act = beforeFilesAreCopied;
    beforeFilesAreCopied = null;
    await act?.();
    return await asTestRaw<FileUsageDb>(database).transaction(run);
  },
};

const handler = createDuplicateEntity({
  deleteCopiedObjects: async (keys, signal) =>
    await deleteOrganizationFilesWithSignal(keys, signal, { fileUsageDb }),
  enqueueDocumentProcessingRun: async (runId) => {
    queued.runs.push(runId);
    await Promise.resolve();
  },
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
  fileUsageDb,
  flushEntitySearchRepairs: async (entityIds) => {
    queued.searched.push(...entityIds);
    return await Promise.resolve({ failed: 0, repaired: 0 });
  },
  flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  lockCopyPublicationIntentsInTransaction,
  requestNativeExtractionRuns,
  retirePublishedCopyIntentsInTransaction,
});

type DuplicateBody = Parameters<typeof handler.handler>[0]["body"];

const duplicate = async (
  body: DuplicateBody,
  userId = ids.userA1,
  requestDatabase = database,
): Promise<unknown> => {
  const request = new Request("https://example.test/v1/entities/duplicate");
  const bindings = {
    organizationId: ids.orgA,
    workspaceId,
    userId,
    request,
    server: null,
  };
  return await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      workspaceId,
      user: { id: userId, email: "member@example.test" },
      session: { activeOrganizationId: ids.orgA },
      body,
      request,
      route: "/v1/entities/:workspaceId/duplicate",
      safeDb: memberSafeDb(requestDatabase, {
        organizationId: ids.orgA,
        userId,
        workspaceIds: [workspaceId],
      }),
      scopedDb: NO_DB,
      audit: createAuditRecorder(bindings),
    }),
  );
};

const keyOf = (fileId: string) =>
  createFileKey({
    organizationId: ids.orgA,
    workspaceId,
    fileId,
    mimeType: DOCX_MIME_TYPE,
  });

/** A stored Word file whose bytes are its own name. */
const storedFile = (fileName: string) => {
  const id = allocateFileObject();
  store.put(envBase.S3_BUCKET, keyOf(id), fileName, DOCX_MIME_TYPE);
  return {
    type: "file",
    version: 1,
    id,
    fileName,
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: fileName.length,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: null,
  } as const satisfies FieldContent;
};

type NewItem = {
  kind?: "document" | "folder";
  name: string;
  parentId?: SafeId<"entity"> | null;
  files?: { column: SafeId<"property">; name: string }[];
};

const newItem = async ({
  kind = "document",
  name,
  parentId = null,
  files = [],
}: NewItem) => {
  const id = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await database
    .insert(entities)
    .values({ id, workspaceId, kind, name, parentId });
  await database
    .insert(entityVersions)
    .values({ id: versionId, entityId: id, workspaceId, versionNumber: 1 });
  if (files.length > 0) {
    await database.insert(fields).values(
      files.map(({ column, name: fileName }) => ({
        id: createSafeId<"field">(),
        entityVersionId: versionId,
        workspaceId,
        propertyId: column,
        content: storedFile(fileName),
      })),
    );
  }
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, id));
  return id;
};

const items = async () =>
  await database
    .select({
      id: entities.id,
      kind: entities.kind,
      name: entities.name,
      parentId: entities.parentId,
      duplicateSourceEntityId: entities.duplicateSourceEntityId,
      createdBy: entities.createdBy,
      docSequence: entities.docSequence,
    })
    .from(entities)
    .where(eq(entities.workspaceId, workspaceId))
    .orderBy(entities.id);

/** Each file of the matter: whose it is, its name and the bytes its key holds. */
const files = async () => {
  const rows = await database
    .select({
      entityId: entityVersions.entityId,
      fieldId: fields.id,
      column: fields.propertyId,
      content: fields.content,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(eq(fields.workspaceId, workspaceId))
    .orderBy(fields.id);
  return rows.map(({ content, ...row }) => {
    if (content.type !== "file") {
      return panic("The matter holds only files");
    }
    const object = store.objects.get(
      `${envBase.S3_BUCKET}/${keyOf(content.id)}`,
    );
    return {
      ...row,
      fileId: content.id,
      fileName: content.fileName,
      bytes:
        object === undefined ? null : new TextDecoder().decode(object.bytes),
    };
  });
};

const newLease = async () =>
  await newItem({
    name: "Lease.docx",
    files: [
      { column: documentColumn, name: "Lease.docx" },
      { column: attachmentColumn, name: "Schedule.docx" },
    ],
  });

test.each([
  { label: "Lease (copy).docx", fileName: "Lease (copy).docx" },
  { label: "Client: Lease.docx", fileName: "Client_ Lease.docx" },
])(
  "a copy named $label gives its document that file name and leaves the attachment's",
  async ({ fileName, label }) => {
    const sourceId = await newLease();
    const targetEntityId = createSafeId<"entity">();

    const response = await duplicate({
      entityId: sourceId,
      name: label,
      targetEntityId,
    });

    const copied = (await files()).filter(
      ({ entityId }) => entityId === targetEntityId,
    );
    const main = copied.find(({ column }) => column === documentColumn);
    expect(response).toEqual({
      entityId: targetEntityId,
      fieldId: main?.fieldId ?? "",
      name: label,
    });
    // Each file is an object of its own with the source's bytes.
    expect(main).toMatchObject({ fileName, bytes: "Lease.docx" });
    expect(
      copied.find(({ column }) => column === attachmentColumn),
    ).toMatchObject({ fileName: "Schedule.docx", bytes: "Schedule.docx" });
    expect(new Set((await files()).map(({ fileId }) => fileId)).size).toBe(4);
    expect((await items()).find(({ id }) => id === targetEntityId)).toEqual({
      id: targetEntityId,
      kind: "document",
      name: label,
      parentId: null,
      duplicateSourceEntityId: sourceId,
      createdBy: ids.userA1,
      docSequence: 1,
    });
  },
);

test("the same request sent again answers with the first copy and copies nothing", async () => {
  const sourceId = await newLease();
  const body = { entityId: sourceId, targetEntityId: createSafeId<"entity">() };
  const first = await duplicate(body);
  expect(first).toMatchObject({ entityId: body.targetEntityId });
  const [itemsBefore, filesBefore] = [await items(), await files()];
  store.requests.length = 0;

  expect(await duplicate(body)).toEqual(first);

  expect(store.requests).toEqual([]);
  expect(await items()).toEqual(itemsBefore);
  expect(await files()).toEqual(filesBefore);
});

test("two requests for one copy: the one that comes second answers with the first's and takes its files back", async () => {
  const sourceId = await newLease();
  const body = { entityId: sourceId, targetEntityId: createSafeId<"entity">() };
  let first: unknown;
  beforeFilesAreCopied = async () => {
    first = await duplicate(body);
  };

  const second = await duplicate(body);

  expect(first).toMatchObject({ entityId: body.targetEntityId });
  expect(second).toEqual(first);
  expect(await items()).toHaveLength(2);
  expect(store.requests.filter(({ method }) => method === "COPY")).toHaveLength(
    4,
  );
  expect([...store.objects.keys()].toSorted()).toEqual(
    (await files())
      .map(({ fileId }) => `${envBase.S3_BUCKET}/${keyOf(fileId)}`)
      .toSorted(),
  );
});

test.each(["a colleague", "another document"] as const)(
  "a new id already used is refused to a request for %s, which leaves nothing",
  async (requester) => {
    const sourceId = await newLease();
    const otherId = await newItem({ name: "Annex" });
    const targetEntityId = createSafeId<"entity">();
    expect(
      await duplicate({ entityId: sourceId, targetEntityId }),
    ).toMatchObject({ entityId: targetEntityId });
    const [itemsBefore, objectsBefore] = [
      await items(),
      [...store.objects.keys()],
    ];

    const response =
      requester === "a colleague"
        ? await duplicate({ entityId: sourceId, targetEntityId }, ids.userA2)
        : await duplicate({ entityId: otherId, targetEntityId });

    expect(response).toMatchObject({
      code: 409,
      response: {
        code: "copy_target_id_in_use",
        message: "targetEntityId is already in use.",
        hint: "Send a new targetEntityId, or omit it.",
      },
    });
    expect(await items()).toEqual(itemsBefore);
    expect([...store.objects.keys()]).toEqual(objectsBefore);
  },
);

test("an id whose owner could not be read is not called taken: it may be the caller's own copy", async () => {
  const sourceId = await newLease();
  const body = { entityId: sourceId, targetEntityId: createSafeId<"entity">() };
  let first: unknown;
  beforeFilesAreCopied = async () => {
    first = await duplicate(body);
  };
  let copyWritten = false;
  const unread = actBeforeStatement(database, {
    matches: (statement) => {
      copyWritten ||= statement.includes('insert into "entities"');
      return (
        copyWritten &&
        statement.startsWith("select") &&
        statement.includes('"duplicate_source_entity_id" =')
      );
    },
    act: async () => await Promise.reject(new TypeError("Lookup lost")),
  });

  const second = await duplicate(body, ids.userA1, unread.database);

  expect(unread.acted()).toBe(true);
  expect(first).toMatchObject({ entityId: body.targetEntityId });
  expect(second).toMatchObject({
    code: 500,
    response: { code: "internal_server_error" },
  });
  expect(await items()).toHaveLength(2);
});

test("a folder with a part that cannot be copied leaves no copy, no file and nothing to search", async () => {
  const root = await newItem({ kind: "folder", name: "Root" });
  await newItem({
    name: "Lease.docx",
    parentId: root,
    files: [
      { column: documentColumn, name: "Lease.docx" },
      { column: attachmentColumn, name: "Schedule.docx" },
    ],
  });
  await database.insert(entities).values({
    id: createSafeId<"entity">(),
    workspaceId,
    kind: "folder",
    name: "Without a version",
    parentId: root,
  });
  const [itemsBefore, filesBefore, objectsBefore] = [
    await items(),
    await files(),
    [...store.objects.keys()].toSorted(),
  ];

  const response = await duplicate({ entityId: root });

  expect(response).toMatchObject({
    code: 400,
    response: { message: "Entity has no current version" },
  });
  // Both files were copied before the copy was refused, and taken back.
  expect(store.requests.filter(({ method }) => method === "COPY")).toHaveLength(
    2,
  );
  expect([...store.objects.keys()].toSorted()).toEqual(objectsBefore);
  expect(await items()).toEqual(itemsBefore);
  expect(await files()).toEqual(filesBefore);
  expect(queued).toEqual({ runs: [], searched: [] });
});

test("a duplicated folder holds the same tree under a free name, each part searchable and recorded", async () => {
  const root = await newItem({ kind: "folder", name: "Root" });
  await newItem({
    name: "Lease.docx",
    parentId: root,
    files: [
      { column: documentColumn, name: "Lease.docx" },
      { column: attachmentColumn, name: "Schedule.docx" },
    ],
  });
  // The copy tells two documents of one name apart, and their files too.
  await newItem({
    name: "Lease.docx",
    parentId: root,
    files: [{ column: documentColumn, name: "Lease.docx" }],
  });
  const nested = await newItem({
    kind: "folder",
    name: "Nested",
    parentId: root,
  });
  await newItem({ name: "Note", parentId: nested });
  await newItem({ name: "Outside" });
  const before = await items();

  const response = await duplicate({ entityId: root });

  const after = await items();
  const known = new Set(before.map(({ id }) => id));
  const copies = after.filter(({ id }) => !known.has(id));
  const names = new Map(after.map(({ id, name }) => [id, name]));
  const copiedRoot =
    copies.find(({ parentId }) => parentId === null) ??
    panic("The folder was not copied");
  expect(response).toEqual({
    entityId: copiedRoot.id,
    fieldId: null,
    name: "Root_1",
  });
  expect(
    copies
      .map(
        ({ kind, name, parentId }) =>
          `${parentId === null ? "" : (names.get(parentId) ?? "unknown")} > ${kind} ${name}`,
      )
      .toSorted(),
  ).toEqual([
    " > folder Root_1",
    "Nested > document Note",
    "Root_1 > document Lease.docx",
    "Root_1 > document Lease_1.docx",
    "Root_1 > folder Nested",
  ]);
  // The originals stand as they were, and none of them holds a copy.
  expect(after.filter(({ id }) => known.has(id))).toEqual(before);
  expect(copies.map(({ parentId }) => parentId)).not.toContain(nested);
  // Each copied document gets a number of its own, a folder none.
  expect(
    copies
      .map(({ docSequence, kind }) => `${kind} ${docSequence ?? "unnumbered"}`)
      .toSorted(),
  ).toEqual([
    "document 1",
    "document 2",
    "document 3",
    "folder unnumbered",
    "folder unnumbered",
  ]);
  const copyIds = copies.map(({ id }) => id);

  const copiedFiles = (await files()).filter(({ entityId }) =>
    copyIds.includes(entityId),
  );
  expect(
    copiedFiles
      .map(({ bytes, fileName }) => `${fileName}: ${bytes ?? "no file"}`)
      .toSorted(),
  ).toEqual([
    "Lease.docx: Lease.docx",
    "Lease_1.docx: Lease.docx",
    "Schedule.docx: Schedule.docx",
  ]);
  expect(queued.searched.toSorted()).toEqual(copyIds.map(String).toSorted());
  // A document keeps one text: its main file's.
  const runs = await database
    .select({
      id: documentProcessingRuns.id,
      fieldId: documentProcessingRuns.fieldId,
    })
    .from(documentProcessingRuns)
    .where(inArray(documentProcessingRuns.entityId, copyIds));
  expect(runs.map(({ fieldId }) => fieldId).toSorted()).toEqual(
    copiedFiles
      .filter(({ column }) => column === documentColumn)
      .map(({ fieldId }) => fieldId)
      .toSorted(),
  );
  expect(queued.runs.toSorted()).toEqual(
    runs.map(({ id }) => String(id)).toSorted(),
  );
  const recorded = await database
    .select({ resourceId: auditLogs.resourceId, userId: auditLogs.userId })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.workspaceId, workspaceId),
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
        eq(auditLogs.action, AUDIT_ACTION.CREATE),
      ),
    );
  expect(recorded).toHaveLength(copies.length);
  expect(recorded).toEqual(
    expect.arrayContaining(
      copyIds.map((resourceId) => ({ resourceId, userId: ids.userA1 })),
    ),
  );
});
