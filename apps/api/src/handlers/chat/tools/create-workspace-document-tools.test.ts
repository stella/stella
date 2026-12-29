import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";
import { readDocxZip } from "@stll/docx-core/zip";
import { docxToMarkdown } from "@stll/folio-core/server";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/node";

import {
  auditLogs,
  entities,
  fields,
  organizationSettings,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import {
  CREATE_MATTER_DOCUMENT_TOOL_NAME,
  createCreateWorkspaceDocumentTools,
} from "@/api/handlers/chat/tools/create-workspace-document-tools";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import type { CreateEntityFromBufferDependencies } from "@/api/lib/entities/create-from-buffer";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { createFileKey } from "@/api/lib/files/utils";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { requestNativeExtractionRun } from "@/api/lib/search/process-extraction";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { memberDocumentWriteAccess } from "@/api/tests/helpers/document-write-access";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const MARKDOWN = `# Title Heading

Some **bold** paragraph text.

## Section Two

- one
- two
`;

let database: TestDatabase;
let ids: TestIds;
let fake: FakeS3;
/** The documents whose text the creation asked to have read. */
let readingStarted: string[] = [];

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  fake = startFakeS3();
  readingStarted = [];
});

afterEach(() => {
  fake.stop();
});

const dependencies: CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: () => undefined,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async () => await Promise.resolve(),
  enqueuePdfDerivativeOrMarkFailed: async () => await Promise.resolve(),
  flushEntitySearchRepairs: async () =>
    await Promise.resolve({ failed: 0, repaired: 0 }),
  processExtraction: async (entityId) => {
    readingStarted.push(entityId);
    await Promise.resolve();
  },
  requestNativeExtractionRun,
};

type CreateDocumentOptions = {
  applyLetterhead?: boolean;
  createEntity?: typeof createEntityFromBuffer;
  workspaceId?: SafeId<"workspace">;
};

const createDocument = async ({
  applyLetterhead,
  createEntity = async (input) =>
    await createEntityFromBuffer({ ...input, dependencies }),
  workspaceId = ids.wsA1,
}: CreateDocumentOptions = {}) => {
  const tools = createCreateWorkspaceDocumentTools({
    scopedDb: driverScopedDb(
      createScopedDb(database, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
    ),
    organizationId: ids.orgA,
    userId: ids.userA1,
    access: memberDocumentWriteAccess({ type: "create", workspaceId }),
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      request: new Request("https://example.test/chat"),
      server: null,
      userId: ids.userA1,
      workspaceId,
    }),
    refRegistry: createChatRefRegistry(),
    createEntityFromBuffer: createEntity,
  });
  const execute =
    tools[CREATE_MATTER_DOCUMENT_TOOL_NAME].execute ??
    panic("The tool must run on the server");
  return await execute(
    {
      title: "Loan Agreement",
      markdown: MARKDOWN,
      ...(applyLetterhead === undefined ? {} : { applyLetterhead }),
    },
    asTestRaw<Parameters<typeof execute>[1]>({}),
  );
};

/** The created document as the matter and the file storage hold it. */
const storedDocument = async () => {
  const row =
    (
      await database
        .select({
          content: fields.content,
          createdBy: entities.createdBy,
          entityId: entities.id,
          name: entities.name,
          parentId: entities.parentId,
        })
        .from(entities)
        .innerJoin(
          fields,
          eq(fields.entityVersionId, entities.currentVersionId),
        )
        .where(
          and(
            eq(entities.workspaceId, ids.wsA1),
            eq(entities.name, "Loan Agreement.docx"),
          ),
        )
    ).at(0) ?? panic("The matter holds no such document");
  const { content, ...document } = row;
  if (content.type !== "file") {
    return panic("The document holds no file");
  }
  const key = createFileKey({
    fileId: content.id,
    mimeType: content.mimeType,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  });
  const object =
    fake.objects.get(`${envBase.S3_BUCKET}/${key}`) ??
    panic("The document's file is not stored");
  return { ...document, content, object };
};

test("the approved document is stored in the matter, readable and in its history", async () => {
  const answer = await createDocument();

  const { content, object, ...document } = await storedDocument();
  expect(document).toEqual({
    createdBy: ids.userA1,
    entityId: document.entityId,
    name: "Loan Agreement.docx",
    parentId: null,
  });
  expect(content).toMatchObject({
    encrypted: false,
    fileName: "Loan Agreement.docx",
    mimeType: DOCX_MIME_TYPE,
    sha256Hex: sha256Hex(object.bytes),
    sizeBytes: object.bytes.byteLength,
  });
  expect(object.contentType).toBe(DOCX_MIME_TYPE);
  expect(await docxToMarkdown(object.bytes)).toContain("# Title Heading");
  expect(fake.objects.size).toBe(1);
  expect(
    await database
      .select({ userId: auditLogs.userId, workspaceId: auditLogs.workspaceId })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, document.entityId)),
  ).toEqual([{ userId: ids.userA1, workspaceId: ids.wsA1 }]);
  expect(answer).toEqual({
    success: true,
    fileName: "Loan Agreement.docx",
    entityRef: "ent_1",
    matterRef: "mat_1",
    href: "#stella-entity-ref=ent_1",
    mention: "[Loan Agreement.docx](#stella-entity-ref=ent_1)",
  });
});

test.each([
  { label: "without it when asked to", applyLetterhead: false },
  { label: "with it by default", applyLetterhead: undefined },
])(
  "a firm's letterhead: the document is stored $label",
  async ({ applyLetterhead }) => {
    const letterhead = (
      await validateLetterhead(await letterheadTemplate("Cedar Dock Partners"))
    ).unwrap();
    await database
      .update(organizationSettings)
      .set({
        letterheadDocx: Buffer.from(letterhead),
        letterheadRevision: "first",
      })
      .where(eq(organizationSettings.organizationId, ids.orgA));

    await createDocument(
      applyLetterhead === undefined ? {} : { applyLetterhead },
    );

    const { object } = await storedDocument();
    const zip = await readDocxZip(object.bytes);
    const body = await zip.entry("word/document.xml")?.text();
    expect(body).toContain("Title Heading");
    expect(body?.includes("headerReference")).toBe(applyLetterhead !== false);
  },
);

test.each([
  { outcome: "committed", readings: 1 },
  { outcome: "rolled back", readings: 0 },
])(
  "reading the text starts $readings times when the work around it is $outcome",
  async ({ outcome, readings }) => {
    await withDeferredCommitEffects(
      async () => {
        await createDocument();
        expect(readingStarted).toEqual([]);
      },
      () => outcome === "committed",
    );

    const { entityId } = await storedDocument();
    expect(readingStarted).toEqual(
      Array.from({ length: readings }, () => entityId),
    );
  },
);

test("a matter archived while its document is stored receives nothing and is named as the reason", async () => {
  const put = fake.holdNext({ method: "PUT", keyIncludes: ids.wsA1 });
  const { changes, result } = await changedRows(database, {
    act: async () => {
      const refusal = rejectionOf(createDocument());
      await put.reached;
      await database
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, ids.wsA1));
      put.release();
      return await refusal;
    },
    neighbors: [ids.wsA2],
  });

  expect(result).toBeInstanceOf(ChatToolError);
  expect(result).toMatchObject({ kind: "unavailable" });
  // Beside the archiving, only the settled claim on the removed file.
  expect(Object.keys(changes)).toEqual(["pending_uploads", "workspaces"]);
  expect(fake.objects.size).toBe(0);
  expect(readingStarted).toEqual([]);
});

test("a matter without a file column is named as the reason and receives nothing", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await rejectionOf(createDocument({ workspaceId: ids.wsA2 })),
  });

  expect(result).toBeInstanceOf(ChatToolError);
  expect(result).toMatchObject({
    message:
      "This matter is missing a file property, so the document could not be created.",
  });
  expect(changes).toEqual({});
  expect(fake.requests).toEqual([]);
});

test.each([
  { reason: "capacity_exceeded", kind: "limit" },
  { reason: "key_conflict", kind: "limit" },
  { reason: "reservation_busy", kind: "limit" },
  { reason: "storage_unavailable", kind: "server-defect" },
] as const)(
  "surfaces $reason as a recoverable $kind tool failure",
  async ({ reason, kind }) => {
    const failure = new OrganizationFileUsageError({
      reason,
      message: "File storage unavailable.",
    });

    const rejection = await rejectionOf(
      createDocument({
        createEntity: async () => await Promise.resolve(Result.err(failure)),
      }),
    );

    expect(rejection).toBeInstanceOf(ChatToolError);
    expect(rejection).toEqual(
      expect.objectContaining({
        kind,
        message: failure.message,
        cause: failure,
      }),
    );
  },
);
