// A write records the work it still owes with its own commit. Each test commits
// a real write whose process ends there, runs the scheduler task afterwards
// and reads the work done, once.

import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  commentMentions,
  comments,
  entities,
  entityVersions,
  flowDefinitions,
  flowRuns,
  legalListItemComments,
  legalListItems,
  legalLists,
  mcpConnectors,
  mcpOAuthClients,
  mcpUserConnections,
  notifications,
  owedWork,
  taskAssignees,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import deleteMcpConnection from "@/api/handlers/mcp-connectors/delete-connection";
import addAssignee from "@/api/handlers/tasks/assignees/add";
import createTaskComment from "@/api/handlers/tasks/comments/create";
import presignUpload from "@/api/handlers/uploads/create";
import finalizeUpload from "@/api/handlers/uploads/update";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { createVersionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import { LEGAL_LISTS_FEATURE_ID } from "@/api/lib/feature-access/registry";
import * as flowQueue from "@/api/lib/flows/flow-run-queue";
import {
  defineOwedWork,
  drainOwedWork,
  OWED_WORK_MAX_ATTEMPTS,
  oweWork,
  runOwedWork,
} from "@/api/lib/idempotency/owed-work";
import { removeMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import type {
  McpTokenRevocationOutcome,
  RevocableMcpConnection,
} from "@/api/lib/mcp-upstream/revocation";
import { createTokenRevocationWork } from "@/api/lib/mcp-upstream/token-revocation-work";
import { logger } from "@/api/lib/observability/logger";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createOwedWorkTask,
  OWED_WORKS,
  RUN_OWED_WORK_TASK,
} from "@/api/lib/scheduler/tasks/owed-work";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { grantedFeatureSnapshot } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  connectOwner,
  disconnectOwner,
} from "@/api/tests/helpers/owner-connection";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { tokenRevocationFixture } from "@/api/tests/helpers/token-revocation";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
const DUE_AT = new Date("2026-12-24T00:00:00Z");

let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;

// timeout: starting the test database initializes the PGlite schema
testState.beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

testState.beforeAll(() => {
  store = startFakeS3();
});

beforeEach(async () => {
  // Organizations, people and matters of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  connectOwner(null);
});

afterEach(async () => {
  disconnectOwner();
  await testDb.delete(owedWork);
});

afterAll(async () => {
  store.stop();
  await releaseTestDb();
});

const featureAccessSnapshot = () =>
  grantedFeatureSnapshot({ organizationId: ids.orgA, userId: ids.userA1 }, [
    LEGAL_LISTS_FEATURE_ID,
  ]);

const memberDb = () =>
  asTestRaw<SafeDb>(
    createMembershipSafeDb(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
      serverValidatedWorkspaceIds: [ids.wsA1],
      featureAccessSnapshot: featureAccessSnapshot(),
    }),
  );

const member = () => ({
  audit: async () => undefined,
  getAccessibleWorkspaces: async () => [
    { id: ids.wsA1, status: "active" as const },
  ],
  getActiveWorkspaceIds: async () => [ids.wsA1],
  getWorkspaceAccess: async () => ({
    id: ids.wsA1,
    status: "active" as const,
  }),
  safeDb: memberDb(),
  scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  session: { activeOrganizationId: ids.orgA },
  featureAccessSnapshot: featureAccessSnapshot(),
  user: { id: ids.userA1 },
  workspaceId: ids.wsA1,
});

const owed = async (sourceId: string) =>
  await testDb
    .select({ kind: owedWork.kind, attempts: owedWork.attempts })
    .from(owedWork)
    .where(eq(owedWork.sourceId, sourceId));

/** Runs the task once the time its first holder had is over. */
const runDue = async (task = createOwedWorkTask()): Promise<void> => {
  await testDb
    .update(owedWork)
    .set({ runAt: sql`now() - interval '1 minute'` });
  await task({
    db: executeRowsDatabase(testDb),
    dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
    job: createLeasedSchedulerJobFixture({
      id: `test.${RUN_OWED_WORK_TASK}`,
      task: RUN_OWED_WORK_TASK,
      nextRunAt: DUE_AT,
    }),
    logger,
    payload: null,
    runId: createSafeId<"schedulerJobRun">(),
    scheduleContinuation: () => undefined,
    signal: new AbortController().signal,
  });
};

type UploadPurpose =
  | { purpose: "entity_create"; propertyId: SafeId<"property"> }
  | { purpose: "entity_version"; entityId: SafeId<"entity"> };

/** Uploads a document of `words`; the process ends with its commit. */
const upload = async (purpose: UploadPurpose, words: string) => {
  const bytes = Buffer.from(
    await minimalDocx(`<w:p><w:r><w:t>${words}</w:t></w:r></w:p>`),
  );
  const grant = await presignUpload.handler(
    createTestHandlerContext<Parameters<typeof presignUpload.handler>[0]>({
      ...member(),
      body: {
        ...purpose,
        name: "Nájem.docx",
        mimeType: DOCX_MIME_TYPE,
        size: bytes.byteLength,
        sha256Hex: sha256Hex(bytes),
      },
    }),
  );
  if (!("uploadId" in grant)) {
    return panic("The upload was refused", grant);
  }
  const put = await fetch(grant.url, {
    method: "PUT",
    body: bytes,
    headers: grant.headers,
  });
  expect(put.status).toBe(200);
  const answer = await withLostCommitEffects(
    async () =>
      await finalizeUpload.handler(
        createTestHandlerContext<Parameters<typeof finalizeUpload.handler>[0]>({
          ...member(),
          params: {
            workspaceId: ids.wsA1,
            uploadId: toSafeId<"pendingUpload">(grant.uploadId),
          },
        }),
      ),
  );
  if (
    !("finalizedResult" in answer) ||
    answer.finalizedResult.type === "agent_skill"
  ) {
    return panic("The upload was not finalized", answer);
  }
  return answer.finalizedResult.entityId;
};

const newDocument = async (words: string) =>
  await upload(
    { purpose: "entity_create", propertyId: ids.filePropertyA1 },
    words,
  );

test("a flow an upload triggers starts later, once", async () => {
  const definitionId = createSafeId<"flowDefinition">();
  await testDb.insert(flowDefinitions).values({
    id: definitionId,
    organizationId: ids.orgA,
    name: "Shrnutí nahraných smluv",
    steps: [
      {
        kind: "ai",
        name: "Shrnutí",
        prompt: "Shrň smlouvu.",
        includeDocuments: true,
      },
    ],
    trigger: { type: "file-upload", workspaceIds: null, fileExtensions: null },
    enabled: true,
    createdByUserId: ids.userA1,
  });
  const queue = spyOn(flowQueue, "enqueueFlowStep").mockImplementation(
    committedEnqueue("enqueueFlowStep", async () => {}),
  );
  const runs = async () =>
    await testDb
      .select({ id: flowRuns.id })
      .from(flowRuns)
      .where(eq(flowRuns.definitionId, definitionId));
  try {
    const entityId = await newDocument("Smlouva o nájmu");
    expect(await runs()).toEqual([]);
    expect(await owed(entityId)).toEqual([
      { kind: "upload_flows", attempts: 0 },
    ]);

    await runDue();

    const started = await runs();
    expect(started).toHaveLength(1);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(await owed(entityId)).toEqual([]);

    // The process ended after the start and before the row was removed.
    await testDb.transaction(async (tx) => {
      await oweWork(testTransaction(tx), {
        kind: "upload_flows",
        sourceId: entityId,
        organizationId: ids.orgA,
        payload: { entityId, workspaceId: ids.wsA1, fileName: "Nájem.docx" },
      });
    });
    await runDue();
    expect(await runs()).toEqual(started);
  } finally {
    queue.mockRestore();
  }
});

test("a version gets its word counts later", async () => {
  const entityId = await newDocument("Nájemné činí deset tisíc korun");
  await upload(
    { purpose: "entity_version", entityId },
    "Nájemné činí dvanáct tisíc korun",
  );
  const latest = async () => {
    const [row] = await testDb
      .select({
        id: entityVersions.id,
        added: entityVersions.diffWordsAdded,
        removed: entityVersions.diffWordsRemoved,
      })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          eq(entityVersions.versionNumber, 2),
        ),
      );
    return row ?? panic("The version was not stored");
  };
  const saved = await latest();
  expect(saved).toMatchObject({ added: null, removed: null });
  expect(await owed(saved.id)).toEqual([{ kind: "version_diff", attempts: 0 }]);

  await runDue(
    createOwedWorkTask({
      version_diff: createVersionDiffWork((options) =>
        createRootScopedDb(
          options,
          markRlsDatabase(executeRowsDatabase(testDb)),
        ),
      ),
    }),
  );

  expect(await latest()).toEqual({ id: saved.id, added: 1, removed: 1 });
  expect(await owed(saved.id)).toEqual([]);
});

test("work outlives the person who caused it only where it is the matter's", async () => {
  const departed = mintAuthProviderId<"user">();
  await testDb.insert(user).values({
    id: departed,
    name: "Departed",
    email: `${departed}@example.test`,
  });
  const entityId = await newDocument("Nájemné činí deset tisíc korun");
  await upload(
    { purpose: "entity_version", entityId },
    "Nájemné činí dvanáct tisíc korun",
  );
  await testDb
    .update(owedWork)
    .set({
      payload: sql`jsonb_set(${owedWork.payload}, '{userId}', to_jsonb(${departed}::text))`,
    })
    .where(eq(owedWork.kind, "version_diff"));
  const taskId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: taskId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Zkontrolovat smlouvu",
    createdBy: ids.userA1,
  });
  const assignmentId = createSafeId<"taskAssignee">();
  await testDb.insert(taskAssignees).values({
    id: assignmentId,
    workspaceId: ids.wsA1,
    entityId: taskId,
    userId: ids.userA1,
    role: "assignee",
  });
  const writeId = Bun.randomUUIDv7();
  await testDb.transaction(async (tx) => {
    await oweWork(testTransaction(tx), {
      kind: "task_assigned",
      sourceId: writeId,
      organizationId: ids.orgA,
      payload: {
        writeId,
        actorUserId: departed,
        workspaceId: ids.wsA1,
        assignmentIds: [assignmentId],
      },
    });
  });

  await runDue(
    createOwedWorkTask({
      version_diff: createVersionDiffWork((options) =>
        createRootScopedDb(
          options,
          markRlsDatabase(executeRowsDatabase(testDb)),
        ),
      ),
    }),
  );

  expect(
    await testDb
      .select({
        added: entityVersions.diffWordsAdded,
        removed: entityVersions.diffWordsRemoved,
      })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          eq(entityVersions.versionNumber, 2),
        ),
      ),
  ).toEqual([{ added: 1, removed: 1 }]);
  expect(
    await testDb.$count(notifications, eq(notifications.entityId, taskId)),
  ).toBe(0);
  expect(await testDb.$count(owedWork)).toBe(0);
});

test("a colleague a comment mentions is told later, once", async () => {
  const listId = createSafeId<"legalList">();
  const itemEntityId = createSafeId<"entity">();
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
  const [colleague = panic("Missing colleague")] = await testDb
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, ids.userA2));
  await testDb.insert(legalLists).values({
    id: listId,
    workspaceId: ids.wsA1,
    name: "Chronologie",
    status: "active",
    createdBy: ids.userA1,
  });
  await testDb.insert(entities).values({
    id: itemEntityId,
    workspaceId: ids.wsA1,
    kind: "task",
    listItemType: "fact",
    name: "Podpis smlouvy",
    createdBy: ids.userA1,
    agendaKind: "task",
    status: "open",
    priority: "none",
    agendaSource: "manual",
  });
  await testDb.insert(legalListItems).values({
    entityId: itemEntityId,
    workspaceId: ids.wsA1,
    listId,
    position: "a",
    addedBy: ids.userA1,
  });

  const commentId = createSafeId<"legalListItemComment">();
  const owe = async () =>
    await testDb.transaction(async (tx) => {
      await oweWork(testTransaction(tx), {
        kind: "list_comment_mention",
        sourceId: commentId,
        organizationId: ids.orgA,
        payload: { commentId, workspaceId: ids.wsA1 },
      });
    });
  await testDb.insert(legalListItemComments).values({
    id: commentId,
    workspaceId: ids.wsA1,
    listId,
    itemEntityId,
    body: `@${colleague.email} prosím ověřit datum`,
    authorId: ids.userA1,
  });
  await owe();
  const told = async () =>
    await testDb
      .select({ userId: notifications.userId, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.idempotencyKey, `mention:${commentId}`));
  expect(await told()).toEqual([]);

  await runDue();

  expect(await told()).toEqual([{ userId: ids.userA2, kind: "mention" }]);
  expect(await owed(commentId)).toEqual([]);

  // The process ended after the notification and before the row was removed.
  await owe();
  await runDue();
  expect(await told()).toHaveLength(1);
});

test("a colleague made the assignee is told later, once, unless it was taken back", async () => {
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
  const assign = async () => {
    const taskId = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id: taskId,
      workspaceId: ids.wsA1,
      kind: "task",
      name: "Zkontrolovat smlouvu",
      createdBy: ids.userA1,
    });
    const answer = await withLostCommitEffects(
      async () =>
        await addAssignee.handler(
          createTestHandlerContext<Parameters<typeof addAssignee.handler>[0]>({
            ...member(),
            body: { taskId, userId: ids.userA2 },
          }),
        ),
    );
    expect(answer).toEqual({ success: true });
    return taskId;
  };
  const told = async (taskId: SafeId<"entity">) =>
    await testDb
      .select({ userId: notifications.userId, kind: notifications.kind })
      .from(notifications)
      .where(eq(notifications.entityId, taskId));
  const kept = await assign();
  const takenBack = await assign();
  await testDb
    .delete(taskAssignees)
    .where(eq(taskAssignees.entityId, takenBack));
  expect(await told(kept)).toEqual([]);
  const recorded = await testDb
    .select()
    .from(owedWork)
    .where(eq(owedWork.kind, "task_assigned"));
  expect(recorded).toHaveLength(2);

  await runDue();

  expect(await told(kept)).toEqual([
    { userId: ids.userA2, kind: "task_assigned" },
  ]);
  expect(await told(takenBack)).toEqual([]);
  expect(
    await testDb.$count(owedWork, eq(owedWork.kind, "task_assigned")),
  ).toBe(0);

  // The process ended after the notification and before the row was removed.
  await testDb.insert(owedWork).values(recorded);
  await runDue();
  expect(await told(kept)).toHaveLength(1);
});

test("a removed connection's tokens are revoked later, until the provider agrees", async () => {
  const connectorId = createSafeId<"mcpConnector">();
  const connectionId = createSafeId<"mcpUserConnection">();
  const stored = {
    accessTokenEncrypted: Buffer.from([0, 255, 1, 128]),
    accessTokenIv: Buffer.from([1, 2, 3]),
    refreshTokenEncrypted: Buffer.from([254, 7]),
    refreshTokenIv: Buffer.from([4, 5, 6]),
  };
  const authorizationServerUrl = "https://auth.example.test";
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    slug: `removed-${connectorId}`,
    organizationId: ids.orgA,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "oauth2",
  });
  await testDb.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId: ids.orgA,
    connectorId,
    authorizationServerUrl,
    clientId: "client",
    clientSecretEncrypted: Buffer.from([9, 8]),
    clientSecretIv: Buffer.from([7]),
    registrationResponse: {},
  });
  await testDb.insert(mcpUserConnections).values({
    id: connectionId,
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
    authorizationServerUrl,
    ...stored,
  });
  const asked: RevocableMcpConnection[] = [];
  const answers: McpTokenRevocationOutcome[] = [
    { type: "discovery_failed", error: new TypeError("unreachable") },
    { type: "attempted", revoked: ["refresh_token"], failed: [] },
  ];
  const task = createOwedWorkTask({
    mcp_token_revocation: createTokenRevocationWork(async ({ connection }) => {
      asked.push(connection);
      return await Promise.resolve(
        answers.shift() ?? panic("The provider was asked again"),
      );
    }),
  });

  await withLostCommitEffects(
    async () =>
      await deleteMcpConnection.handler(
        createTestHandlerContext<
          Parameters<typeof deleteMcpConnection.handler>[0]
        >({ ...member(), params: { connectionId } }),
      ),
  );
  expect(
    await testDb.$count(
      mcpUserConnections,
      eq(mcpUserConnections.id, connectionId),
    ),
  ).toBe(0);
  expect(await owed(connectionId)).toHaveLength(1);
  // The work asks from its own record, also when the connector is gone.
  await testDb.delete(mcpConnectors).where(eq(mcpConnectors.id, connectorId));

  await runDue(task);
  expect(await owed(connectionId)).toEqual([
    { kind: "mcp_token_revocation", attempts: 1 },
  ]);
  await runDue(task);
  expect(await owed(connectionId)).toEqual([]);
  await runDue(task);

  expect(answers).toEqual([]);
  expect(asked).toHaveLength(2);
  expect(asked.at(1)).toMatchObject({
    ...stored,
    connectorId,
    url: "https://mcp.example.test",
    oauthAuthorizationServerUrl: authorizationServerUrl,
    oauthClientId: "client",
    oauthClientSecretEncrypted: Buffer.from([9, 8]),
    oauthClientSecretIv: Buffer.from([7]),
  });
});

test("a colleague named in a task comment is told later, once, unless they were taken out or lost the matter", async () => {
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
  const taskId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: taskId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Zkontrolovat smlouvu",
    createdBy: ids.userA1,
  });
  const named = {
    body: "Podívej se, @Bob",
    mentions: [{ userId: ids.userA2, start: 12, end: 16 }],
  };
  const comment = async () => {
    const answer = await withLostCommitEffects(
      async () =>
        await createTaskComment.handler(
          createTestHandlerContext<
            Parameters<typeof createTaskComment.handler>[0]
          >({
            ...member(),
            params: { workspaceId: ids.wsA1, taskId },
            body: named,
          }),
        ),
    );
    if (!("id" in answer)) {
      return panic("The comment was refused", answer);
    }
    return toSafeId<"comment">(answer.id);
  };
  const told = async () =>
    await testDb
      .select({
        userId: notifications.userId,
        kind: notifications.kind,
        key: notifications.idempotencyKey,
        commentId: notifications.commentId,
      })
      .from(notifications)
      .where(eq(notifications.entityId, taskId));
  const recorded = async () =>
    await testDb
      .select()
      .from(owedWork)
      .where(eq(owedWork.kind, "task_comment_mention"));
  const kept = await comment();
  const takenOut = await comment();
  await testDb
    .delete(commentMentions)
    .where(eq(commentMentions.commentId, takenOut));
  expect(await told()).toEqual([]);
  const rows = await recorded();
  expect(rows).toHaveLength(2);

  await runDue();

  const once = [
    {
      userId: ids.userA2,
      kind: "mention" as const,
      key: `mention:${kept}`,
      commentId: kept,
    },
  ];
  expect(await told()).toEqual(once);
  expect(await recorded()).toEqual([]);

  // The process ended after the notification and before the row was removed.
  await testDb.insert(owedWork).values(rows);
  await runDue();
  expect(await told()).toEqual(once);

  await comment();
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, ids.userA2),
      ),
    );
  await runDue();
  expect(await told()).toEqual(once);
  expect(await recorded()).toEqual([]);
  return undefined;
});

test("the people on a task are told of a comment later, once", async () => {
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
  const taskId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: taskId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Zkontrolovat smlouvu",
    createdBy: ids.userA1,
  });
  await testDb.insert(taskAssignees).values({
    id: createSafeId<"taskAssignee">(),
    workspaceId: ids.wsA1,
    entityId: taskId,
    userId: ids.userA2,
    role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
  });
  const answer = await withLostCommitEffects(
    async () =>
      await createTaskComment.handler(
        createTestHandlerContext<
          Parameters<typeof createTaskComment.handler>[0]
        >({
          ...member(),
          params: { workspaceId: ids.wsA1, taskId },
          body: { body: "Hotovo", mentions: [] },
        }),
      ),
  );
  if (!("id" in answer)) {
    return panic("The comment was refused", answer);
  }
  const told = async () =>
    await testDb
      .select({
        userId: notifications.userId,
        kind: notifications.kind,
        key: notifications.idempotencyKey,
        commentId: notifications.commentId,
      })
      .from(notifications)
      .where(eq(notifications.entityId, taskId));
  const recorded = async () =>
    await testDb
      .select()
      .from(owedWork)
      .where(eq(owedWork.kind, "task_comment"));
  const rows = await recorded();
  expect(await told()).toEqual([]);
  expect(rows).toHaveLength(1);

  await runDue();
  const once = [
    {
      userId: ids.userA2,
      kind: "comment" as const,
      key: `comment:${answer.id}`,
      commentId: toSafeId<"comment">(answer.id),
    },
  ];
  expect(await told()).toEqual(once);
  expect(await recorded()).toEqual([]);

  await testDb.insert(owedWork).values(rows);
  await runDue();
  expect(await told()).toEqual(once);

  // News of a comment goes with it; what names no comment stays.
  await testDb.insert(notifications).values({
    id: createSafeId<"notification">(),
    userId: ids.userA2,
    organizationId: ids.orgA,
    kind: "task_assigned",
    metadata: { actorName: "Alice" },
    entityType: "task",
    entityId: taskId,
    workspaceId: ids.wsA1,
    idempotencyKey: `assigned:${taskId}`,
  });
  await testDb
    .delete(comments)
    .where(eq(comments.id, toSafeId<"comment">(answer.id)));
  expect((await told()).map(({ kind }) => kind)).toEqual(["task_assigned"]);
  return undefined;
});

test("work of a matter that was archived, or is another organization's, ends unrun", async () => {
  const mention = async (organizationId: SafeId<"organization">) => {
    const commentId = createSafeId<"legalListItemComment">();
    await testDb.transaction(async (tx) => {
      await oweWork(testTransaction(tx), {
        kind: "list_comment_mention",
        sourceId: commentId,
        organizationId,
        payload: { commentId, workspaceId: ids.wsA1 },
      });
    });
    return commentId;
  };
  const ran: string[] = [];
  const task = createOwedWorkTask({
    list_comment_mention: defineOwedWork(
      "list_comment_mention",
      async ({ payload }) => {
        ran.push(payload.commentId);
        return await Promise.resolve(Result.ok());
      },
    ),
  });
  const open = await mention(ids.orgA);
  await mention(ids.orgB);
  await runDue(task);
  expect(ran).toEqual([open]);

  await mention(ids.orgA);
  await testDb
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, ids.wsA1));
  await runDue(task);

  expect(ran).toEqual([open]);
  expect(await testDb.$count(owedWork)).toBe(0);
});

test("one organization's backlog does not hold up another's work", async () => {
  const owe = async (
    organizationId: SafeId<"organization">,
    minutesAgo: number,
  ) => {
    const connectionId = createSafeId<"mcpUserConnection">();
    await testDb.insert(owedWork).values({
      kind: "mcp_token_revocation",
      sourceId: connectionId,
      organizationId,
      payload: tokenRevocationFixture({
        userId: ids.userA1,
        connectionId,
        connectorId: createSafeId<"mcpConnector">(),
      }),
      runAt: sql`now() - make_interval(mins => ${minutesAgo}::int)`,
    });
    return connectionId;
  };
  const oldest = await owe(ids.orgA, 40);
  const second = await owe(ids.orgA, 30);
  await owe(ids.orgA, 20);
  const other = await owe(ids.orgB, 10);
  const ran: string[] = [];
  const revocation = defineOwedWork(
    "mcp_token_revocation",
    async ({ payload }) => {
      ran.push(payload.connectionId);
      return await Promise.resolve(Result.ok());
    },
  );

  await drainOwedWork({
    db: executeRowsDatabase(testDb),
    works: { ...OWED_WORKS, mcp_token_revocation: revocation },
    limit: 3,
    signal: new AbortController().signal,
  });

  expect(ran).toEqual([oldest, other, second]);
});

test("a deleted account's tokens are revoked later, and leave when their time is up", async () => {
  const connectorId = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    slug: `deleted-${connectorId}`,
    organizationId: ids.orgA,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "oauth2",
  });
  await testDb.insert(mcpOAuthClients).values({
    id: createSafeId<"mcpOAuthClient">(),
    organizationId: ids.orgA,
    connectorId,
    authorizationServerUrl: "https://auth.example.test",
    clientId: "client",
    registrationResponse: {},
  });
  const asked: string[] = [];
  const task = createOwedWorkTask({
    mcp_token_revocation: defineOwedWork(
      "mcp_token_revocation",
      async ({ payload }) => {
        asked.push(payload.connectionId);
        return await Promise.resolve(Result.err(new TypeError("unreachable")));
      },
    ),
  });
  const connectionId = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id: connectionId,
    organizationId: ids.orgA,
    connectorId,
    userId: ids.userA1,
    status: "connected",
    accessTokenEncrypted: Buffer.from([1, 2]),
    accessTokenIv: Buffer.from([3]),
    authorizationServerUrl: "https://auth.example.test",
  });
  await withLostCommitEffects(
    async () =>
      await testDb.transaction(async (tx) => {
        await removeMcpConnections(testTransaction(tx), {
          scope: "account",
          userId: toSafeId<"user">(ids.userA1),
        });
      }),
  );

  await runDue(task);
  expect(asked).toEqual([connectionId]);
  expect(await owed(connectionId)).toEqual([
    { kind: "mcp_token_revocation", attempts: 1 },
  ]);

  await testDb
    .update(owedWork)
    .set({ keepUntil: sql`now() - interval '1 second'` });
  await runDue(task);
  expect(asked).toHaveLength(1);
  expect(await owed(connectionId)).toEqual([]);
});

test("work of a kind a newer release added waits for it, and holds up no other", async () => {
  const known = createSafeId<"comment">();
  const later = createSafeId<"chatThreadShare">();
  for (const [work, minutes] of [
    [
      {
        kind: "chat_shared",
        sourceId: later,
        organizationId: ids.orgA,
        payload: { shareId: later },
      },
      5,
    ],
    [
      {
        kind: "chat_comment",
        sourceId: known,
        organizationId: ids.orgA,
        payload: { commentId: known },
      },
      1,
    ],
  ] as const) {
    // db-await-in-loop: two rows, the unknown kind due first
    await testDb.transaction(async (tx) => {
      await oweWork(testTransaction(tx), work);
    });
    await testDb
      .update(owedWork)
      .set({ runAt: sql`now() - make_interval(mins => ${minutes}::int)` })
      .where(eq(owedWork.sourceId, work.sourceId));
  }
  const { chat_shared: _later, ...olderRelease } = OWED_WORKS;
  const done: string[] = [];
  const works = {
    ...olderRelease,
    chat_comment: defineOwedWork("chat_comment", async ({ payload }) => {
      done.push(payload.commentId);
      return await Promise.resolve(Result.ok());
    }),
  };
  expect(
    await drainOwedWork({
      db: executeRowsDatabase(testDb),
      works: asTestRaw<typeof OWED_WORKS>(works),
      limit: 20,
      signal: new AbortController().signal,
    }),
  ).toEqual({ done: 1, retried: 0, dropped: 0, taken: 0 });
  expect(done).toEqual([known]);
  expect(
    await testDb
      .select({ id: owedWork.sourceId, attempts: owedWork.attempts })
      .from(owedWork),
  ).toEqual([{ id: later, attempts: 0 }]);
});

test("work that keeps failing is given up after its attempts", async () => {
  const commentId = createSafeId<"legalListItemComment">();
  await testDb.transaction(async (tx) => {
    await oweWork(testTransaction(tx), {
      kind: "list_comment_mention",
      sourceId: commentId,
      organizationId: ids.orgA,
      payload: { commentId, workspaceId: ids.wsA1 },
    });
  });
  let attempts = 0;
  const failing = defineOwedWork("list_comment_mention", async () => {
    attempts += 1;
    return await Promise.resolve(Result.err(new TypeError("unreachable")));
  });
  const db = executeRowsDatabase(testDb);

  expect(await runOwedWork(db, failing, { sourceId: commentId })).toBe(
    "retried",
  );
  // A late start finds the attempt made and leaves the row to the task.
  expect(await runOwedWork(db, failing, { sourceId: commentId })).toBe("taken");
  const task = createOwedWorkTask({ list_comment_mention: failing });
  for (let round = 1; round < OWED_WORK_MAX_ATTEMPTS; round += 1) {
    expect(await owed(commentId)).toEqual([
      { kind: "list_comment_mention", attempts: round },
    ]);
    // db-await-in-loop: each round is one later run of the task
    await runDue(task);
  }

  expect(await owed(commentId)).toEqual([]);
  expect(attempts).toBe(OWED_WORK_MAX_ATTEMPTS);
});

test("two runs that meet at a row's end count it once", async () => {
  const commentId = createSafeId<"legalListItemComment">();
  await testDb.transaction(async (tx) => {
    await oweWork(testTransaction(tx), {
      kind: "list_comment_mention",
      sourceId: commentId,
      organizationId: ids.orgA,
      payload: { commentId, workspaceId: ids.wsA1 },
    });
  });
  await testDb
    .update(owedWork)
    .set({ attempts: OWED_WORK_MAX_ATTEMPTS, runAt: sql`now()` })
    .where(eq(owedWork.sourceId, commentId));
  const db = executeRowsDatabase(testDb);
  const drain = async () =>
    await drainOwedWork({
      db,
      works: OWED_WORKS,
      limit: 1,
      signal: new AbortController().signal,
    });

  const runs = await Promise.all([drain(), drain()]);

  expect(runs.map(({ dropped }) => dropped).toSorted((a, b) => a - b)).toEqual([
    0, 1,
  ]);
  expect(runs.map(({ taken }) => taken).toSorted((a, b) => a - b)).toEqual([
    0, 1,
  ]);
  expect(await owed(commentId)).toEqual([]);
});
