import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { requestNativeExtractionRuns } from "@/api/lib/search/process-extraction";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCopyToWorkspace } from "./copy";
import { copyFileObjects } from "./copy-utils";

type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObjects>[0]["fileUsageDb"]
>;

const ids = createTestIds();
let database: TestDatabase;
let store: FakeS3;
let analytics: RecordingAnalytics;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  store = startFakeS3();
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
  store.stop();
});

const fileUsageDb: FileUsageDb = {
  transaction: async (run) =>
    await asTestRaw<FileUsageDb>(database).transaction(run),
};

/** What reached the queues once a copy was stored. */
const queued: { runs: string[]; searched: string[]; previews: string[] } = {
  runs: [],
  searched: [],
  previews: [],
};

const handler = createCopyToWorkspace({
  copyFileObjects: async (options) =>
    await copyFileObjects({ ...options, fileUsageDb }),
  deleteCopiedObjects: async (keys, signal) =>
    await deleteOrganizationFilesWithSignal(keys, signal, { fileUsageDb }),
  enqueueDocumentProcessingRun: async (runId) => {
    queued.runs.push(runId);
    await Promise.resolve();
  },
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async ({ fieldId }) => {
    queued.previews.push(fieldId);
    await Promise.resolve();
  },
  enqueuePdfDerivativeOrMarkFailed: async () => undefined,
  enqueueWorkspaceSearchRepairs,
  flushEntitySearchRepairs: async (entityIds) => {
    queued.searched.push(...entityIds);
    return await Promise.resolve({ failed: 0, repaired: 0 });
  },
  flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  requestNativeExtractionRuns,
});

type Column = Pick<
  typeof properties.$inferInsert,
  "content" | "name" | "role" | "tool"
>;

const BY_HAND = { type: "manual-input", version: 1 } as const;

const plain = (name: string, type: "date" | "file" | "text"): Column => ({
  name,
  content: { type, version: 1 },
  tool: BY_HAND,
});

/** A list of document types that AI fills in. */
const list = (name: string): Column => ({
  name,
  content: {
    type: "single-select",
    version: 1,
    options: [
      { value: "NDA", color: "blue" },
      { value: "Lease", color: "green" },
    ],
    fallback: null,
  },
  tool: { type: "ai-model", version: 1, prompt: "Classify the document." },
});

/** The matter's own document type column. */
const documentType = (name: string): Column => ({
  ...list(name),
  role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
});

const chosen = (value: string): FieldContent => ({
  type: "single-select",
  version: 1,
  value,
});

const written = (value: string): FieldContent => ({
  type: "text",
  version: 1,
  value,
});

const storedFile = (
  workspaceId: SafeId<"workspace">,
  { bytes, mimeType }: { bytes: string; mimeType: string },
) => {
  const id = allocateFileObject();
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId,
      fileId: id,
      mimeType,
    }),
    bytes,
    mimeType,
  );
  return {
    type: "file",
    version: 1,
    id,
    fileName: "Agreement",
    mimeType,
    sizeBytes: bytes.length,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: null,
  } as const satisfies FieldContent;
};

const DOCUMENTS = "Documents";

/** A matter with its own document column, which every matter has. */
const newMatter = async (columns: readonly Column[] = []) => {
  const workspaceId = createSafeId<"workspace">();
  await database.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Lease of the mill",
    reference: workspaceId.slice(-8),
  });
  const columnIds: SafeId<"property">[] = [];
  for (const column of [plain(DOCUMENTS, "file"), ...columns]) {
    const id = createSafeId<"property">();
    await database.insert(properties).values({
      ...column,
      id,
      workspaceId,
      status: "fresh",
      system: columnIds.length === 0,
      kinds: ["document"],
    });
    columnIds.push(id);
  }
  const [documentColumn = panic("Seeded no column"), ...columnsOfItsOwn] =
    columnIds;
  return { workspaceId, documentColumn, columnsOfItsOwn };
};

type NewItem = {
  workspaceId: SafeId<"workspace">;
  kind?: "document" | "folder";
  name?: string;
  parentId?: SafeId<"entity">;
  values?: { propertyId: SafeId<"property">; content: FieldContent }[];
};

const newItem = async ({
  workspaceId,
  kind = "document",
  name = "Agreement",
  parentId,
  values = [],
}: NewItem) => {
  const id = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await database
    .insert(entities)
    .values({ id, workspaceId, kind, name, parentId });
  await database
    .insert(entityVersions)
    .values({ id: versionId, entityId: id, workspaceId, versionNumber: 1 });
  if (values.length > 0) {
    await database.insert(fields).values(
      values.map((value) => ({
        ...value,
        id: createSafeId<"field">(),
        entityVersionId: versionId,
        workspaceId,
      })),
    );
  }
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, id));
  return id;
};

type TransferOptions = {
  from: SafeId<"workspace">;
  to: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  into?: SafeId<"entity">;
  /** The value whose copy the answer names. */
  sourceFieldId?: SafeId<"field"> | undefined;
  move?: boolean;
  wrapDb?: (safeDb: SafeDb) => SafeDb;
};

const transfer = async ({
  from,
  to,
  entityId,
  into,
  sourceFieldId,
  move = false,
  wrapDb = (safeDb) => safeDb,
}: TransferOptions) => {
  queued.runs.length = 0;
  queued.searched.length = 0;
  queued.previews.length = 0;
  const recordAuditEvent = async () => undefined;
  return await handler.handler(
    asTestRaw<Parameters<typeof handler.handler>[0]>({
      workspaceId: from,
      user: { id: ids.userA1 },
      session: { activeOrganizationId: ids.orgA },
      memberRole: sessionMemberRole("owner"),
      body: {
        entityId,
        targetWorkspaceId: to,
        targetParentId: into ?? null,
        deleteSource: move,
        sourceFieldId,
      },
      request: new Request("https://api.example.test/v1/entities"),
      route:
        "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
      safeDb: wrapDb(
        asTestRaw<SafeDb>(
          createSafeDb(database, [from, to], ids.orgA, ids.userA1),
        ),
      ),
      recordAuditEvent,
      createAuditRecorder: () => recordAuditEvent,
      getWorkspaceAccess: async () => ({ id: to, status: "active" }),
    }),
  );
};

/** The values the documents of a matter hold, by the name of their column. */
const valuesIn = async (workspaceId: SafeId<"workspace">, column?: string) =>
  await database
    .select({
      id: fields.id,
      column: properties.name,
      content: fields.content,
    })
    .from(fields)
    .innerJoin(properties, eq(properties.id, fields.propertyId))
    .where(
      and(
        eq(fields.workspaceId, workspaceId),
        column === undefined ? undefined : eq(properties.name, column),
      ),
    );

const itemsIn = async (workspaceId: SafeId<"workspace">) =>
  await database
    .select({
      id: entities.id,
      kind: entities.kind,
      name: entities.name,
      parentId: entities.parentId,
    })
    .from(entities)
    .where(eq(entities.workspaceId, workspaceId));

const storeKeys = () => [...store.objects.keys()].toSorted();

const requested = (method: "COPY" | "DELETE" | "GET") =>
  store.requests
    .filter((request) => request.method === method)
    .map(({ key }) => key);

type ColumnCase = {
  rule: string;
  source: { column: Column; content: FieldContent }[];
  target: Column[];
  arrives: { column: string; content: FieldContent }[];
};

const COLUMN_CASES: ColumnCase[] = [
  {
    rule: "a value goes to the column of the same name and kind, or stays behind",
    source: [
      { column: plain("Court", "text"), content: written("Brno") },
      { column: plain("Judge", "text"), content: written("Novotná") },
      { column: plain("Hearing", "text"), content: written("In May") },
    ],
    target: [plain("Court", "text"), plain("Hearing", "date")],
    arrives: [{ column: "Court", content: written("Brno") }],
  },
  {
    rule: "the document type finds its column under another name",
    source: [{ column: documentType("Document Type"), content: chosen("NDA") }],
    target: [documentType("Type de document")],
    arrives: [{ column: "Type de document", content: chosen("NDA") }],
  },
  {
    rule: "document type columns that carry no mark yet find each other",
    source: [{ column: list("Document Type"), content: chosen("NDA") }],
    target: [list("document type ")],
    arrives: [{ column: "document type ", content: chosen("NDA") }],
  },
  {
    rule: "the document type does not land in another list AI fills in",
    source: [{ column: documentType("Document Type"), content: chosen("NDA") }],
    target: [list("Status")],
    arrives: [],
  },
  {
    rule: "the document type does not land in a list of the same name filled by hand",
    source: [
      { column: documentType("Type de document"), content: chosen("NDA") },
    ],
    target: [{ ...list("Type de document"), tool: BY_HAND }],
    arrives: [],
  },
  {
    rule: "of two document type columns only the marked one is copied",
    source: [
      { column: documentType("Type de document"), content: chosen("NDA") },
      { column: list("Document Type"), content: chosen("Lease") },
    ],
    target: [documentType("Type de document"), list("Document Type")],
    arrives: [{ column: "Type de document", content: chosen("NDA") }],
  },
];

describe("the values of a document copied into another matter", () => {
  test.each(COLUMN_CASES)("$rule", async ({ source, target, arrives }) => {
    const from = await newMatter(source.map(({ column }) => column));
    const to = await newMatter(target);
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: source.map(({ content }, index) => ({
        propertyId:
          from.columnsOfItsOwn[index] ?? panic("A value has no column"),
        content,
      })),
    });

    expect(
      await transfer({ from: from.workspaceId, to: to.workspaceId, entityId }),
    ).toEqual({
      entityId: expect.any(String),
      entityIds: [expect.any(String)],
      field: null,
    });

    expect(await valuesIn(to.workspaceId)).toEqual(
      arrives.map((value) => ({ id: expect.any(String), ...value })),
    );
    expect(await valuesIn(from.workspaceId)).toHaveLength(source.length);
  });
});

describe("the files of a document copied into another matter", () => {
  test("only a file with a column there is copied, and its text is queued to be read again", async () => {
    const from = await newMatter([plain("Attachment", "file")]);
    const to = await newMatter();
    const [attachment = panic("Seeded no attachment column")] =
      from.columnsOfItsOwn;
    const agreement = storedFile(from.workspaceId, {
      bytes: "agreement",
      mimeType: PDF_MIME_TYPE,
    });
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: [
        { propertyId: from.documentColumn, content: agreement },
        {
          propertyId: attachment,
          content: storedFile(from.workspaceId, {
            bytes: "annex",
            mimeType: PDF_MIME_TYPE,
          }),
        },
      ],
    });
    const before = storeKeys();
    const [sourceField] = await valuesIn(from.workspaceId, DOCUMENTS);

    const answer = await transfer({
      from: from.workspaceId,
      to: to.workspaceId,
      entityId,
      sourceFieldId: sourceField?.id,
    });

    const values = await valuesIn(to.workspaceId);
    expect(values).toHaveLength(1);
    const [value] = await valuesIn(to.workspaceId, DOCUMENTS);
    const [copy] = await itemsIn(to.workspaceId);
    expect(answer).toMatchObject({
      field: {
        sourceEntityId: entityId,
        sourceFieldId: sourceField?.id,
        entityId: copy?.id,
        fieldId: value?.id,
      },
    });

    const fileId = value?.content.type === "file" ? value.content.id : "";
    const key = `${envBase.S3_BUCKET}/${createFileKey({
      organizationId: ids.orgA,
      workspaceId: to.workspaceId,
      fileId,
      mimeType: PDF_MIME_TYPE,
    })}`;
    expect(storeKeys()).toEqual([...before, key].toSorted());
    const object = store.objects.get(key);
    expect(new TextDecoder().decode(object?.bytes)).toBe("agreement");
    expect(object?.contentType).toBe(PDF_MIME_TYPE);
    // The store copies the bytes; they never travel through the API.
    expect(requested("GET")).toEqual([]);

    const runs = await database
      .select({
        id: documentProcessingRuns.id,
        entityId: documentProcessingRuns.entityId,
        sourceFileId: documentProcessingRuns.sourceFileId,
      })
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.workspaceId, to.workspaceId));
    expect(runs).toHaveLength(1);
    expect(runs).toMatchObject([{ entityId: copy?.id, sourceFileId: fileId }]);
    expect(queued).toMatchObject({
      runs: runs.map(({ id }) => id),
      searched: [copy?.id],
    });
  });

  test("a copied picture asks for a preview of its own", async () => {
    const from = await newMatter();
    const to = await newMatter();
    const picture = storedFile(from.workspaceId, {
      bytes: "picture",
      mimeType: "image/png",
    });
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: [
        {
          propertyId: from.documentColumn,
          content: {
            ...picture,
            placeholder: "data:image/png;base64,AAAA",
            thumbnailDerivative: { status: "ready" },
            thumbnailFileId: allocateFileObject(),
          },
        },
      ],
    });

    await transfer({ from: from.workspaceId, to: to.workspaceId, entityId });

    const [copied] = await valuesIn(to.workspaceId);
    expect(copied?.content).toMatchObject({
      type: "file",
      id: expect.any(String),
      thumbnailFileId: null,
      thumbnailDerivative: { status: "pending" },
    });
    expect(copied?.content).not.toHaveProperty("placeholder");
    expect(copied?.content).not.toHaveProperty("id", picture.id);
    expect(queued.previews).toEqual([copied?.id ?? ""]);
  });

  test("a refused copy takes its files back and leaves nothing behind", async () => {
    const from = await newMatter();
    const to = await newMatter();
    const notAFolder = await newItem({
      workspaceId: to.workspaceId,
      name: "Not a folder",
    });
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: [
        {
          propertyId: from.documentColumn,
          content: storedFile(from.workspaceId, {
            bytes: "agreement",
            mimeType: PDF_MIME_TYPE,
          }),
        },
      ],
    });
    const before = storeKeys();

    expect(
      await transfer({
        from: from.workspaceId,
        to: to.workspaceId,
        entityId,
        into: notAFolder,
      }),
    ).toMatchObject({
      code: 400,
      response: { message: "Target parent must be a folder" },
    });

    expect(requested("COPY")).toHaveLength(1);
    expect(requested("DELETE")).toEqual(requested("COPY"));
    expect(storeKeys()).toEqual(before);
    expect((await itemsIn(to.workspaceId)).map(({ id }) => id)).toEqual([
      notAFolder,
    ]);
    expect(queued).toEqual({ runs: [], searched: [], previews: [] });
  });

  test("a move stands when its old files cannot be cleaned up, and that is reported", async () => {
    const from = await newMatter();
    const to = await newMatter();
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: [
        {
          propertyId: from.documentColumn,
          content: storedFile(from.workspaceId, {
            bytes: "agreement",
            mimeType: PDF_MIME_TYPE,
          }),
        },
      ],
    });
    const before = storeKeys();

    const answer = await transfer({
      from: from.workspaceId,
      to: to.workspaceId,
      entityId,
      move: true,
      // Once the document has left, the database answers nothing more.
      wrapDb: (safeDb) => async (run, retry) => {
        const gone = (await itemsIn(from.workspaceId)).length === 0;
        return await safeDb(
          gone
            ? async () => await Promise.reject(new TypeError("Connection lost"))
            : run,
          retry,
        );
      },
    });

    const moved = await itemsIn(to.workspaceId);
    expect(moved).toMatchObject([{ name: "Agreement" }]);
    expect(answer).toMatchObject({ entityId: moved.at(0)?.id });
    expect(await itemsIn(from.workspaceId)).toEqual([]);
    expect(requested("DELETE")).toEqual([]);
    expect(storeKeys()).toHaveLength(before.length + 1);
    expect(
      analytics.exceptions().map(({ properties: reported }) => reported),
    ).toMatchObject([
      {
        "error.cause.class": "TypeError",
        operation: "move-cleanup",
        sourceEntityId: entityId,
        sourceWorkspaceId: from.workspaceId,
      },
    ]);
  });
});

test("a copied folder keeps its documents inside, in the folder that was chosen", async () => {
  const from = await newMatter();
  const to = await newMatter();
  const folder = { kind: "folder" as const, name: "Contracts" };
  const folderId = await newItem({ workspaceId: from.workspaceId, ...folder });
  await newItem({ workspaceId: from.workspaceId, parentId: folderId });
  const into = await newItem({
    workspaceId: to.workspaceId,
    kind: "folder",
    name: "From the other matter",
  });

  await transfer({
    from: from.workspaceId,
    to: to.workspaceId,
    entityId: folderId,
    into,
  });

  const items = await itemsIn(to.workspaceId);
  const copiedFolder = items.find(({ name }) => name === folder.name);
  expect(items).toHaveLength(3);
  expect(copiedFolder).toMatchObject({ kind: "folder", parentId: into });
  expect(items.find(({ kind }) => kind === "document")).toMatchObject({
    name: "Agreement",
    parentId: copiedFolder?.id,
  });
  // Both can be found by name at once; there is no text to read.
  expect(queued.searched.toSorted()).toEqual(
    items
      .filter(({ id }) => id !== into)
      .map(({ id }): string => id)
      .toSorted(),
  );
  expect(queued.runs).toEqual([]);
});

test("a copy into the same matter is refused", async () => {
  const { workspaceId } = await newMatter();
  const entityId = await newItem({ workspaceId });

  expect(
    await transfer({ from: workspaceId, to: workspaceId, entityId }),
  ).toMatchObject({
    code: 400,
    response: {
      message: "Cannot copy to the same workspace; use duplicate instead",
    },
  });
  expect(await itemsIn(workspaceId)).toHaveLength(1);
});
