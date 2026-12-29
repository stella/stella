// A write starts follow-up work it does not wait for, and names the scheduler
// task that does the same work from the committed rows. Each test here commits
// the write, never starts the follow-up, runs the named task and reads the
// result.

import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatThreadSearchDocuments,
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createContactHandler } from "@/api/handlers/contacts/create";
import { createEntitiesHandler } from "@/api/handlers/entities/create";
import { createDuplicateEntity } from "@/api/handlers/entities/duplicate";
import type { DuplicateEntityDependencies } from "@/api/handlers/entities/duplicate";
import { createSearchSummaryChatThread } from "@/api/handlers/search/ai";
import { createWorkspaceContactHandler } from "@/api/handlers/workspaces/contacts/create";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import {
  FILE_DERIVATIVE_KIND,
  FILE_DERIVATIVE_REQUEUE_OUTCOME,
} from "@/api/lib/file-derivative-queue";
import type { requeueFileDerivative } from "@/api/lib/file-derivative-queue";
import {
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createFileKey } from "@/api/lib/files/utils";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createDispatchNativeExtractionTask,
  DISPATCH_NATIVE_EXTRACTION_TASK,
} from "@/api/lib/scheduler/tasks/document-processing-native-extraction";
import {
  createRepairFileDerivativesTask,
  REPAIR_FILE_DERIVATIVES_TASK,
} from "@/api/lib/scheduler/tasks/file-derivative-repair";
import {
  REPAIR_CHAT_SEARCH_INDEX_TASK,
  repairChatSearchIndex,
} from "@/api/lib/scheduler/tasks/search-chat-index";
import {
  REPAIR_SEARCH_PROJECTIONS_TASK,
  repairSearchProjections,
} from "@/api/lib/scheduler/tasks/search-projection-repair";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { requestNativeExtractionRuns } from "@/api/lib/search/process-extraction";
import {
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-queue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import {
  executeRowsDatabase,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { matterActor } from "@/api/tests/helpers/rls-matter-actor";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const DUE_AT = new Date("2026-12-24T00:00:00Z");

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;

// A task reads every owed row, also another test's: each test compares the
// outcome of its own rows only.
// timeout: initializes the PGlite schema
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
}, 120_000);

afterAll(releaseRlsFixture);

const recordAuditEvent: AuditRecorder = async () => undefined;

const memberDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const saved = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("The write was refused", result.error)
    : result.value;

const runTask = async (name: string, task: SchedulerTask): Promise<void> => {
  const outcome = await task({
    db,
    dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
    job: createLeasedSchedulerJobFixture({
      id: `test.${name}`,
      task: name,
      nextRunAt: DUE_AT,
    }),
    logger,
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });
  if (outcome !== undefined) {
    saved(outcome);
  }
};

test("the projection repair indexes a new document, contact and party", async () => {
  const documentName = "Kupní smlouva Lipová";
  const contactName = "Ludmila Hrubešová";
  const { entityId, contactId } = await withLostCommitEffects(async () => {
    const document = saved(
      await Result.gen(() =>
        createEntitiesHandler({
          safeDb: memberDb(),
          workspaceId: ids.wsA1,
          userId: ids.userA1,
          recordAuditEvent,
          body: { name: documentName },
        }),
      ),
    );
    const contact = saved(
      await Result.gen(() =>
        createContactHandler({
          safeDb: memberDb(),
          organizationId: ids.orgA,
          userId: ids.userA1,
          recordAuditEvent,
          body: { type: "person", displayName: contactName },
        }),
      ),
    );
    saved(
      await Result.gen(() =>
        createWorkspaceContactHandler({
          safeDb: memberDb(),
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          recordAuditEvent,
          body: { contactId: contact.id, role: "witness" },
        }),
      ),
    );
    return { entityId: document.entityId, contactId: contact.id };
  });
  const sources = [entityId, contactId, ids.wsA1];
  const found = async () => {
    const { rows } = await testDb.execute<{ id: string }>(sql`
      SELECT entity_id::text AS id FROM search_documents
      WHERE entity_id = ${entityId} AND title = ${documentName}
      UNION ALL
      SELECT contact_id::text FROM contact_search_documents
      WHERE contact_id = ${contactId} AND title = ${contactName}
      UNION ALL
      SELECT workspace_id::text FROM workspace_search_documents
      WHERE workspace_id = ${ids.wsA1}
        AND strpos(searchable_text, ${contactName}) > 0
    `);
    return rows.map(({ id }) => id);
  };
  const owed = async () =>
    await testDb
      .select({ id: searchProjectionRepairQueue.sourceId })
      .from(searchProjectionRepairQueue)
      .where(inArray(searchProjectionRepairQueue.sourceId, sources));
  expect(await found()).toEqual([]);
  expect(new Set((await owed()).map(({ id }) => id))).toEqual(new Set(sources));

  await runTask(REPAIR_SEARCH_PROJECTIONS_TASK, repairSearchProjections);

  expect(await found()).toEqual(sources);
  expect(await owed()).toEqual([]);
});

test.each<[string, SchedulerTask]>([
  [REPAIR_SEARCH_PROJECTIONS_TASK, repairSearchProjections],
  [REPAIR_CHAT_SEARCH_INDEX_TASK, repairChatSearchIndex],
])("%s indexes a new chat and its messages", async (name, task) => {
  const title = "Výpověď nájmu";
  const summary = "Tříměsíční výpovědní doba";
  const created = await withLostCommitEffects(
    async () =>
      await createSearchSummaryChatThread({
        runTarget: CHAT_CLOUD_RUN_TARGET,
        accessibleWorkspaceIds: [ids.wsA1],
        grantedScopes: undefined,
        organizationId: ids.orgA,
        safeDb: memberDb(),
        scopedDb: executeRowsScopedDb(
          createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        userId: ids.userA1,
        recordAuditEvent,
        search: async () =>
          Result.ok({
            chatCoverage: "complete",
            facets: { editor: [], mimeType: [], type: [], workspace: [] },
            hits: [],
            nextCursor: null,
            totalCount: 0,
          }),
        body: {
          citations: [],
          editedByUserIds: [],
          limit: 5,
          mimeTypes: [],
          query: "nájem",
          sendMode: "rawOverride",
          summary,
          title,
          types: [],
          workspaceIds: [ids.wsA1],
        },
      }),
  );
  if (!("threadId" in created)) {
    panic("The chat was not created", created);
  }
  const { threadId } = created;
  const threadDocuments = async () =>
    await testDb
      .select({ title: chatThreadSearchDocuments.title })
      .from(chatThreadSearchDocuments)
      .where(eq(chatThreadSearchDocuments.threadId, threadId));
  const messagesFound = async (words: string) => {
    const { rows } = await testDb.execute<{ role: string }>(sql`
      SELECT role FROM chat_message_search_documents
      WHERE thread_id = ${threadId} AND strpos(searchable_text, ${words}) > 0
    `);
    return rows.map(({ role }) => role);
  };
  expect(await threadDocuments()).toEqual([]);
  expect(await messagesFound(summary)).toEqual([]);

  await runTask(name, task);

  expect(await threadDocuments()).toEqual([{ title }]);
  expect(await messagesFound("nájem")).toEqual(["user"]);
  expect(await messagesFound(summary)).toEqual(["assistant"]);
});

/** Stores a document and duplicates it; no work the copy requests starts. */
const duplicateDocument = async (mimeType: string) => {
  const fake = startFakeS3();
  try {
    const entityId = createSafeId<"entity">();
    const entityVersionId = createSafeId<"entityVersion">();
    const fileId = allocateFileObject();
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Příloha č. 1",
    });
    await testDb
      .insert(entityVersions)
      .values({ id: entityVersionId, workspaceId: ids.wsA1, entityId });
    await testDb
      .update(entities)
      .set({ currentVersionId: entityVersionId })
      .where(eq(entities.id, entityId));
    await testDb.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId: ids.filePropertyA1,
      entityVersionId,
      content: {
        version: 1,
        type: "file",
        id: fileId,
        fileName: "priloha-1",
        mimeType,
        sizeBytes: 12,
        encrypted: false,
        sha256Hex: "a".repeat(64),
        pdfFileId: null,
      },
    });
    fake.put(
      envBase.S3_BUCKET,
      createFileKey({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        fileId,
        mimeType,
      }),
      new TextEncoder().encode("stored bytes"),
      mimeType,
    );
    const duplicate = createDuplicateEntity({
      enqueueDocumentProcessingRun: async () => undefined,
      enqueueEntitySearchRepairs,
      fileUsageDb:
        asTestRaw<NonNullable<DuplicateEntityDependencies["fileUsageDb"]>>(
          testDb,
        ),
      enqueueWorkspaceSearchRepairs,
      flushEntitySearchRepairs: async () =>
        await Promise.resolve({ failed: 0, repaired: 0 }),
      flushWorkspaceSearchRepairs: async () =>
        await Promise.resolve({ failed: 0, repaired: 0 }),
      lockCopyPublicationIntentsInTransaction,
      requestNativeExtractionRuns,
      retirePublishedCopyIntentsInTransaction,
    });
    const response = await withLostCommitEffects(
      async () =>
        await duplicate.handler(
          createTestHandlerContext<Parameters<typeof duplicate.handler>[0]>({
            ...matterActor({ testDb, ids }).context({
              method: "POST",
              route: "/v1/entities/:workspaceId/duplicate",
            }),
            params: { workspaceId: ids.wsA1 },
            body: { entityId },
          }),
        ),
    );
    if (!("entityId" in response) || response.fieldId === null) {
      return panic("The document was not duplicated", response);
    }
    return { entityId: response.entityId, fieldId: response.fieldId };
  } finally {
    fake.stop();
  }
};

test("the derivative repair queues a copied image's PDF and thumbnail", async () => {
  const { entityId, fieldId } = await duplicateDocument("image/png");
  const requeued: Parameters<typeof requeueFileDerivative>[0][] = [];
  const repair = createRepairFileDerivativesTask({
    requeue: async (file) => {
      if (file.entityId === entityId) {
        requeued.push(file);
      }
      return await Promise.resolve(FILE_DERIVATIVE_REQUEUE_OUTCOME.REQUEUED);
    },
  });

  // The task leaves a new version to the queue's own attempts first.
  await runTask(REPAIR_FILE_DERIVATIVES_TASK, repair);
  expect(requeued).toEqual([]);
  await testDb
    .update(entityVersions)
    .set({ createdAt: sql`now() - interval '1 hour'` })
    .where(eq(entityVersions.entityId, entityId));
  await runTask(REPAIR_FILE_DERIVATIVES_TASK, repair);

  const file = {
    entityId,
    fieldId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  };
  expect(requeued).toEqual([
    { ...file, kind: FILE_DERIVATIVE_KIND.PDF },
    { ...file, kind: FILE_DERIVATIVE_KIND.THUMBNAIL },
  ]);
});

test("the extraction dispatch hands over a copied document's run", async () => {
  const { fieldId } = await duplicateDocument(DOCX_MIME_TYPE);
  const [requested] = await testDb
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.fieldId, fieldId));
  const runId = requested?.id ?? panic("No run was requested");
  const handedOver: Parameters<typeof enqueueDocumentProcessingRun>[0][] = [];

  await runTask(
    DISPATCH_NATIVE_EXTRACTION_TASK,
    createDispatchNativeExtractionTask(
      async (id) => {
        handedOver.push(id);
        await Promise.resolve();
      },
      async () =>
        await Promise.resolve({ attempted: 0, failed: 0, moreQueued: false }),
    ),
  );

  expect(handedOver.filter((id) => id === runId)).toEqual([runId]);
});
