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
  entityLinks,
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
import { mapHandlerResult } from "@/api/mcp/capability-tools";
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
  const rows = [plain(DOCUMENTS, "file"), ...columns].map((column, index) => ({
    ...column,
    id: createSafeId<"property">(),
    workspaceId,
    status: "fresh" as const,
    system: index === 0,
    kinds: ["document" as const],
  }));
  // Stored last to first: their order must come from the query, not the table.
  for (const row of rows.toReversed()) {
    await database.insert(properties).values(row);
  }
  const [documentColumn = panic("Seeded no column"), ...columnsOfItsOwn] =
    rows.map(({ id }) => id);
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
  /** What the person already agreed to lose. */
  agreed?: { confirmedDroppedColumns?: string; confirmedTaskLinks?: number };
  wrapDb?: (safeDb: SafeDb) => SafeDb;
};

const transfer = async ({
  from,
  to,
  entityId,
  into,
  sourceFieldId,
  move = false,
  agreed = {},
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
        ...agreed,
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
  leftOut?: string[];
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
    leftOut: ["Judge", "Hearing"],
  },
  {
    rule: "of two columns of one name the second has no place",
    source: [
      { column: plain("Note", "text"), content: written("First") },
      { column: plain("Note", "text"), content: written("Second") },
    ],
    target: [plain("Note", "text")],
    arrives: [{ column: "Note", content: written("First") }],
    leftOut: ["Note"],
  },
  {
    rule: "an empty column of one name does not take the place of the other",
    source: [
      { column: plain("Note", "text"), content: written("") },
      { column: plain("Note", "text"), content: written("Second") },
    ],
    target: [plain("Note", "text")],
    arrives: [{ column: "Note", content: written("Second") }],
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
    leftOut: ["Document Type"],
  },
  {
    rule: "the document type does not land in a list of the same name filled by hand",
    source: [
      { column: documentType("Type de document"), content: chosen("NDA") },
    ],
    target: [{ ...list("Type de document"), tool: BY_HAND }],
    arrives: [],
    leftOut: ["Type de document"],
  },
  {
    rule: "of two document type columns only the marked one is copied",
    source: [
      { column: documentType("Type de document"), content: chosen("NDA") },
      { column: list("Document Type"), content: chosen("Lease") },
    ],
    target: [documentType("Type de document"), list("Document Type")],
    arrives: [{ column: "Type de document", content: chosen("NDA") }],
    leftOut: ["Document Type"],
  },
];

describe("the values of a document copied into another matter", () => {
  test.each(COLUMN_CASES)(
    "$rule",
    async ({ source, target, arrives, leftOut = [] }) => {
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
        await transfer({
          from: from.workspaceId,
          to: to.workspaceId,
          entityId,
        }),
      ).toEqual({
        entityId: expect.any(String),
        entityIds: [expect.any(String)],
        field: null,
        droppedColumns: leftOut.map((columnName) => ({
          columnName,
          documents: 1,
        })),
        droppedFiles: { count: 0, files: [] },
      });

      expect(await valuesIn(to.workspaceId)).toEqual(
        arrives.map((value) => ({ id: expect.any(String), ...value })),
      );
      expect(await valuesIn(from.workspaceId)).toHaveLength(source.length);
    },
  );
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
      droppedColumns: [],
      droppedFiles: {
        count: 1,
        files: [
          {
            columnName: "Attachment",
            documentName: "Agreement",
            fileName: "Agreement",
          },
        ],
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

/** Everything a move could take from a matter, its stored files included. */
const holdingsOf = async (workspaceId: SafeId<"workspace">) => ({
  items: await database
    .select()
    .from(entities)
    .where(eq(entities.workspaceId, workspaceId))
    .orderBy(entities.id),
  versions: await database
    .select()
    .from(entityVersions)
    .where(eq(entityVersions.workspaceId, workspaceId))
    .orderBy(entityVersions.id),
  values: await database
    .select()
    .from(fields)
    .where(eq(fields.workspaceId, workspaceId))
    .orderBy(fields.id),
  links: await database
    .select()
    .from(entityLinks)
    .where(eq(entityLinks.workspaceId, workspaceId))
    .orderBy(entityLinks.id),
  files: [...store.objects]
    .filter(([key]) => key.includes(workspaceId))
    .map(([key, { bytes }]) => [key, new TextDecoder().decode(bytes)]),
});

const NOTHING = { items: [], versions: [], values: [], links: [], files: [] };

/** The answer to a move that waits for the person's word on its columns. */
const asksAbout = (columns: { columnName: string; documents: number }[]) => ({
  code: 409,
  response: {
    // The code an app without the question already explains.
    code: "entity_transfer_unavailable",
    retryable: false,
    message: expect.stringContaining("Nothing was moved."),
    droppedColumns: {
      type: "values",
      confirmation: expect.any(String),
      columns,
    },
  },
});

/** The word a refused move asks for, as its hint gives it to a program. */
const confirmationOf = (answer: unknown) => {
  const [, confirmation = panic("The answer asks for no confirmation")] =
    /confirmedDroppedColumns: \\"([0-9a-f]{64})\\"/u.exec(
      JSON.stringify(answer),
    ) ?? [];
  return confirmation;
};

/** Two matters, one document with a value the other matter has no column for. */
const matterWithJudge = async () => {
  const from = await newMatter([
    plain("Court", "text"),
    plain("Judge", "text"),
  ]);
  const to = await newMatter([plain("Court", "text")]);
  const [court = panic("No column"), judge = panic("No column")] =
    from.columnsOfItsOwn;
  const [courtThere = panic("No column")] = to.columnsOfItsOwn;
  const agreement = storedFile(from.workspaceId, {
    bytes: "agreement",
    mimeType: PDF_MIME_TYPE,
  });
  const entityId = await newItem({
    workspaceId: from.workspaceId,
    values: [
      { propertyId: from.documentColumn, content: agreement },
      { propertyId: court, content: written("Brno") },
      { propertyId: judge, content: written("Novotná") },
    ],
  });
  const move = async (agreed: TransferOptions["agreed"] = {}) =>
    await transfer({
      from: from.workspaceId,
      to: to.workspaceId,
      entityId,
      move: true,
      agreed,
    });
  return { from, to, entityId, court, judge, courtThere, move };
};

describe("a move that has no place for something", () => {
  test("asks about the values first, and takes the document once the person agrees", async () => {
    const { from, to, move } = await matterWithJudge();
    const before = await holdingsOf(from.workspaceId);

    const refused = await move();
    expect(refused).toMatchObject(
      asksAbout([{ columnName: "Judge", documents: 1 }]),
    );
    expect(await holdingsOf(from.workspaceId)).toEqual(before);
    expect(await holdingsOf(to.workspaceId)).toEqual(NOTHING);

    expect(
      await move({ confirmedDroppedColumns: confirmationOf(refused) }),
    ).toMatchObject({
      entityId: expect.any(String),
      droppedColumns: [{ columnName: "Judge", documents: 1 }],
    });
    expect(await holdingsOf(from.workspaceId)).toEqual(NOTHING);
    expect(
      (await valuesIn(to.workspaceId)).map(({ column }) => column).toSorted(),
    ).toEqual(["Court", DOCUMENTS]);
  });

  test("tells an assistant what would go and what to repeat the move with", async () => {
    const { from, move } = await matterWithJudge();
    const seen = mapHandlerResult({
      id: "entities.copy",
      result: await move(),
    });
    expect(seen).toMatchObject({
      status: "error",
      error: {
        code: "conflict",
        message: expect.stringContaining('"Judge"'),
        retryable: false,
      },
    });
    await move({ confirmedDroppedColumns: confirmationOf(seen) });
    expect(await holdingsOf(from.workspaceId)).toEqual(NOTHING);
  });

  test.each([
    {
      change: "another column gets a value",
      act: async ({
        from,
        entityId,
      }: Awaited<ReturnType<typeof matterWithJudge>>) => {
        const id = createSafeId<"property">();
        await database.insert(properties).values({
          ...plain("Clerk", "text"),
          id,
          workspaceId: from.workspaceId,
          status: "fresh",
        });
        const [version = panic("No version")] = await database
          .select({ id: entityVersions.id })
          .from(entityVersions)
          .where(eq(entityVersions.entityId, entityId));
        await database.insert(fields).values({
          id: createSafeId<"field">(),
          workspaceId: from.workspaceId,
          propertyId: id,
          entityVersionId: version.id,
          content: written("Dvořák"),
        });
      },
    },
    {
      change: "the column is renamed",
      act: async ({ judge }: Awaited<ReturnType<typeof matterWithJudge>>) => {
        await database
          .update(properties)
          .set({ name: "Presiding judge" })
          .where(eq(properties.id, judge));
      },
    },
    {
      change: "a column of the other matter goes",
      act: async ({
        courtThere,
      }: Awaited<ReturnType<typeof matterWithJudge>>) => {
        await database.delete(properties).where(eq(properties.id, courtThere));
      },
    },
    {
      change: "one column goes as another comes, so the number stays the same",
      act: async ({
        to,
        courtThere,
      }: Awaited<ReturnType<typeof matterWithJudge>>) => {
        await database.delete(properties).where(eq(properties.id, courtThere));
        await database.insert(properties).values({
          ...plain("Judge", "text"),
          id: createSafeId<"property">(),
          workspaceId: to.workspaceId,
          status: "fresh",
        });
      },
    },
  ])("asks again when $change after the question", async ({ act }) => {
    const matters = await matterWithJudge();
    const confirmedDroppedColumns = confirmationOf(await matters.move());
    await act(matters);
    const before = await holdingsOf(matters.from.workspaceId);

    const again = await matters.move({ confirmedDroppedColumns });

    expect(confirmationOf(again)).not.toBe(confirmedDroppedColumns);
    expect(await holdingsOf(matters.from.workspaceId)).toEqual(before);
    expect(await holdingsOf(matters.to.workspaceId)).toEqual(NOTHING);
  });

  test("starts over when a column of the other matter goes while the files are copied", async () => {
    const { from, to, courtThere, move } = await matterWithJudge();
    const confirmedDroppedColumns = confirmationOf(await move());
    const before = await holdingsOf(from.workspaceId);
    const hold = store.holdNext({
      method: "COPY",
      keyIncludes: to.workspaceId,
    });
    const moving = move({ confirmedDroppedColumns });
    try {
      await Promise.race([
        hold.reached,
        moving.then(() => panic("The move ended before its files were copied")),
      ]);
      await database.delete(properties).where(eq(properties.id, courtThere));
    } finally {
      hold.release();
    }

    expect(await moving).toMatchObject({
      code: 409,
      response: { code: "entity_transfer_source_changed", retryable: true },
    });
    expect(await holdingsOf(from.workspaceId)).toEqual(before);
    expect(await holdingsOf(to.workspaceId)).toEqual(NOTHING);
    // The next try names what is missing now.
    expect(await move({ confirmedDroppedColumns })).toMatchObject(
      asksAbout([
        { columnName: "Court", documents: 1 },
        { columnName: "Judge", documents: 1 },
      ]),
    );
  });

  test("starts over when a column goes right after the document was read", async () => {
    const { from, to, entityId, judge } = await matterWithJudge();
    const files = (await holdingsOf(from.workspaceId)).files;
    let documentRead = false;
    const answer = await transfer({
      from: from.workspaceId,
      to: to.workspaceId,
      entityId,
      move: true,
      wrapDb: (safeDb) => async (run, retry) => {
        const result = await safeDb(run, retry);
        // The first answer that names the column is the document's.
        if (!documentRead && JSON.stringify(result).includes(judge)) {
          documentRead = true;
          await database.delete(properties).where(eq(properties.id, judge));
        }
        return result;
      },
    });
    expect(answer).toMatchObject({
      code: 409,
      response: { code: "entity_transfer_source_changed", retryable: true },
    });
    expect((await holdingsOf(from.workspaceId)).files).toEqual(files);
    expect(await holdingsOf(to.workspaceId)).toEqual(NOTHING);
  });

  test("never takes a file without a column, whatever the person agrees to", async () => {
    const from = await newMatter([
      plain("Attachment", "file"),
      plain("Judge", "text"),
    ]);
    const to = await newMatter([plain("Annex", "file")]);
    const [attachment = panic("No column"), judge = panic("No column")] =
      from.columnsOfItsOwn;
    const file = (bytes: string) =>
      storedFile(from.workspaceId, { bytes, mimeType: PDF_MIME_TYPE });
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: [
        { propertyId: from.documentColumn, content: file("agreement") },
        { propertyId: attachment, content: file("annex") },
        { propertyId: judge, content: written("Novotná") },
      ],
    });
    const before = await holdingsOf(from.workspaceId);
    expect(new Set(before.files.map(([, bytes]) => bytes))).toEqual(
      new Set(["agreement", "annex"]),
    );

    for (const agreed of [{}, { confirmedDroppedColumns: "a".repeat(64) }]) {
      expect(
        await transfer({
          from: from.workspaceId,
          to: to.workspaceId,
          entityId,
          move: true,
          agreed,
        }),
      ).toMatchObject({
        code: 409,
        response: {
          code: "entity_transfer_unavailable",
          message: expect.stringContaining('"Attachment" of "Agreement"'),
          droppedColumns: {
            type: "files",
            count: 1,
            files: [
              {
                columnName: "Attachment",
                documentName: "Agreement",
                fileName: "Agreement",
              },
            ],
          },
        },
      });
    }
    expect(await holdingsOf(from.workspaceId)).toEqual(before);
    expect(await holdingsOf(to.workspaceId)).toEqual(NOTHING);
    expect(requested("DELETE")).toEqual([]);
  });

  test("counts the documents of a folder, and a value only an earlier version holds", async () => {
    const from = await newMatter([
      plain("Judge", "text"),
      plain("Note", "text"),
    ]);
    const to = await newMatter();
    const [judge = panic("No column"), note = panic("No column")] =
      from.columnsOfItsOwn;
    const folderId = await newItem({
      workspaceId: from.workspaceId,
      kind: "folder",
      name: "Contracts",
    });
    const inFolder = async (value: string) =>
      await newItem({
        workspaceId: from.workspaceId,
        parentId: folderId,
        values: [
          { propertyId: judge, content: written(value) },
          { propertyId: note, content: written("") },
        ],
      });
    await inFolder("Novotná");
    const revised = await inFolder("Dvořák");
    const laterVersion = createSafeId<"entityVersion">();
    await database.insert(entityVersions).values({
      id: laterVersion,
      entityId: revised,
      workspaceId: from.workspaceId,
      versionNumber: 2,
    });
    await database
      .update(entities)
      .set({ currentVersionId: laterVersion })
      .where(eq(entities.id, revised));

    expect(
      await transfer({
        from: from.workspaceId,
        to: to.workspaceId,
        entityId: folderId,
        move: true,
      }),
    ).toMatchObject(asksAbout([{ columnName: "Judge", documents: 2 }]));
    expect(await itemsIn(from.workspaceId)).toHaveLength(3);
  });

  test("asks nothing about columns that hold no value", async () => {
    const from = await newMatter([
      plain("Judge", "text"),
      { ...list("Kind"), tool: BY_HAND },
      plain("Hearing", "text"),
    ]);
    const to = await newMatter();
    const contents: FieldContent[] = [
      written(""),
      { type: "single-select", version: 1, value: null },
      { type: "error", version: 1 },
    ];
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      values: from.columnsOfItsOwn.map((propertyId, index) => ({
        propertyId,
        content: contents[index] ?? panic("A column has no value"),
      })),
    });

    expect(
      await transfer({
        from: from.workspaceId,
        to: to.workspaceId,
        entityId,
        move: true,
      }),
    ).toMatchObject({ entityId: expect.any(String), droppedColumns: [] });
  });

  test("asks once for the task links and the values together", async () => {
    const { from, to, entityId, move } = await matterWithJudge();
    const other = await newItem({ workspaceId: from.workspaceId });
    await database.insert(entityLinks).values({
      workspaceId: from.workspaceId,
      sourceEntityId: other,
      targetEntityId: entityId,
    });

    const refused = await move();
    expect(refused).toMatchObject({
      ...asksAbout([{ columnName: "Judge", documents: 1 }]),
      response: {
        taskLinks: { count: 1 },
        hint: expect.stringContaining("confirmedTaskLinks: 1"),
      },
    });
    const confirmedDroppedColumns = confirmationOf(refused);
    // One answer does not stand for the other.
    const onlyLinks = await move({ confirmedTaskLinks: 1 });
    expect(onlyLinks).toMatchObject(
      asksAbout([{ columnName: "Judge", documents: 1 }]),
    );
    expect(onlyLinks).not.toHaveProperty("response.taskLinks");
    expect(await move({ confirmedDroppedColumns })).toMatchObject({
      response: { code: "entity_transfer_drops_task_links" },
    });
    expect(await itemsIn(to.workspaceId)).toEqual([]);

    expect(
      await move({ confirmedDroppedColumns, confirmedTaskLinks: 1 }),
    ).toHaveProperty("entityId");
    expect(await itemsIn(from.workspaceId)).toHaveLength(1);
  });
});

/** What the versions of a document hold in the "Note" columns, left to right. */
type Notes = readonly (readonly (string | null)[])[];

type NoteColumnsCase = {
  rule: string;
  /** How many columns of that one name each matter has. */
  here: number;
  there: number;
  documents: Record<string, Notes>;
  arrives: Record<string, Notes>;
  /** In how many documents each column without a place holds a value. */
  leftOut?: number[];
};

const NOTE_COLUMNS_CASES: NoteColumnsCase[] = [
  {
    rule: "two columns here and two there: each value has a column of its own",
    here: 2,
    there: 2,
    documents: { A: [["a", null]], B: [[null, "b"]] },
    arrives: { A: [["a", null]], B: [[null, "b"]] },
  },
  {
    rule: "one document fills both of two columns",
    here: 2,
    there: 2,
    documents: { A: [["a", "b"]] },
    arrives: { A: [["a", "b"]] },
  },
  {
    rule: "a value in the second of two columns stays in the second",
    here: 2,
    there: 2,
    documents: { B: [[null, "b"]] },
    arrives: { B: [[null, "b"]] },
  },
  {
    rule: "three columns here and three there",
    here: 3,
    there: 3,
    documents: {
      A: [["a", null, null]],
      B: [[null, "b", null]],
      C: [[null, null, "c"]],
    },
    arrives: {
      A: [["a", null, null]],
      B: [[null, "b", null]],
      C: [[null, null, "c"]],
    },
  },
  {
    rule: "with one free column the second is named as left out",
    here: 2,
    there: 1,
    documents: { A: [["a", null]], B: [[null, "b"]] },
    arrives: { A: [["a"]], B: [[null]] },
    leftOut: [1],
  },
  {
    rule: "with two free columns the third is named as left out",
    here: 3,
    there: 2,
    documents: { A: [["a", "b", "c"]], C: [[null, null, "c"]] },
    arrives: { A: [["a", "b"]], C: [[null, null]] },
    leftOut: [2],
  },
  {
    rule: "with too few free columns the empty one goes without",
    here: 3,
    there: 2,
    documents: { A: [[null, "b", "c"]] },
    arrives: { A: [["b", "c"]] },
  },
  {
    rule: "one column here takes the first of two there",
    here: 1,
    there: 2,
    documents: { A: [["a"]] },
    arrives: { A: [["a", null]] },
  },
  {
    rule: "two versions of one document use one column each",
    here: 2,
    there: 2,
    documents: {
      A: [
        ["a", null],
        [null, "b"],
      ],
    },
    arrives: {
      A: [
        ["a", null],
        [null, "b"],
      ],
    },
  },
];

/** The "Note" values of every document, by version and column. */
const notesIn = async (
  workspaceId: SafeId<"workspace">,
  columns: readonly SafeId<"property">[],
) => {
  const versions = await database
    .select({ id: entityVersions.id, name: entities.name })
    .from(entityVersions)
    .innerJoin(entities, eq(entities.id, entityVersions.entityId))
    .where(
      and(
        eq(entityVersions.workspaceId, workspaceId),
        eq(entities.kind, "document"),
      ),
    )
    .orderBy(entities.name, entityVersions.versionNumber);
  const values = await database
    .select({
      versionId: fields.entityVersionId,
      propertyId: fields.propertyId,
      content: fields.content,
    })
    .from(fields)
    .where(eq(fields.workspaceId, workspaceId));
  const notes: Record<string, (string | null)[][]> = {};
  for (const { id, name } of versions) {
    const ofVersion = columns.map((column) => {
      const content = values.find(
        ({ versionId, propertyId }) =>
          versionId === id && propertyId === column,
      )?.content;
      return content?.type === "text" ? content.value : null;
    });
    notes[name] = [...(notes[name] ?? []), ofVersion];
  }
  return notes;
};

/** A folder with the documents of a case, and the matter it goes to. */
const folderOfNotes = async ({ here, there, documents }: NoteColumnsCase) => {
  const noteColumns = (count: number) =>
    Array.from({ length: count }, () => plain("Note", "text"));
  const from = await newMatter(noteColumns(here));
  const to = await newMatter(noteColumns(there));
  const folderId = await newItem({
    workspaceId: from.workspaceId,
    kind: "folder",
    name: "Contracts",
  });
  const valuesOf = (notes: readonly (string | null)[]) =>
    notes.flatMap((note, index) =>
      note === null
        ? []
        : [
            {
              propertyId:
                from.columnsOfItsOwn[index] ?? panic("A value has no column"),
              content: written(note),
            },
          ],
    );
  for (const [name, [first = [], ...later]] of Object.entries(documents)) {
    const entityId = await newItem({
      workspaceId: from.workspaceId,
      parentId: folderId,
      name,
      values: valuesOf(first),
    });
    for (const [index, notes] of later.entries()) {
      const versionId = createSafeId<"entityVersion">();
      await database.insert(entityVersions).values({
        id: versionId,
        entityId,
        workspaceId: from.workspaceId,
        versionNumber: index + 2,
      });
      await database.insert(fields).values(
        valuesOf(notes).map((value) => ({
          ...value,
          id: createSafeId<"field">(),
          entityVersionId: versionId,
          workspaceId: from.workspaceId,
        })),
      );
      await database
        .update(entities)
        .set({ currentVersionId: versionId })
        .where(eq(entities.id, entityId));
    }
  }
  return { from, to, folderId };
};

describe("columns that share one name", () => {
  test.each(NOTE_COLUMNS_CASES)("copy: $rule", async (columnsCase) => {
    const { documents, arrives, leftOut = [] } = columnsCase;
    const { from, to, folderId } = await folderOfNotes(columnsCase);

    expect(
      await transfer({
        from: from.workspaceId,
        to: to.workspaceId,
        entityId: folderId,
      }),
    ).toMatchObject({
      entityId: expect.any(String),
      droppedColumns: leftOut.map((count) => ({
        columnName: "Note",
        documents: count,
      })),
    });
    // A copy starts from the current version; a move takes them all.
    expect(await notesIn(to.workspaceId, to.columnsOfItsOwn)).toEqual(
      Object.fromEntries(
        Object.entries(arrives).map(([name, notes]) => [name, notes.slice(-1)]),
      ),
    );
    expect(await notesIn(from.workspaceId, from.columnsOfItsOwn)).toEqual(
      documents,
    );
  });

  test.each(NOTE_COLUMNS_CASES)("move: $rule", async (columnsCase) => {
    const { documents, arrives, leftOut = [] } = columnsCase;
    const { from, to, folderId } = await folderOfNotes(columnsCase);
    const move = async (agreed: TransferOptions["agreed"] = {}) =>
      await transfer({
        from: from.workspaceId,
        to: to.workspaceId,
        entityId: folderId,
        move: true,
        agreed,
      });

    let answer = await move();
    if (leftOut.length > 0) {
      expect(answer).toMatchObject(
        asksAbout(
          leftOut.map((count) => ({ columnName: "Note", documents: count })),
        ),
      );
      expect(await notesIn(from.workspaceId, from.columnsOfItsOwn)).toEqual(
        documents,
      );
      answer = await move({ confirmedDroppedColumns: confirmationOf(answer) });
    }

    expect(answer).toMatchObject({ entityId: expect.any(String) });
    expect(await notesIn(to.workspaceId, to.columnsOfItsOwn)).toEqual(arrives);
    expect(await itemsIn(from.workspaceId)).toEqual([]);
  });

  test("a value only an earlier version holds takes no place from a copy, and does from a move", async () => {
    const { from, to, folderId } = await folderOfNotes({
      rule: "",
      here: 2,
      there: 1,
      documents: {
        A: [
          ["a", null],
          [null, "b"],
        ],
      },
      arrives: {},
    });
    const request = {
      from: from.workspaceId,
      to: to.workspaceId,
      entityId: folderId,
    };

    expect(await transfer({ ...request, move: true })).toMatchObject(
      asksAbout([{ columnName: "Note", documents: 1 }]),
    );
    expect(await transfer(request)).toMatchObject({ droppedColumns: [] });
    expect(await notesIn(to.workspaceId, to.columnsOfItsOwn)).toEqual({
      A: [["b"]],
    });
  });

  const byHand = { ...list("Document Type"), tool: BY_HAND };
  const marked = documentType("Document Type");

  test.each([
    { there: "after the marked one", target: [marked, byHand], byHandAt: 1 },
    { there: "before the marked one", target: [byHand, marked], byHandAt: 0 },
    {
      there: "after one that carries no mark yet",
      target: [list("Document Type"), byHand],
      byHandAt: 1,
    },
    {
      there: "after the marked one, with an empty list before it here",
      emptyBefore: [byHand],
      target: [marked, byHand],
      byHandAt: 1,
    },
  ])(
    "a list filled by hand goes to the one filled by hand, not to the document type column: $there",
    async ({ emptyBefore = [], target, byHandAt }) => {
      const from = await newMatter([...emptyBefore, byHand]);
      const to = await newMatter(target);
      const source = from.columnsOfItsOwn.at(-1) ?? panic("No column");
      const entityId = await newItem({
        workspaceId: from.workspaceId,
        values: [{ propertyId: source, content: chosen("NDA") }],
      });

      expect(
        await transfer({
          from: from.workspaceId,
          to: to.workspaceId,
          entityId,
        }),
      ).toMatchObject({ droppedColumns: [] });
      expect(
        await database
          .select({ propertyId: fields.propertyId, content: fields.content })
          .from(fields)
          .where(eq(fields.workspaceId, to.workspaceId)),
      ).toEqual([
        {
          propertyId: to.columnsOfItsOwn[byHandAt] ?? panic("No column"),
          content: chosen("NDA"),
        },
      ]);
    },
  );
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
