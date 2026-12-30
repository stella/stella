import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  aiMemories,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  chatMessages,
  chatSubagentRuns,
  chatThreadCompactions,
  chatThreads,
  contacts,
  desktopEditSessions,
  documentProcessingRuns,
  docxSuggestions,
  entities,
  entityDeletionCleanupRequests,
  entityVersions,
  expenses,
  fields,
  flowRuns,
  flowRunSteps,
  folioCollabRooms,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  legalHolds,
  properties,
  timeEntries,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { auditEventChanges } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  reserveObjectCleanupIntent,
  settleObjectCleanupIntentsAfterWriter,
} from "@/api/lib/buffer-intent-reconciliation";
import { createFileKey, createUserFileKey } from "@/api/lib/file-key";
import type { FileKey } from "@/api/lib/file-key";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { cents } from "@/api/lib/money";
import {
  completeOrganizationDeletion,
  WorkspaceBillingHistoryError,
} from "@/api/lib/organization-storage-teardown";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { executeAuthorizedWorkspaceDeletion } from "@/api/lib/workspace-deletion";
import type { WorkspaceDeletionDatabase } from "@/api/lib/workspace-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  deleteAccountExports,
  seedReadyOrganizationAuditExport,
} from "@/api/tests/helpers/organization-audit-export";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Fixture = {
  actorUserId: SafeId<"user">;
  contextThreadId: SafeId<"chatThread">;
  dataThreadId: SafeId<"chatThread">;
  derivedCompactionId: SafeId<"chatThreadCompaction">;
  derivedMemoryId: SafeId<"aiMemory">;
  derivedSuggestionId: SafeId<"docxSuggestion">;
  expectedDeletedKeys: string[];
  organizationId: SafeId<"organization">;
  otherUserId: SafeId<"user">;
  retainedAttachmentKey: FileKey;
  retainedThreadId: SafeId<"chatThread">;
  retainedWorkspaceId: SafeId<"workspace">;
  targetWorkspaceId: SafeId<"workspace">;
  targetFailedCleanupIntentId: SafeId<"pendingUpload">;
  targetUncertainWriterIntentId: SafeId<"pendingUpload">;
  targetWriterIntentId: SafeId<"pendingUpload">;
};

let testDb: TestDatabase;
let fixture: Fixture;
let writerSafeDb: SafeDb;

// timeout: Matter deletion drives the real teardown across database and object store.
setDefaultTimeout(30_000);

const seedUser = async (name: string) => {
  const id = mintAuthProviderId<"user">();
  await testDb.insert(user).values({
    id,
    name,
    email: `${id}@example.test`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
};

const seedDocument = async (workspaceId: SafeId<"workspace">) => {
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Document",
  });
  await testDb.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId,
    entityId,
  });
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
  });
  return { entityId, entityVersionId, propertyId };
};

const seedThreadFile = async ({
  dataWorkspaceIds = [],
  organizationId,
  userId,
  workspaceId,
}: {
  dataWorkspaceIds?: SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const threadId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  const s3Key = createUserFileKey({
    fileId,
    mimeType: PDF_MIME_TYPE,
    organizationId,
  });
  await testDb.insert(chatThreads).values({
    id: threadId,
    dataWorkspaceIds,
    organizationId,
    title: "Thread",
    userId,
    workspaceId,
  });
  await testDb.insert(userFiles).values({
    id: fileId,
    fileName: "attachment.pdf",
    mimeType: PDF_MIME_TYPE,
    s3Key,
    sha256Hex: "a".repeat(64),
    sizeBytes: 10,
    threadId,
    userId,
  });
  return { s3Key, threadId };
};

beforeAll(async () => {
  testDb = await getTestDb();
  const actorUserId = await seedUser("Deletion actor");
  const otherUserId = await seedUser("Other member");
  const organizationId = mintAuthProviderId<"organization">();
  const targetWorkspaceId = createSafeId<"workspace">();
  const retainedWorkspaceId = createSafeId<"workspace">();

  await testDb.insert(organization).values({
    id: organizationId,
    name: "Workspace deletion fixture",
    slug: `workspace-deletion-${organizationId}`,
    createdAt: new Date(),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: new Date(),
  });
  await testDb.insert(member).values([
    {
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: actorUserId,
      role: "member",
      lastActiveWorkspaceId: targetWorkspaceId,
      createdAt: new Date(),
    },
    {
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: otherUserId,
      role: "member",
      lastActiveWorkspaceId: targetWorkspaceId,
      createdAt: new Date(),
    },
  ]);
  await testDb.insert(workspaces).values([
    {
      id: targetWorkspaceId,
      organizationId,
      name: "Deleted matter",
      reference: "DEL-1",
      status: "active",
    },
    {
      id: retainedWorkspaceId,
      organizationId,
      name: "Retained matter",
      reference: "KEEP-1",
      status: "active",
    },
  ]);
  await testDb.insert(workspaceMembers).values([
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId: targetWorkspaceId,
      userId: actorUserId,
    },
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId: targetWorkspaceId,
      userId: otherUserId,
    },
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId: retainedWorkspaceId,
      userId: actorUserId,
    },
  ]);
  writerSafeDb = asTestRaw<SafeDb>(
    createSafeDb(
      testDb,
      [targetWorkspaceId, retainedWorkspaceId],
      organizationId,
      actorUserId,
    ),
  );
  const reserveTargetWriter = async (suffix: string) => {
    const intent = await reserveObjectCleanupIntent({
      objectKey: `${organizationId}/${targetWorkspaceId}/${suffix}`,
      organizationId,
      safeDb: writerSafeDb,
      workspaceId: targetWorkspaceId,
    });
    if (Result.isError(intent)) {
      throw intent.error;
    }
    return intent.value;
  };
  const targetWriterIntentId = await reserveTargetWriter("late-target-object");
  const targetFailedCleanupIntentId = await reserveTargetWriter(
    "failed-cleanup-object",
  );
  const targetUncertainWriterIntentId = await reserveTargetWriter(
    "uncertain-write-object",
  );
  await testDb.insert(bufferObjectCleanupIntents).values({
    id: createSafeId<"pendingUpload">(),
    objectKey: `${organizationId}/${retainedWorkspaceId}/late-retained-object`,
    organizationId,
    status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
    workspaceId: retainedWorkspaceId,
  });

  const targetDocument = await seedDocument(targetWorkspaceId);
  const sourceFileId = Bun.randomUUIDv7();
  const pdfFileId = Bun.randomUUIDv7();
  const thumbnailFileId = Bun.randomUUIDv7();
  await testDb.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId: targetWorkspaceId,
    propertyId: targetDocument.propertyId,
    entityVersionId: targetDocument.entityVersionId,
    content: {
      type: "file",
      version: 1,
      id: sourceFileId,
      fileName: "source.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 10,
      encrypted: false,
      sha256Hex: "b".repeat(64),
      pdfFileId,
      thumbnailFileId,
    },
  });
  const checkpointFileId = createSafeId<"userFile">();
  await testDb.insert(desktopEditSessions).values({
    id: createSafeId<"desktopEditSession">(),
    workspaceId: targetWorkspaceId,
    entityId: targetDocument.entityId,
    propertyId: targetDocument.propertyId,
    baseVersionId: targetDocument.entityVersionId,
    createdBy: actorUserId,
    fileType: "docx",
    fileName: "source.docx",
    checkpointFileId,
    sessionTokenHash: "c".repeat(64),
    tokenExpiresAt: new Date(Date.now() + 60_000),
  });
  const keptDraftFileId = createSafeId<"userFile">();
  await testDb.insert(desktopEditSessions).values({
    id: createSafeId<"desktopEditSession">(),
    workspaceId: targetWorkspaceId,
    entityId: null,
    propertyId: targetDocument.propertyId,
    baseVersionId: null,
    createdBy: actorUserId,
    fileType: "docx",
    fileName: "deleted.docx",
    checkpointFileId: keptDraftFileId,
    sessionTokenHash: "d".repeat(64),
    tokenExpiresAt: new Date("2026-12-01T09:00:00.000Z"),
    status: "revoked",
    closeReason: "document_deleted",
  });
  const yjsSnapshotFileId = createSafeId<"userFile">();
  const docxCheckpointFileId = createSafeId<"userFile">();
  await testDb.insert(folioCollabRooms).values({
    id: createSafeId<"folioCollabRoom">(),
    workspaceId: targetWorkspaceId,
    entityId: targetDocument.entityId,
    propertyId: targetDocument.propertyId,
    baseVersionId: targetDocument.entityVersionId,
    sourceVersionId: targetDocument.entityVersionId,
    fileName: "source.docx",
    yjsSnapshotFileId,
    docxCheckpointFileId,
  });

  const actorThread = await seedThreadFile({
    organizationId,
    userId: actorUserId,
    workspaceId: targetWorkspaceId,
  });
  const otherThread = await seedThreadFile({
    organizationId,
    userId: otherUserId,
    workspaceId: targetWorkspaceId,
  });
  const dataThread = await seedThreadFile({
    dataWorkspaceIds: [targetWorkspaceId, retainedWorkspaceId],
    organizationId,
    userId: actorUserId,
    workspaceId: null,
  });
  const contextThreadId = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id: contextThreadId,
    contextMatterIds: [targetWorkspaceId],
    organizationId,
    title: "Context-only thread",
    userId: actorUserId,
  });
  const retainedThread = await seedThreadFile({
    organizationId,
    userId: actorUserId,
    workspaceId: retainedWorkspaceId,
  });
  const retainedMessageId = createSafeId<"chatMessage">();
  await testDb.insert(chatMessages).values({
    content: toPersistedChatMessageContentV3({
      data: [{ content: "Retained chat", type: "text" }],
    }),
    id: retainedMessageId,
    role: "user",
    threadId: retainedThread.threadId,
    userId: actorUserId,
    workspaceId: retainedWorkspaceId,
  });
  const derivedCompactionId = createSafeId<"chatThreadCompaction">();
  await testDb.insert(chatThreadCompactions).values({
    firstKeptMessageId: retainedMessageId,
    firstSummarizedMessageId: retainedMessageId,
    id: derivedCompactionId,
    lastSummarizedMessageId: retainedMessageId,
    memoryExtractionDataWorkspaceIds: [targetWorkspaceId],
    preservedTokens: 1,
    promptVersion: 1,
    status: "stale",
    summary: {
      blocked: [],
      constraints: [],
      criticalContext: [],
      done: [],
      goal: "Retained chat",
      inProgress: [],
      keyDecisions: [],
      modifiedFiles: [],
      nextSteps: [],
      readFiles: [],
      version: 1,
    },
    summaryMarkdown: "Retained chat",
    summarizedMessageCount: 1,
    threadId: retainedThread.threadId,
    totalSummarizedMessageCount: 1,
    totalTokens: 1,
  });

  const subagentRun = (readWorkspaceIds: SafeId<"workspace">[]) => ({
    documentScope: "all" as const,
    effort: "standard" as const,
    id: createSafeId<"chatSubagentRun">(),
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    organizationId,
    readWorkspaceIds,
    status: "completed" as const,
    threadId: retainedThread.threadId,
    transcript: [],
    userId: actorUserId,
    workspaceId: retainedWorkspaceId,
  });
  await testDb
    .insert(chatSubagentRuns)
    .values([
      subagentRun([retainedWorkspaceId, targetWorkspaceId]),
      subagentRun([retainedWorkspaceId]),
    ]);

  const retainedDocument = await seedDocument(retainedWorkspaceId);
  const derivedMemoryId = createSafeId<"aiMemory">();
  await testDb.insert(aiMemories).values({
    id: derivedMemoryId,
    organizationId,
    scope: "user",
    userId: actorUserId,
    kind: "instruction",
    content: "Derived matter content",
    dedupKey: "d".repeat(64),
    source: "extracted",
    sourceDataWorkspaceIds: [targetWorkspaceId],
  });
  const derivedSuggestionId = createSafeId<"docxSuggestion">();
  await testDb.insert(docxSuggestions).values({
    id: derivedSuggestionId,
    workspaceId: retainedWorkspaceId,
    entityId: retainedDocument.entityId,
    sourceDataWorkspaceIds: [targetWorkspaceId],
    opPayload: {
      id: "derived-suggestion",
      type: "replaceInBlock",
      blockId: "block-1",
      find: "before",
      replace: "after",
    },
    severity: "medium",
    area: "body",
  });

  fixture = {
    actorUserId,
    contextThreadId,
    dataThreadId: dataThread.threadId,
    derivedCompactionId,
    derivedMemoryId,
    derivedSuggestionId,
    expectedDeletedKeys: [
      actorThread.s3Key,
      otherThread.s3Key,
      dataThread.s3Key,
      createFileKey({
        fileId: sourceFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: pdfFileId,
        mimeType: PDF_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: thumbnailFileId,
        mimeType: "image/webp",
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: keptDraftFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
      createFileKey({
        fileId: docxCheckpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId,
        workspaceId: targetWorkspaceId,
      }),
    ].toSorted(),
    organizationId,
    otherUserId,
    retainedAttachmentKey: retainedThread.s3Key,
    retainedThreadId: retainedThread.threadId,
    retainedWorkspaceId,
    targetWorkspaceId,
    targetFailedCleanupIntentId,
    targetUncertainWriterIntentId,
    targetWriterIntentId,
  };
});

afterAll(async () => {
  await seedReadyOrganizationAuditExport({
    db: testDb,
    userId: fixture.actorUserId,
    organizationId: fixture.organizationId,
  });
  await testDb.transaction(
    async (tx) =>
      await completeOrganizationDeletion({
        deletedBy: fixture.actorUserId,
        organizationId: fixture.organizationId,
        tx: testTransaction(tx),
      }),
  );
  await deleteAccountExports(testDb, fixture.actorUserId);
  await testDb
    .delete(entityDeletionCleanupRequests)
    .where(
      eq(entityDeletionCleanupRequests.organizationId, fixture.organizationId),
    );
  await testDb
    .delete(bufferObjectCleanupIntents)
    .where(
      eq(bufferObjectCleanupIntents.organizationId, fixture.organizationId),
    );
  await testDb
    .delete(user)
    .where(inArray(user.id, [fixture.actorUserId, fixture.otherUserId]));
  await releaseTestDb();
});

describe("workspace deletion", () => {
  test("a stored flow run left running does not keep its matter", async () => {
    const workspaceId = createSafeId<"workspace">();
    const runId = createSafeId<"flowRun">();
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: fixture.organizationId,
      name: "Active flow matter",
      reference: "ACTIVE-FLOW-1",
      status: "active",
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: fixture.actorUserId,
    });
    await testDb.insert(flowRuns).values({
      id: runId,
      workspaceId,
      definitionSnapshot: {
        name: "Active generation",
        steps: [
          {
            kind: "ai",
            name: "Generate",
            prompt: "Generate a summary",
            includeDocuments: false,
          },
        ],
      },
      status: "running",
      startedAt: new Date("2026-01-01T09:00:00Z"),
      currentStepIndex: 0,
      triggerSource: { type: "manual", userId: fixture.actorUserId },
      inputEntityIds: [],
    });
    await testDb.insert(flowRunSteps).values({
      id: createSafeId<"flowRunStep">(),
      workspaceId,
      runId,
      index: 0,
      kind: "ai",
      status: "running",
      startedAt: new Date("2026-01-01T09:00:00Z"),
    });
    const auditEvents: AuditEvent[] = [];

    const result = await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: fixture.actorUserId,
        organizationId: fixture.organizationId,
        unpublishedText: { type: "ask", confirmed: undefined },
        recordAuditEvent: async (_tx, event) => {
          auditEvents.push(...(Array.isArray(event) ? event : [event]));
        },
        workspaceId,
      },
      {
        database: {
          transaction: async (callback) =>
            await testDb.transaction(
              async (tx) => await callback(testTransaction(tx)),
            ),
        },
        enqueueCleanup: async () => {},
        flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      },
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value).toMatchObject({ status: "deleted" });
    }
    expect(auditEvents).toHaveLength(1);
    expect(
      await testDb
        .select({ id: flowRuns.id })
        .from(flowRuns)
        .where(eq(flowRuns.id, runId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ id: flowRunSteps.id })
        .from(flowRunSteps)
        .where(eq(flowRunSteps.runId, runId)),
    ).toEqual([]);
  });

  test("keeps a matter while an OCR run is still running", async () => {
    const workspaceId = createSafeId<"workspace">();
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: fixture.organizationId,
      name: "Active OCR matter",
      reference: "ACTIVE-OCR-1",
      status: "active",
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: fixture.actorUserId,
    });
    const document = await seedDocument(workspaceId);
    const fieldId = createSafeId<"field">();
    const sourceFileId = Bun.randomUUIDv7();
    await testDb.insert(fields).values({
      id: fieldId,
      workspaceId,
      propertyId: document.propertyId,
      entityVersionId: document.entityVersionId,
      content: {
        type: "file",
        version: 1,
        id: sourceFileId,
        fileName: "scan.pdf",
        mimeType: PDF_MIME_TYPE,
        sizeBytes: 10,
        encrypted: false,
        sha256Hex: "c".repeat(64),
        pdfFileId: null,
      },
    });
    const ocrRunId = createSafeId<"documentProcessingRun">();
    await testDb.insert(documentProcessingRuns).values({
      id: ocrRunId,
      organizationId: fixture.organizationId,
      workspaceId,
      entityId: document.entityId,
      entityVersionId: document.entityVersionId,
      fieldId,
      sourceFileId,
      sourceSha256Hex: "c".repeat(64),
      kind: "ocr",
      requestSource: "upload",
      status: "running",
    });
    const auditEvents: AuditEvent[] = [];

    const result = await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: fixture.actorUserId,
        organizationId: fixture.organizationId,
        unpublishedText: { type: "ask", confirmed: undefined },
        recordAuditEvent: async (_tx, event) => {
          auditEvents.push(...(Array.isArray(event) ? event : [event]));
        },
        workspaceId,
      },
      {
        database: {
          transaction: async (callback) =>
            await testDb.transaction(
              async (tx) => await callback(testTransaction(tx)),
            ),
        },
        enqueueCleanup: async () => {},
        flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      },
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value).toEqual({ status: "document-processing-running" });
    }
    expect(auditEvents).toEqual([]);
    expect(
      await testDb
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId)),
    ).toEqual([{ status: "active" }]);
    expect(
      await testDb
        .select({ status: documentProcessingRuns.status })
        .from(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, ocrRunId)),
    ).toEqual([{ status: "running" }]);
  });

  test("atomically removes the complete target while preserving unrelated chats", async () => {
    let projectionOwnerReads = 0;
    const flushWorkspaceSearchRepairs = async () => {
      projectionOwnerReads += 1;
      await testDb.select({ id: organization.id }).from(organization).limit(1);
      return { failed: 0, repaired: 0 };
    };
    const [compactionBefore, threadBefore] = await Promise.all([
      testDb
        .select({
          workspaceIds: chatThreadCompactions.memoryExtractionDataWorkspaceIds,
        })
        .from(chatThreadCompactions)
        .where(eq(chatThreadCompactions.id, fixture.derivedCompactionId)),
      testDb
        .select({
          dataWorkspaceIds: chatThreads.dataWorkspaceIds,
          workspaceId: chatThreads.workspaceId,
        })
        .from(chatThreads)
        .where(eq(chatThreads.id, fixture.retainedThreadId)),
    ]);
    expect(compactionBefore).toEqual([
      { workspaceIds: [fixture.targetWorkspaceId] },
    ]);
    expect(threadBefore).toEqual([
      { dataWorkspaceIds: [], workspaceId: fixture.retainedWorkspaceId },
    ]);

    const auditEvents: AuditEvent[] = [];
    const recordAuditEvent: AuditRecorder = async (_tx, event) => {
      auditEvents.push(...(Array.isArray(event) ? event : [event]));
    };
    const database: WorkspaceDeletionDatabase = {
      transaction: async (callback) =>
        await testDb.transaction(
          async (tx) => await callback(testTransaction(tx)),
        ),
    };
    const result = await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: fixture.actorUserId,
        organizationId: fixture.organizationId,
        unpublishedText: { type: "ask", confirmed: undefined },
        recordAuditEvent,
        workspaceId: fixture.targetWorkspaceId,
      },
      { database, enqueueCleanup: async () => {}, flushWorkspaceSearchRepairs },
    );

    expect(Result.isOk(result)).toBe(true);
    expect(projectionOwnerReads).toBeGreaterThan(0);
    if (Result.isOk(result)) {
      expect(result.value).toEqual({ status: "deleted" });
    }
    expect(auditEvents).toHaveLength(1);
    expect(
      (auditEvents[0] ? auditEventChanges(auditEvents[0]) : null)?.["deleted"]
        ?.old,
    ).toMatchObject({
      id: fixture.targetWorkspaceId,
      status: "active",
    });
    expect(
      await testDb
        .select({ id: aiMemories.id })
        .from(aiMemories)
        .where(eq(aiMemories.id, fixture.derivedMemoryId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ status: bufferObjectCleanupIntents.status })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, fixture.targetWriterIntentId)),
    ).toEqual([{ status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING }]);
    const settledWriter = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [fixture.targetWriterIntentId],
      objectState: "object-deleted",
      safeDb: writerSafeDb,
    });
    expect(Result.isOk(settledWriter)).toBe(true);
    expect(
      await testDb
        .select({ id: bufferObjectCleanupIntents.id })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, fixture.targetWriterIntentId)),
    ).toEqual([]);
    const duplicateSettlement = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [fixture.targetWriterIntentId],
      objectState: "object-deleted",
      safeDb: writerSafeDb,
    });
    expect(Result.isError(duplicateSettlement)).toBe(true);
    const failedCleanup = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [fixture.targetFailedCleanupIntentId],
      objectState: "cleanup-required",
      safeDb: writerSafeDb,
    });
    const uncertainWrite = await settleObjectCleanupIntentsAfterWriter({
      intentIds: [fixture.targetUncertainWriterIntentId],
      objectState: "write-uncertain",
      safeDb: writerSafeDb,
    });
    expect(Result.isOk(failedCleanup)).toBe(true);
    expect(Result.isOk(uncertainWrite)).toBe(true);
    expect(
      await testDb
        .select({
          id: bufferObjectCleanupIntents.id,
          status: bufferObjectCleanupIntents.status,
        })
        .from(bufferObjectCleanupIntents)
        .where(
          inArray(bufferObjectCleanupIntents.id, [
            fixture.targetFailedCleanupIntentId,
            fixture.targetUncertainWriterIntentId,
          ]),
        ),
    ).toEqual(
      expect.arrayContaining([
        {
          id: fixture.targetFailedCleanupIntentId,
          status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
        },
        {
          id: fixture.targetUncertainWriterIntentId,
          status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
        },
      ]),
    );
    expect(
      await testDb
        .select({ status: bufferObjectCleanupIntents.status })
        .from(bufferObjectCleanupIntents)
        .where(
          eq(
            bufferObjectCleanupIntents.workspaceId,
            fixture.retainedWorkspaceId,
          ),
        ),
    ).toEqual([{ status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING }]);
    expect(
      await testDb
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, fixture.targetWorkspaceId)),
    ).toEqual([]);

    const cleanupRows = await testDb
      .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
      .from(entityDeletionCleanupRequests)
      .where(
        eq(
          entityDeletionCleanupRequests.workspaceId,
          fixture.targetWorkspaceId,
        ),
      );
    expect(cleanupRows.flatMap(({ s3Keys }) => s3Keys).toSorted()).toEqual(
      fixture.expectedDeletedKeys,
    );
    expect(
      await testDb
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(eq(chatThreads.id, fixture.dataThreadId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ contextMatterIds: chatThreads.contextMatterIds })
        .from(chatThreads)
        .where(eq(chatThreads.id, fixture.contextThreadId)),
    ).toEqual([{ contextMatterIds: [] }]);
    expect(
      await testDb
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(eq(chatThreads.id, fixture.retainedThreadId)),
    ).toHaveLength(1);
    expect(
      await testDb
        .select({ id: chatThreadCompactions.id })
        .from(chatThreadCompactions)
        .where(eq(chatThreadCompactions.id, fixture.derivedCompactionId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, fixture.retainedThreadId)),
    ).toHaveLength(1);
    const retainedAttachments = await testDb
      .select({ s3Key: userFiles.s3Key })
      .from(userFiles)
      .where(eq(userFiles.s3Key, fixture.retainedAttachmentKey));
    expect(retainedAttachments).toHaveLength(1);
    expect(retainedAttachments).toEqual([
      { s3Key: fixture.retainedAttachmentKey },
    ]);
    expect(
      await testDb
        .select({ id: docxSuggestions.id })
        .from(docxSuggestions)
        .where(eq(docxSuggestions.id, fixture.derivedSuggestionId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ readWorkspaceIds: chatSubagentRuns.readWorkspaceIds })
        .from(chatSubagentRuns)
        .where(eq(chatSubagentRuns.threadId, fixture.retainedThreadId)),
    ).toEqual([{ readWorkspaceIds: [fixture.retainedWorkspaceId] }]);
    expect(
      await testDb
        .select({ lastActiveWorkspaceId: member.lastActiveWorkspaceId })
        .from(member)
        .where(eq(member.organizationId, fixture.organizationId)),
    ).toEqual([
      { lastActiveWorkspaceId: null },
      { lastActiveWorkspaceId: null },
    ]);
  });

  test("rolls back the seal, outbox, and rows when the audit write fails", async () => {
    const workspaceId = createSafeId<"workspace">();
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: fixture.organizationId,
      name: "Rollback matter",
      reference: "ROLLBACK-1",
      status: "active",
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: fixture.actorUserId,
    });
    const attachment = await seedThreadFile({
      organizationId: fixture.organizationId,
      userId: fixture.actorUserId,
      workspaceId,
    });
    const writerIntentId = createSafeId<"pendingUpload">();
    await testDb.insert(bufferObjectCleanupIntents).values({
      id: writerIntentId,
      objectKey: `${fixture.organizationId}/${workspaceId}/rollback-object`,
      organizationId: fixture.organizationId,
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
      workspaceId,
    });
    const database: WorkspaceDeletionDatabase = {
      transaction: async (callback) =>
        await testDb.transaction(
          async (tx) => await callback(testTransaction(tx)),
        ),
    };
    const auditFailure = new Error("audit unavailable");
    const recordAuditEvent: AuditRecorder = async () => {
      throw auditFailure;
    };

    const result = await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: fixture.actorUserId,
        organizationId: fixture.organizationId,
        unpublishedText: { type: "ask", confirmed: undefined },
        recordAuditEvent,
        workspaceId,
      },
      {
        database,
        enqueueCleanup: async () => {},
        flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      },
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toBe(auditFailure);
    }
    expect(
      await testDb
        .select({ status: workspaces.status })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId)),
    ).toEqual([{ status: "active" }]);
    expect(
      await testDb
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(eq(chatThreads.id, attachment.threadId)),
    ).toHaveLength(1);
    expect(
      await testDb
        .select({ id: entityDeletionCleanupRequests.id })
        .from(entityDeletionCleanupRequests)
        .where(eq(entityDeletionCleanupRequests.workspaceId, workspaceId)),
    ).toEqual([]);
    expect(
      await testDb
        .select({ status: bufferObjectCleanupIntents.status })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, writerIntentId)),
    ).toEqual([{ status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING }]);
  });

  test("reports a committed deletion when the search flush afterwards fails", async () => {
    const workspaceId = createSafeId<"workspace">();
    await testDb.insert(workspaces).values({
      id: workspaceId,
      organizationId: fixture.organizationId,
      name: "Flush failure matter",
      reference: "FLUSH-FAIL-1",
      status: "active",
    });
    await testDb.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId,
      userId: fixture.actorUserId,
    });
    const database: WorkspaceDeletionDatabase = {
      transaction: async (callback) =>
        await testDb.transaction(
          async (tx) => await callback(testTransaction(tx)),
        ),
    };
    const flushedWorkspaceIds: string[][] = [];

    const result = await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: fixture.actorUserId,
        organizationId: fixture.organizationId,
        unpublishedText: { type: "ask", confirmed: undefined },
        recordAuditEvent: async () => {},
        workspaceId,
      },
      {
        database,
        enqueueCleanup: async () => {},
        flushWorkspaceSearchRepairs: async (workspaceIds) => {
          flushedWorkspaceIds.push([...workspaceIds]);
          throw new Error("search repair flush unavailable");
        },
      },
    );

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value).toEqual({ status: "deleted" });
    }
    expect(flushedWorkspaceIds).toEqual([[workspaceId]]);
    expect(
      await testDb
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId)),
    ).toEqual([]);
  });

  test("refuses a matter with billing records and leaves it untouched", async () => {
    const database: WorkspaceDeletionDatabase = {
      transaction: async (callback) =>
        await testDb.transaction(
          async (tx) => await callback(testTransaction(tx)),
        ),
    };
    const clientId = createSafeId<"contact">();
    await testDb.insert(contacts).values({
      id: clientId,
      organizationId: fixture.organizationId,
      type: "organization",
      displayName: "Invoice client",
    });
    const seedMatter = async (reference: string) => {
      const workspaceId = createSafeId<"workspace">();
      await testDb.insert(workspaces).values({
        id: workspaceId,
        clientId,
        organizationId: fixture.organizationId,
        name: reference,
        reference,
        status: "active",
      });
      await testDb.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: fixture.actorUserId,
      });
      return workspaceId;
    };
    const invoicedMatterId = await seedMatter("INVOICED-1");
    const lineOnlyMatterId = await seedMatter("LINE-ONLY-1");
    const timeOnlyMatterId = await seedMatter("TIME-ONLY-1");
    const expenseOnlyMatterId = await seedMatter("EXPENSE-ONLY-1");
    // Unbilled work in progress: a draft entry and an expense on no invoice.
    const timeWorkItem = await seedDocument(timeOnlyMatterId);
    const timeEntryId = createSafeId<"timeEntry">();
    await testDb.insert(timeEntries).values({
      id: timeEntryId,
      organizationId: fixture.organizationId,
      workspaceId: timeOnlyMatterId,
      userId: fixture.actorUserId,
      workItemId: timeWorkItem.entityId,
      dateWorked: "2026-08-30",
      timezoneId: "Europe/Prague",
      durationMinutes: 30,
      billedMinutes: 30,
      rateAtEntry: cents(100),
      currency: "EUR",
      narrative: "Unbilled matter work",
    });
    const expenseItem = await seedDocument(expenseOnlyMatterId);
    const expenseId = createSafeId<"expense">();
    await testDb.insert(expenses).values({
      id: expenseId,
      organizationId: fixture.organizationId,
      workspaceId: expenseOnlyMatterId,
      userId: fixture.actorUserId,
      matterId: expenseItem.entityId,
      dateIncurred: "2026-08-30",
      amount: cents(100),
      currency: "EUR",
      category: "filing_fee",
      description: "Unbilled matter expense",
    });
    const refusedMatterIds = [
      invoicedMatterId,
      lineOnlyMatterId,
      timeOnlyMatterId,
      expenseOnlyMatterId,
    ];
    const invoiceId = createSafeId<"invoice">();
    await testDb.insert(invoices).values({
      id: invoiceId,
      organizationId: fixture.organizationId,
      workspaceId: invoicedMatterId,
      invoiceNumber: `INV-RETAINED-${invoiceId}`,
      invoiceDate: "2026-10-01",
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    });
    // A client invoice names no matter; it bills one only through its line.
    const clientInvoiceId = createSafeId<"invoice">();
    await testDb.insert(invoices).values({
      id: clientInvoiceId,
      organizationId: fixture.organizationId,
      clientId,
      workspaceId: null,
      invoiceNumber: `INV-RETAINED-${clientInvoiceId}`,
      invoiceDate: "2026-10-01",
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    });
    await testDb.insert(invoiceLines).values({
      id: createSafeId<"invoiceLine">(),
      organizationId: fixture.organizationId,
      workspaceId: lineOnlyMatterId,
      invoiceId: clientInvoiceId,
      position: 0,
      description: "Legal services",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(100),
      vatAmount: cents(21),
      grossAmount: cents(121),
      source: "manual",
    });
    const auditEvents: AuditEvent[] = [];

    for (const workspaceId of refusedMatterIds) {
      const result = await executeAuthorizedWorkspaceDeletion(
        {
          actorUserId: fixture.actorUserId,
          organizationId: fixture.organizationId,
          unpublishedText: { type: "ask", confirmed: undefined },
          recordAuditEvent: async (_tx, event) => {
            auditEvents.push(...(Array.isArray(event) ? event : [event]));
          },
          workspaceId,
        },
        {
          database,
          enqueueCleanup: async () => {},
          flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        },
      );

      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        const { error } = result;
        expect(error).toBeInstanceOf(WorkspaceBillingHistoryError);
        expect(
          error instanceof WorkspaceBillingHistoryError ? error.message : null,
        ).toBe(
          "This matter has time, expenses or invoices and cannot be deleted. Archive it to keep its billing records intact.",
        );
      }
    }
    expect(auditEvents).toEqual([]);
    expect(
      await testDb
        .select({ id: workspaces.id, status: workspaces.status })
        .from(workspaces)
        .where(inArray(workspaces.id, refusedMatterIds)),
    ).toEqual(
      expect.arrayContaining(
        refusedMatterIds.map((id) => ({ id, status: "active" })),
      ),
    );
    expect(
      await testDb.$count(
        invoiceLines,
        eq(invoiceLines.invoiceId, clientInvoiceId),
      ),
    ).toBe(1);
    expect(await testDb.$count(invoices, eq(invoices.id, invoiceId))).toBe(1);
    expect(
      await testDb
        .select({
          workspaceId: timeEntries.workspaceId,
          workItemId: timeEntries.workItemId,
          billedMinutes: timeEntries.billedMinutes,
          rateAtEntry: timeEntries.rateAtEntry,
        })
        .from(timeEntries)
        .where(eq(timeEntries.id, timeEntryId)),
    ).toEqual([
      {
        workspaceId: timeOnlyMatterId,
        workItemId: timeWorkItem.entityId,
        billedMinutes: 30,
        rateAtEntry: cents(100),
      },
    ]);
    expect(
      await testDb
        .select({
          workspaceId: expenses.workspaceId,
          matterId: expenses.matterId,
          amount: expenses.amount,
        })
        .from(expenses)
        .where(eq(expenses.id, expenseId)),
    ).toEqual([
      {
        workspaceId: expenseOnlyMatterId,
        matterId: expenseItem.entityId,
        amount: cents(100),
      },
    ]);
  });

  test("refuses a matter whose chats or subagent runs a hold on another matter retains", async () => {
    const database: WorkspaceDeletionDatabase = {
      transaction: async (callback) =>
        await testDb.transaction(
          async (tx) => await callback(testTransaction(tx)),
        ),
    };
    const { actorUserId, organizationId } = fixture;
    const seedMatter = async (reference: string) => {
      const workspaceId = createSafeId<"workspace">();
      await testDb.insert(workspaces).values({
        id: workspaceId,
        organizationId,
        name: reference,
        reference,
        status: "active",
      });
      await testDb.insert(workspaceMembers).values({
        id: createSafeId<"workspaceMember">(),
        workspaceId,
        userId: actorUserId,
      });
      return workspaceId;
    };
    const seedThread = async (workspaceId: SafeId<"workspace"> | null) => {
      const threadId = createSafeId<"chatThread">();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId,
        title: "Thread",
        userId: actorUserId,
        workspaceId,
      });
      return threadId;
    };
    const seedRun = async ({
      readWorkspaceIds,
      threadId,
      workspaceId,
    }: {
      readWorkspaceIds: SafeId<"workspace">[];
      threadId: SafeId<"chatThread">;
      workspaceId: SafeId<"workspace"> | null;
    }) => {
      const id = createSafeId<"chatSubagentRun">();
      await testDb.insert(chatSubagentRuns).values({
        documentScope: "all",
        effort: "standard",
        id,
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        organizationId,
        readWorkspaceIds,
        status: "completed",
        threadId,
        transcript: [],
        userId: actorUserId,
        workspaceId,
      });
      return id;
    };
    const deleteMatter = async (workspaceId: SafeId<"workspace">) =>
      await executeAuthorizedWorkspaceDeletion(
        {
          actorUserId,
          organizationId,
          recordAuditEvent: async () => {},
          unpublishedText: { type: "ask", confirmed: undefined },
          workspaceId,
        },
        {
          database,
          enqueueCleanup: async () => {},
          flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        },
      );

    const heldMatterId = await seedMatter("HELD-1");
    const holdId = createSafeId<"legalHold">();
    await testDb.insert(legalHolds).values({
      id: holdId,
      organizationId,
      scopeType: "matter",
      workspaceId: heldMatterId,
      placedBy: actorUserId,
      reason: "Preserve matter evidence",
    });

    // A run in the matter's own chat read the held matter.
    const chatRunMatterId = await seedMatter("CHAT-RUN-1");
    const chatRunThreadId = await seedThread(chatRunMatterId);
    const chatRunId = await seedRun({
      readWorkspaceIds: [chatRunMatterId, heldMatterId],
      threadId: chatRunThreadId,
      workspaceId: chatRunMatterId,
    });
    // A run that ran in the matter, from a chat of no matter, read the held
    // one; the matter's foreign key would cascade it.
    const matterRunMatterId = await seedMatter("MATTER-RUN-1");
    const globalThreadId = await seedThread(null);
    const matterRunId = await seedRun({
      readWorkspaceIds: [heldMatterId],
      threadId: globalThreadId,
      workspaceId: matterRunMatterId,
    });
    const refusedMatterIds = [chatRunMatterId, matterRunMatterId];
    for (const workspaceId of refusedMatterIds) {
      const result = await deleteMatter(workspaceId);
      const error = Result.isError(result) ? result.error : null;
      expect(error).toBeInstanceOf(LegalHoldActiveError);
      expect(
        error instanceof LegalHoldActiveError
          ? error.holds.map((hold) => hold.id)
          : null,
      ).toEqual([holdId]);
    }
    expect(
      await testDb
        .select({ id: workspaces.id, status: workspaces.status })
        .from(workspaces)
        .where(inArray(workspaces.id, refusedMatterIds)),
    ).toEqual(
      expect.arrayContaining(
        refusedMatterIds.map((id) => ({ id, status: "active" })),
      ),
    );
    expect(
      await testDb.$count(
        chatSubagentRuns,
        inArray(chatSubagentRuns.id, [chatRunId, matterRunId]),
      ),
    ).toBe(2);
    expect(
      await testDb.$count(chatThreads, eq(chatThreads.id, chatRunThreadId)),
    ).toBe(1);

    // Nothing of this matter is held: it goes, and a held matter's run that
    // read it stays.
    const readMatterId = await seedMatter("READ-1");
    const readThreadId = await seedThread(readMatterId);
    const readMatterRunId = await seedRun({
      readWorkspaceIds: [readMatterId],
      threadId: readThreadId,
      workspaceId: readMatterId,
    });
    const heldThreadId = await seedThread(heldMatterId);
    const heldRunId = await seedRun({
      readWorkspaceIds: [heldMatterId, readMatterId],
      threadId: heldThreadId,
      workspaceId: heldMatterId,
    });
    const deleted = await deleteMatter(readMatterId);
    expect(Result.isError(deleted)).toBe(false);
    expect(
      await testDb.$count(workspaces, eq(workspaces.id, readMatterId)),
    ).toBe(0);
    expect(
      await testDb
        .select({ id: chatSubagentRuns.id })
        .from(chatSubagentRuns)
        .where(inArray(chatSubagentRuns.id, [readMatterRunId, heldRunId])),
    ).toEqual([{ id: heldRunId }]);
    expect(
      await testDb.$count(chatThreads, eq(chatThreads.id, readThreadId)),
    ).toBe(0);

    await testDb
      .update(legalHolds)
      .set({
        releasedAt: new Date(createTestClock().now()),
        releasedBy: actorUserId,
        releaseReason: "Matter closed",
      })
      .where(eq(legalHolds.id, holdId));
    for (const workspaceId of refusedMatterIds) {
      expect(Result.isError(await deleteMatter(workspaceId))).toBe(false);
    }
  });
});
