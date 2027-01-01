import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { SKILL_FROM_CHAT_REFUSAL_CODE } from "@stll/api-contract/agent-skills";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import type { ChatLocalRunRequest } from "@stll/api-contract/chat-local-run-request";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  chatLocalRunStepContents,
  chatMessages,
  chatPlaceholderOrigins,
  chatThreadPlaceholders,
  chatThreads,
  chatThreadShares,
  chatTurns,
  desktopRunnerRuns,
  desktopRunners,
  mcpConnectors,
  mcpUserConnections,
  organizationFileObjects,
  organizationFileUsage,
  searchProjectionRepairQueue,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { createGetSuggestedPrompts } from "@/api/handlers/chat/get-suggested-prompts";
import { decideChatTurnPlace } from "@/api/handlers/chat/turn-place";
import type { PersistedChatMessageContent } from "@/api/handlers/chat/types";
import readUserFileContent from "@/api/handlers/user-files/read-content";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  deleteChatThreadsAndFileLinks,
  deleteUserFiles,
} from "@/api/lib/account-deletion-steps";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { chatRunTargetOf } from "@/api/lib/chat/run-target";
import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { anonymizeDeletedAccountRow } from "@/api/lib/db/account-row";
import { maskStepText } from "@/api/lib/desktop-runner/run-output-mask";
import {
  copyStepContents,
  readVisibleStepContent,
  storeStepImage,
  storeStepText,
} from "@/api/lib/desktop-runner/step-contents";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { createUserFileThumbnailKey } from "@/api/lib/file-key";
import { runWithContentDeliveryScope } from "@/api/lib/files/content-delivery";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import {
  type copyOrganizationFile,
  releaseOrganizationFileBytes,
  removeOrganizationFilesBytes,
} from "@/api/lib/files/organization-file-usage";
import { createUserFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  COMMIT_FAULTS,
  withCommitFault,
} from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  createTestOrgAISettingsGetter,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import getMessages from "../messages/list";
import getThreads from "../threads/list";
import { createForkThread } from "./create";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

// Search indexing writes through the root (unscoped) database, which this
// fixture deliberately does not stand up; the handler takes it as an injectable
// boundary so the fork's own behaviour is what these tests observe.
const flushSearchRepairsMock = mock(
  async (_threadIds: readonly SafeId<"chatThread">[]) => ({
    failed: 0,
    repaired: 0,
  }),
);
let forkThread = createForkThread({
  flushSearchRepairs: flushSearchRepairsMock,
});

// SAFETY: the test database exposes the same Drizzle query and transaction
// APIs as the owner connection the step content store runs on.
const runnerDb = () => asTestRaw<DesktopRunnerDb>(testDb);
/** How many of the next step content copies fail before one is made. */
const stepCopy = { failuresLeft: 0 };
/** Copies stored step content on the test database. */
const stepContentControl: NonNullable<
  Parameters<typeof createForkThread>[0]
>["control"] = () => ({
  copyStepContents: async (options) => {
    if (stepCopy.failuresLeft > 0) {
      stepCopy.failuresLeft -= 1;
      return Result.err(
        new DatabaseError({ message: "The step content store is away" }),
      );
    }
    return Result.ok(await copyStepContents(runnerDb(), options));
  },
});
/** The fork with stored step content copied on the test database. */
let forkThreadWithSteps = createForkThread({
  flushSearchRepairs: flushSearchRepairsMock,
  control: stepContentControl,
});

// Exercises the fork endpoint against PGlite and an in-process object store:
// prefix selection, attachment duplication (source object AND thumbnail), the
// provenance columns, idempotent retry, and the cross-tenant / cross-user
// denials. The copy invariant the suite exists for is that a fork shares no
// storage with its source, in either direction.

type ForkCtx = Parameters<typeof forkThread.handler>[0];
type MessagesCtx = Parameters<typeof getMessages.handler>[0];
type ThreadsCtx = Parameters<typeof getThreads.handler>[0];

const BUCKET = process.env["S3_BUCKET"] ?? "stella";
const IMAGE_MIME_TYPE = "image/png";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let fakeS3: FakeS3;
const seededThreadIds: SafeId<"chatThread">[] = [];
const seededUserIds: SafeId<"user">[] = [];

const scopedFor = ({
  organizationId,
  userId,
  workspaceIds,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceIds: SafeId<"workspace">[];
}): SafeDb =>
  toSafeDbMock(
    driverScopedDb(
      createScopedDb(testDb, workspaceIds, organizationId, userId),
    ),
  );

const rootSafeDb = (database: TestDatabase = testDb) =>
  asTestRaw<SafeDb>(
    async (run: Parameters<SafeDb>[0]) =>
      await Result.tryPromise(
        async () => await database.transaction(asTestRaw(run)),
      ),
  );

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const fileUsageDb =
    asTestRaw<NonNullable<Parameters<typeof copyOrganizationFile>[0]["db"]>>(
      testDb,
    );
  forkThread = createForkThread({
    fileUsageDb,
    flushSearchRepairs: flushSearchRepairsMock,
  });
  forkThreadWithSteps = createForkThread({
    control: stepContentControl,
    fileUsageDb,
    flushSearchRepairs: flushSearchRepairsMock,
  });
  safeDb = scopedFor({
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceIds: [ids.wsA1, ids.wsA2],
  });
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(userFiles)
      .where(inArray(userFiles.threadId, seededThreadIds));
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  if (seededUserIds.length > 0) {
    await testDb.delete(user).where(inArray(user.id, seededUserIds));
  }
  await releaseRlsFixture();
});

beforeEach(() => {
  flushSearchRepairsMock.mockClear();
  fakeS3 = startFakeS3();
});

afterEach(() => {
  fakeS3.stop();
});

type SeededAttachment = {
  fileId: SafeId<"userFile">;
  s3Key: string;
  thumbnailFileId: string;
  thumbnailKey: string;
};

const seedAttachment = async ({
  organizationId,
  threadId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}): Promise<SeededAttachment> => {
  const fileId = toSafeId<"userFile">(Bun.randomUUIDv7());
  const thumbnailFileId = Bun.randomUUIDv7();
  const s3Key = createUserFileKey({
    fileId,
    mimeType: IMAGE_MIME_TYPE,
    organizationId,
  });
  const thumbnailKey =
    createUserFileThumbnailKey({
      sourceKey: s3Key,
      thumbnailFileId,
      organizationId,
      uploaderUserId: userId,
    }) ?? panic("The seeded attachment key must have a valid owner");
  await testDb.insert(userFiles).values({
    fileName: "exhibit.png",
    id: fileId,
    mimeType: IMAGE_MIME_TYPE,
    placeholder: "data:image/png;base64,AAAA",
    s3Key,
    sha256Hex: "a".repeat(64),
    sizeBytes: 12,
    threadId,
    thumbnailFileId,
    userId,
  });
  fakeS3.put(BUCKET, s3Key, "source-bytes", IMAGE_MIME_TYPE);
  fakeS3.put(BUCKET, thumbnailKey, "thumb-bytes", THUMBNAIL_MIME_TYPE);
  return { fileId, s3Key, thumbnailFileId, thumbnailKey };
};

type SeededThread = {
  attachment: SeededAttachment | null;
  messageIds: SafeId<"chatMessage">[];
  threadId: SafeId<"chatThread">;
};

const seedThread = async ({
  dataWorkspaceIds = [],
  organizationId,
  texts,
  userId,
  withAttachment = false,
  workspaceId = null,
}: {
  dataWorkspaceIds?: SafeId<"workspace">[];
  organizationId?: SafeId<"organization">;
  texts: string[];
  userId?: SafeId<"user">;
  withAttachment?: boolean;
  workspaceId?: SafeId<"workspace"> | null;
}): Promise<SeededThread> => {
  const owner = userId ?? ids.userA1;
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    chatModel: "openai::gpt-5.4",
    chatReasoningEffort: "high",
    dataWorkspaceIds,
    id: threadId,
    organizationId: organizationId ?? ids.orgA,
    title: "Termination clause",
    titleSource: "user",
    userId: owner,
    webSearchEnabled: true,
    workspaceId,
  });

  const attachment = withAttachment
    ? await seedAttachment({
        organizationId: organizationId ?? ids.orgA,
        threadId,
        userId: owner,
      })
    : null;

  const messageIds = texts.map(() =>
    toSafeId<"chatMessage">(Bun.randomUUIDv7()),
  );
  await testDb.insert(chatMessages).values(
    texts.map((text, index) => ({
      content: toPersistedChatMessageContentV3({
        data: [
          { content: text, type: "text" as const },
          ...(attachment !== null && index === 0
            ? [
                createChatAttachmentPart({
                  filename: "exhibit.png",
                  mimeType: IMAGE_MIME_TYPE,
                  url: toUserFileUrl(attachment.fileId),
                }),
              ]
            : []),
        ],
      }),
      // Microsecond-adjacent timestamps: the prefix boundary is resolved
      // in-database on (created_at, id), never on a truncated JS Date.
      createdAt: new Date(Date.parse("2026-08-31T09:00:00.000Z") + index),
      id: messageIds[index] ?? toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      memoryExtractionEligible: index === 0,
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      threadId,
      userId: owner,
      workspaceId,
    })),
  );

  return { attachment, messageIds, threadId };
};

const forkContext = ({
  db = rootSafeDb(),
  newThreadId,
  organizationId,
  recordAuditEvent = async () => await Promise.resolve(),
  threadId,
  upToMessageId,
  userId,
  workspaceId,
}: {
  db?: SafeDb;
  newThreadId: SafeId<"chatThread">;
  organizationId?: SafeId<"organization">;
  recordAuditEvent?: () => Promise<void>;
  threadId: SafeId<"chatThread">;
  /** Left out, every answer so far is copied. */
  upToMessageId?: SafeId<"chatMessage">;
  userId?: SafeId<"user">;
  workspaceId?: SafeId<"workspace">;
}): ForkCtx =>
  asTestRaw<ForkCtx>({
    body: { newThreadId, upToMessageId },
    getWorkspaceAccess: async (id: SafeId<"workspace">) =>
      await Promise.resolve(
        id === ids.wsA1 ? { id: ids.wsA1, status: "active" } : null,
      ),
    memberRole: sessionMemberRole("owner"),
    params: { threadId },
    query: workspaceId ? { workspaceId } : {},
    recordAuditEvent,
    request: new Request("http://localhost/v1/chat/threads/fork"),
    route: "/v1/chat/threads/:threadId/fork" satisfies ApiRoutePath,
    safeDb: db,
    session: { activeOrganizationId: organizationId ?? ids.orgA },
    user: { id: userId ?? ids.userA1 },
  });

const threadsContext = (): ThreadsCtx =>
  asTestRaw<ThreadsCtx>({
    request: new Request("http://localhost/v1/chat/threads"),
    route: "/v1/chat/threads" satisfies ApiRoutePath,
    memberRole: sessionMemberRole("owner"),
    query: { limit: 100 },
    safeDb,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
  });

const messagesContext = (
  threadId: SafeId<"chatThread">,
  db: SafeDb = safeDb,
): MessagesCtx =>
  asTestRaw<MessagesCtx>({
    getWorkspaceAccess: async () => await Promise.resolve(null),
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    params: { threadId },
    query: {},
    request: new Request("http://localhost/v1/chat/threads/messages"),
    route: "/v1/chat/threads/:threadId/messages" satisfies ApiRoutePath,
    safeDb: db,
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
  });

const readFork = async (threadId: SafeId<"chatThread">) => {
  const [row] = await testDb
    .select({
      chatModel: chatThreads.chatModel,
      chatReasoningEffort: chatThreads.chatReasoningEffort,
      forkedFromMessageId: chatThreads.forkedFromMessageId,
      parentThreadId: chatThreads.parentThreadId,
      title: chatThreads.title,
      titleSource: chatThreads.titleSource,
      webSearchEnabled: chatThreads.webSearchEnabled,
      workspaceId: chatThreads.workspaceId,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId))
    .limit(1);
  return row;
};

const readMessages = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
      id: chatMessages.id,
      memoryExtractionEligible: chatMessages.memoryExtractionEligible,
      role: chatMessages.role,
    })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));

const messageTexts = (
  rows: Awaited<ReturnType<typeof readMessages>>,
): string[] =>
  rows.flatMap((row) =>
    row.content.data.flatMap((part) =>
      part.type === "text" ? [part.content] : [],
    ),
  );

/**
 * A safe handler returns its payload directly and an HTTP core status response on
 * failure, so a `code` property is how a rejection presents itself here.
 */
const expectForked = async (pending: ReturnType<typeof forkThread.handler>) => {
  const result = await pending;
  if ("code" in result) {
    throw new TypeError(`fork failed: ${JSON.stringify(result)}`);
  }
  return result;
};

/** The seeded message at `index`; a miss is a broken fixture, not a case. */
const messageAt = (seeded: SeededThread, index: number) => {
  const id = seeded.messageIds.at(index);
  if (id === undefined) {
    throw new TypeError(`seeded thread has no message at ${index}`);
  }
  return id;
};

test("a fork copies what a newer release stored exactly, parts and fields this release cannot read included", async () => {
  // A row a newer release wrote: a part type, a nested field and a top-level
  // field this release has never seen.
  const answer = {
    data: [
      {
        content: "Answer one",
        laterField: { nested: true },
        type: "text",
      },
      { quote: "Clause 4", type: "citation" },
    ],
    version: 3,
  };
  const source = await seedThread({ texts: ["Ask one", "Answer one"] });
  const answerId = messageAt(source, 1);
  await testDb
    .update(chatMessages)
    .set({ content: asTestRaw<PersistedChatMessageContent>(answer) })
    .where(eq(chatMessages.id, answerId));
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: answerId,
      }),
    ),
  );

  // Read past the stored-content codec: what the database holds.
  const storedText = async (threadId: SafeId<"chatThread">) =>
    (
      await testDb
        .select({ content: sql<string>`${chatMessages.content}::text` })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, threadId))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
    ).map((row): unknown => JSON.parse(row.content));
  const copied = await storedText(newThreadId);
  const original = await storedText(source.threadId);
  expect(copied).toEqual(original);
  expect(copied.at(1)).toEqual(answer);
});

test("copies the prefix, preserves the title, and projects fork provenance", async () => {
  const source = await seedThread({
    texts: ["Ask one", "Answer one", "Ask two", "Answer two"],
  });
  const generationProvenance = {
    version: 1,
    slots: {
      title: {
        type: "generated",
        generator: "apps/api/src/handlers/chat/generate-thread-title.ts",
        decisionIds: [],
        coverage: "legacy-input",
      },
    },
  } satisfies NonNullable<
    (typeof chatThreads.$inferSelect)["generationProvenance"]
  >;
  await testDb
    .update(chatThreads)
    .set({ titleSource: "ai", generationProvenance })
    .where(eq(chatThreads.id, source.threadId));
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  const result = await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  expect(result).toEqual({
    stepContent: "complete",
    threadId: newThreadId,
    title: "Termination clause",
  });

  const copied = await readMessages(newThreadId);
  expect(messageTexts(copied)).toEqual(["Ask one", "Answer one"]);
  // Ids are re-minted; timestamps are not, so the fork's own keyset ordering
  // still matches the chronology it inherited.
  expect(copied.map((row) => row.id)).not.toEqual(
    source.messageIds.slice(0, 2),
  );
  const original = await readMessages(source.threadId);
  expect(copied.map((row) => row.createdAt)).toEqual(
    original.slice(0, 2).map((row) => row.createdAt),
  );
  expect(copied.map((row) => row.memoryExtractionEligible)).toEqual([
    true,
    false,
  ]);

  expect(await readFork(newThreadId)).toEqual({
    chatModel: "openai::gpt-5.4",
    chatReasoningEffort: "high",
    forkedFromMessageId: messageAt(source, 1),
    parentThreadId: source.threadId,
    title: "Termination clause",
    titleSource: "ai",
    webSearchEnabled: true,
    workspaceId: null,
  });

  const storedTitleProof = await testDb
    .select({ generationProvenance: chatThreads.generationProvenance })
    .from(chatThreads)
    .where(eq(chatThreads.id, newThreadId))
    .limit(1);
  expect(storedTitleProof.at(0)?.generationProvenance).toEqual(
    generationProvenance,
  );

  // The source is untouched.
  expect(messageTexts(original)).toEqual([
    "Ask one",
    "Answer one",
    "Ask two",
    "Answer two",
  ]);

  const listed = await getThreads.handler(threadsContext());
  if ("code" in listed) {
    throw new TypeError(`get-threads failed: ${JSON.stringify(listed)}`);
  }
  expect(
    listed.global.find((thread) => thread.id === newThreadId),
  ).toMatchObject({
    origin: "fork",
    title: "Termination clause",
  });
  expect(
    listed.global.find((thread) => thread.id === source.threadId),
  ).toMatchObject({ origin: "original", title: "Termination clause" });
});

test("forking at the head copies the whole thread", async () => {
  const source = await seedThread({ texts: ["Only ask", "Only answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, -1),
      }),
    ),
  );

  expect(messageTexts(await readMessages(newThreadId))).toEqual([
    "Only ask",
    "Only answer",
  ]);
});

test("forking at a user message is rejected before anything is copied", async () => {
  const source = await seedThread({
    texts: ["Ask", "Answer"],
    withAttachment: true,
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());

  const denied = await forkThread.handler(
    forkContext({
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 0),
    }),
  );

  // A fork branches off an answer, so an ask is not a boundary. The check runs
  // with the prefix read, before any attachment is copied to storage.
  expect(denied).toMatchObject({ code: 400 });
  expect(await readFork(newThreadId)).toBeUndefined();
  expect(
    await testDb
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, newThreadId))
      .limit(1),
  ).toHaveLength(0);
});

test("duplicates attachments so neither thread's deletion touches the other's objects", async () => {
  const source = await seedThread({
    texts: ["See the exhibit", "Reviewed"],
    withAttachment: true,
  });
  const attachment = source.attachment;
  if (attachment === null) {
    throw new TypeError("expected a seeded attachment");
  }
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const [copiedFile] = await testDb
    .select({
      id: userFiles.id,
      placeholder: userFiles.placeholder,
      s3Key: userFiles.s3Key,
      thumbnailFileId: userFiles.thumbnailFileId,
    })
    .from(userFiles)
    .where(eq(userFiles.threadId, newThreadId))
    .limit(1);
  if (!copiedFile) {
    throw new TypeError("expected the fork to own a duplicated file row");
  }

  expect(copiedFile.id).not.toBe(attachment.fileId);
  expect(copiedFile.s3Key).not.toBe(attachment.s3Key);
  // The thumbnail's key is derived from `thumbnailFileId` at delete time, so
  // reusing that id would silently share one object between the two threads.
  expect(copiedFile.thumbnailFileId).not.toBe(attachment.thumbnailFileId);
  const copiedThumbnailKey =
    createUserFileThumbnailKey({
      sourceKey: copiedFile.s3Key,
      thumbnailFileId: copiedFile.thumbnailFileId ?? "",
      organizationId: ids.orgA,
      uploaderUserId: ids.userA1,
    }) ?? panic("The copied attachment key must have a valid owner");
  expect(copiedThumbnailKey).not.toBe(attachment.thumbnailKey);

  // Both objects exist independently in storage.
  expect(fakeS3.objects.has(`${BUCKET}/${copiedFile.s3Key}`)).toBe(true);
  expect(fakeS3.objects.has(`${BUCKET}/${copiedThumbnailKey}`)).toBe(true);
  expect(fakeS3.objects.has(`${BUCKET}/${attachment.s3Key}`)).toBe(true);
  expect(fakeS3.objects.has(`${BUCKET}/${attachment.thumbnailKey}`)).toBe(true);

  // The copied message points at the fork's own file, not the source's.
  const copiedMessages = await readMessages(newThreadId);
  const serialized = JSON.stringify(copiedMessages.at(0)?.content);
  expect(serialized).toContain(toUserFileUrl(copiedFile.id));
  expect(serialized).not.toContain(toUserFileUrl(attachment.fileId));
});

test("copies an attachment another member uploaded to the thread", async () => {
  const source = await seedThread({ texts: ["See the exhibit", "Reviewed"] });
  const attachment = await seedAttachment({
    organizationId: ids.orgA,
    threadId: source.threadId,
    userId: ids.userA2,
  });
  await testDb
    .update(chatMessages)
    .set({
      content: toPersistedChatMessageContentV3({
        data: [
          { content: "See the exhibit", type: "text" },
          createChatAttachmentPart({
            filename: "exhibit.png",
            mimeType: IMAGE_MIME_TYPE,
            url: toUserFileUrl(attachment.fileId),
          }),
        ],
      }),
      userId: ids.userA2,
    })
    .where(eq(chatMessages.id, messageAt(source, 0)));
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const copied = await testDb
    .select({
      id: userFiles.id,
      s3Key: userFiles.s3Key,
      userId: userFiles.userId,
    })
    .from(userFiles)
    .where(eq(userFiles.threadId, newThreadId))
    .limit(2);
  expect(copied).toHaveLength(1);
  const [file] = copied;
  if (file === undefined) {
    throw new TypeError("expected the fork to own a copy of the file");
  }
  expect(file.userId).toBe(ids.userA1);
  expect(fakeS3.objects.has(`${BUCKET}/${file.s3Key}`)).toBe(true);
  const [ask] = await readMessages(newThreadId);
  expect(JSON.stringify(ask?.content)).toContain(toUserFileUrl(file.id));
});

test("a co-worker's copy keeps its words and its file once their author's account is deleted", async () => {
  const authorId = mintAuthProviderId<"user">();
  const authorName = "Author of the copied words";
  seededUserIds.push(authorId);
  await testDb.insert(user).values({
    id: authorId,
    name: authorName,
    email: `${authorId}@example.test`,
  });
  const source = await seedThread({
    texts: ["See the exhibit", "Reviewed"],
    userId: authorId,
    withAttachment: true,
  });
  await testDb.insert(chatThreadShares).values({
    threadId: source.threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA1,
    role: "cowork",
    invitedByUserId: authorId,
  });
  const newThreadId = createSafeId<"chatThread">();
  seededThreadIds.push(newThreadId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );
  const attribution = { origin: "copied", authorUserId: authorId } as const;
  await testDb
    .update(chatMessages)
    .set(attribution)
    .where(eq(chatMessages.threadId, newThreadId));
  const copiedFiles = await testDb
    .update(userFiles)
    .set(attribution)
    .where(eq(userFiles.threadId, newThreadId))
    .returning({ id: userFiles.id });
  const copiedFile = copiedFiles.at(0) ?? panic("The copy must hold the file");

  const readCopy = async () => {
    const response = await getMessages.handler(messagesContext(newThreadId));
    if ("code" in response) {
      throw new TypeError(`get-messages failed: ${JSON.stringify(response)}`);
    }
    return { messages: response.messages, answer: JSON.stringify(response) };
  };
  const openFile = async (fileId: SafeId<"userFile">) =>
    await runWithContentDeliveryScope(
      { type: "audited" },
      async () =>
        await readUserFileContent.handler(
          createTestHandlerContext<
            Parameters<typeof readUserFileContent.handler>[0]
          >({
            params: { fileId },
            query: { delivery: LINK_DELIVERY.redirect },
            audit: async () => {},
            safeDb,
            scopedDb: NO_DB,
            session: { activeOrganizationId: ids.orgA },
            user: { id: ids.userA1 },
          }),
        ),
    );
  const before = await readCopy();

  const s3KeysToDelete: string[] = [];
  await testDb.transaction(async (driverTx) => {
    const erased = {
      tx: testTransaction(driverTx),
      currentUserId: authorId,
    };
    await openAccountDeletion({
      tx: erased.tx,
      organizationIds: [ids.orgA],
      userId: authorId,
    });
    await deleteUserFiles({ ...erased, s3KeysToDelete });
    await deleteChatThreadsAndFileLinks(erased);
    await anonymizeDeletedAccountRow(erased.tx, authorId);
  });
  for (const key of s3KeysToDelete) {
    fakeS3.objects.delete(`${BUCKET}/${key}`);
  }

  // The author's own thread and file are gone, in the database and in storage.
  const attachment = source.attachment ?? panic("The source must hold a file");
  expect(await readFork(source.threadId)).toBeUndefined();
  expect(fakeS3.objects.has(`${BUCKET}/${attachment.s3Key}`)).toBe(false);
  expect(await openFile(attachment.fileId)).toMatchObject({ code: 404 });

  const after = await readCopy();
  expect(after.messages).toEqual(before.messages);
  expect(after.answer).not.toContain(authorId);
  expect(after.answer).not.toContain(authorName);
  const opened = await openFile(copiedFile.id);
  const location =
    opened instanceof Response ? opened.headers.get("Location") : null;
  const stored = await fetch(
    location ?? panic("The copied file must answer a storage link"),
    { signal: AbortSignal.timeout(5000) },
  );
  expect(await stored.text()).toBe("source-bytes");
});

test("a retried fork returns the existing copy instead of duplicating it", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);
  const context = () =>
    forkContext({
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 1),
    });

  await expectForked(forkThread.handler(context()));
  await expectForked(forkThread.handler(context()));

  expect(await readMessages(newThreadId)).toHaveLength(2);
});

test("a thread id already used for a different boundary is a conflict", async () => {
  const source = await seedThread({
    texts: ["Ask one", "Answer one", "Ask two", "Answer two"],
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const conflict = await forkThread.handler(
    forkContext({
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 3),
    }),
  );

  expect(conflict).toMatchObject({ code: 409 });
});

test("a retried fork still converges after the source thread was deleted", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);
  const context = () =>
    forkContext({
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 1),
    });

  await expectForked(forkThread.handler(context()));
  await testDb.delete(chatThreads).where(eq(chatThreads.id, source.threadId));

  // The identical request again: the source is gone (fork's parent is now
  // null), but the durable copy must be returned, not a 404 or a duplicate.
  const retried = await expectForked(forkThread.handler(context()));
  expect(retried.threadId).toBe(newThreadId);
  expect(await readMessages(newThreadId)).toHaveLength(2);
});

test("a request naming the wrong source cannot adopt an existing fork", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const other = await seedThread({
    texts: ["Elsewhere", "Answered elsewhere"],
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  // Same fork id and boundary message, but claimed against another thread:
  // the fork's live parent pins its identity to the real source.
  const denied = await forkThread.handler(
    forkContext({
      newThreadId,
      threadId: other.threadId,
      upToMessageId: messageAt(source, 1),
    }),
  );

  expect(denied).toMatchObject({ code: 409 });
});

test("a boundary message from another thread is a 404", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const other = await seedThread({
    texts: ["Elsewhere", "Answered elsewhere"],
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());

  const denied = await forkThread.handler(
    forkContext({
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(other, 1),
    }),
  );

  expect(denied).toMatchObject({ code: 404 });
  expect(await readFork(newThreadId)).toBeUndefined();
});

test("another user in the same organization cannot fork the thread", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());

  const denied = await forkThread.handler(
    forkContext({
      db: scopedFor({
        organizationId: ids.orgA,
        userId: ids.userA2,
        workspaceIds: [ids.wsA2],
      }),
      newThreadId,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 1),
      userId: ids.userA2,
    }),
  );

  expect(denied).toMatchObject({ code: 404 });
  expect(await readFork(newThreadId)).toBeUndefined();
});

test("a fork keeps a message's metadata whole for its author, and as a reader sees it for anyone else", async () => {
  const source = await seedThread({
    texts: ["Ask one", "Answer one", "Ask two", "Answer two"],
  });
  await testDb.insert(chatThreadShares).values({
    threadId: source.threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA2,
    role: "cowork",
    invitedByUserId: ids.userA1,
  });
  const turns = [
    { author: ids.userA1, ask: 0, answer: 1 },
    { author: ids.userA2, ask: 2, answer: 3 },
  ];
  const requestOf = (answer: number): ChatLocalRunRequest => ({
    requestId: Bun.randomUUIDv7(),
    toolCallId: `call-${answer}`,
    status: "resolved",
    ask: { kind: "approval", approvalKind: "command" },
  });
  for (const { author, ask, answer } of turns) {
    await testDb
      .update(chatMessages)
      .set({ userId: author, memoryExtractionEligible: true })
      .where(
        inArray(chatMessages.id, [
          messageAt(source, ask),
          messageAt(source, answer),
        ]),
      );
    await testDb
      .update(chatMessages)
      .set({
        content: toPersistedChatMessageContentV3({
          data: [{ content: `Answer ${answer}`, type: "text" }],
          metadata: {
            localRunRequests: [requestOf(answer)],
            localRunFilesNotShared: ["notes.md"],
            turnOutcome: { type: "completed" },
          },
        }),
      })
      .where(eq(chatMessages.id, messageAt(source, answer)));
  }

  for (const caller of [ids.userA1, ids.userA2]) {
    const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(newThreadId);
    await expectForked(
      forkThread.handler(
        forkContext({
          newThreadId,
          threadId: source.threadId,
          upToMessageId: messageAt(source, 3),
          userId: caller,
        }),
      ),
    );
    const copied = await readMessages(newThreadId);
    const original = await readMessages(source.threadId);
    for (const { author, ask, answer } of turns) {
      const own = author === caller;
      expect(copied.at(answer)?.content.metadata).toEqual(
        own
          ? original.at(answer)?.content.metadata
          : { turnOutcome: { type: "completed" } },
      );
      expect(copied.at(ask)?.memoryExtractionEligible).toBe(
        own && caller === ids.userA1,
      );
    }
  }
});

test("a reader in another organization cannot fork the thread", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());

  const denied = await forkThread.handler(
    forkContext({
      db: scopedFor({
        organizationId: ids.orgB,
        userId: ids.userB1,
        workspaceIds: [ids.wsB1],
      }),
      newThreadId,
      organizationId: ids.orgB,
      threadId: source.threadId,
      upToMessageId: messageAt(source, 1),
      userId: ids.userB1,
    }),
  );

  expect(denied).toMatchObject({ code: 404 });
  expect(await readFork(newThreadId)).toBeUndefined();
});

test("the fork keeps the parent's data scope and stays visible to it", async () => {
  const source = await seedThread({
    dataWorkspaceIds: [ids.wsA1],
    texts: ["Scoped ask", "Scoped answer"],
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const [row] = await testDb
    .select({ dataWorkspaceIds: chatThreads.dataWorkspaceIds })
    .from(chatThreads)
    .where(eq(chatThreads.id, newThreadId))
    .limit(1);
  expect(row?.dataWorkspaceIds).toEqual([ids.wsA1]);

  // A session that lost the contributing matter can no longer read the fork,
  // exactly as it can no longer read the source.
  const narrowed = scopedFor({
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceIds: [ids.wsA2],
  });
  const hidden = await narrowed((tx) =>
    tx
      .select({ id: chatThreads.id })
      .from(chatThreads)
      .where(eq(chatThreads.id, newThreadId))
      .limit(1),
  );
  expect(Result.isOk(hidden) && hidden.value).toEqual([]);
});

test("get-messages reports the fork's provenance and loses it when the parent goes", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const readProvenance = async () => {
    const response = await getMessages.handler(messagesContext(newThreadId));
    if ("code" in response) {
      throw new TypeError(`get-messages failed: ${JSON.stringify(response)}`);
    }
    return response.forkProvenance;
  };

  expect(await readProvenance()).toEqual({
    threadId: source.threadId,
    title: "Termination clause",
    type: "parent",
    workspaceId: null,
  });

  await testDb.delete(chatThreads).where(eq(chatThreads.id, source.threadId));

  // SET NULL on the parent reference, while the boundary message id (which
  // carries no foreign key) survives as the "this is a fork" discriminator.
  const orphaned = await readFork(newThreadId);
  expect(orphaned?.parentThreadId).toBeNull();
  expect(orphaned?.forkedFromMessageId).toBe(messageAt(source, 1));
  expect(await readProvenance()).toEqual({ type: "parent-unavailable" });
});

/** Statements a turn may be accepted just before. */
const readsMessageContent = (statement: string) =>
  /^select .*"content".* from "chat_messages"/su.test(statement);
const readsNewestAnswer = (statement: string) =>
  statement.startsWith('select "id" from "chat_messages"');
const readsOnlyTheFlag = (statement: string) =>
  /^select "used_anonymization"(?:, "chat_local_run_target", "chat_cloud_approvals")? from "chat_threads"/u.test(
    statement,
  );

const WITHHELD_ANSWER = "The clause binds the withheld party.";

/** An anonymized turn as its transaction stores it: messages and flag. */
const acceptAnonymizedTurn = async (
  database: TestDatabase,
  threadId: SafeId<"chatThread">,
) => {
  await database.insert(chatMessages).values(
    [
      { role: "user" as const, text: "Whom does it bind?" },
      { role: "assistant" as const, text: WITHHELD_ANSWER },
    ].map(({ role, text }, index) => ({
      content: toPersistedChatMessageContentV3({
        data: [{ content: text, type: "text" as const }],
      }),
      createdAt: new Date(Date.parse("2026-08-31T10:00:00.000Z") + index),
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role,
      threadId,
      userId: ids.userA1,
    })),
  );
  await database
    .update(chatThreads)
    .set({ usedAnonymization: true })
    .where(eq(chatThreads.id, threadId));
};

test.each([
  {
    name: "before the messages are read",
    matches: readsNewestAnswer,
    copiesTheTurn: true,
  },
  {
    name: "after the messages are read",
    matches: readsOnlyTheFlag,
    copiesTheTurn: false,
  },
])(
  "a fork is marked anonymized when an anonymized turn is accepted $name",
  async ({ copiesTheTurn, matches }) => {
    const source = await seedThread({ texts: ["Ask", "Answer"] });
    const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(newThreadId);
    const raced = actBeforeStatement(testDb, {
      matches,
      act: async (database) =>
        await acceptAnonymizedTurn(database, source.threadId),
    });

    await expectForked(
      forkThread.handler(
        forkContext({
          db: rootSafeDb(raced.database),
          newThreadId,
          threadId: source.threadId,
        }),
      ),
    );

    expect(raced.acted()).toBe(true);
    const copied = JSON.stringify(await readMessages(newThreadId));
    expect(copied.includes(WITHHELD_ANSWER)).toBe(copiesTheTurn);
    const forked = await testDb
      .select({ usedAnonymization: chatThreads.usedAnonymization })
      .from(chatThreads)
      .where(eq(chatThreads.id, newThreadId));
    expect(forked).toEqual([{ usedAnonymization: true }]);
  },
);

test("a fork of a chat that never anonymized is not marked", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(forkContext({ newThreadId, threadId: source.threadId })),
  );

  const forked = await testDb
    .select({ usedAnonymization: chatThreads.usedAnonymization })
    .from(chatThreads)
    .where(eq(chatThreads.id, newThreadId));
  expect(forked).toEqual([{ usedAnonymization: false }]);
});

test("get-messages reports an anonymized turn accepted after it read the thread", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const raced = actBeforeStatement(testDb, {
    matches: readsMessageContent,
    act: async (database) =>
      await acceptAnonymizedTurn(database, source.threadId),
  });

  const page = await getMessages.handler(
    messagesContext(source.threadId, rootSafeDb(raced.database)),
  );

  if ("code" in page) {
    throw new TypeError(`get-messages failed: ${JSON.stringify(page)}`);
  }
  expect(raced.acted()).toBe(true);
  expect(JSON.stringify(page.messages)).toContain(WITHHELD_ANSWER);
  expect(page.usedAnonymization).toBe(true);
});

test("a parent outside the reader's scope reports as unavailable, not by title", async () => {
  const source = await seedThread({ texts: ["Ask", "Answer"] });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  // After the fork, the owner narrows the parent onto a matter; a session
  // without that matter keeps the (still global) fork but must not learn the
  // parent's title through the provenance read.
  await testDb
    .update(chatThreads)
    .set({ dataWorkspaceIds: [ids.wsA1] })
    .where(eq(chatThreads.id, source.threadId));

  const narrowed = scopedFor({
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceIds: [ids.wsA2],
  });
  const response = await getMessages.handler(
    asTestRaw<MessagesCtx>({
      getWorkspaceAccess: async () => await Promise.resolve(null),
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      params: { threadId: newThreadId },
      query: {},
      request: new Request("http://localhost/v1/chat/threads/messages"),
      route: "/v1/chat/threads/:threadId/messages" satisfies ApiRoutePath,
      safeDb: narrowed,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );
  if ("code" in response) {
    throw new TypeError(`get-messages failed: ${JSON.stringify(response)}`);
  }
  expect(response.forkProvenance).toEqual({ type: "parent-unavailable" });
});

test("a thread that was never forked reports no provenance", async () => {
  const source = await seedThread({ texts: ["Ask"] });

  const response = await getMessages.handler(
    asTestRaw<MessagesCtx>({
      getWorkspaceAccess: async () => await Promise.resolve(null),
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      params: { threadId: source.threadId },
      query: {},
      request: new Request("http://localhost/v1/chat/threads/messages"),
      route: "/v1/chat/threads/:threadId/messages" satisfies ApiRoutePath,
      safeDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
    }),
  );

  expect(response).toMatchObject({ forkProvenance: { type: "none" } });
});

test("a source attachment whose storage object is gone is skipped, not fatal", async () => {
  const source = await seedThread({
    texts: ["See the exhibit", "Reviewed"],
    withAttachment: true,
  });
  const attachment = source.attachment;
  if (attachment === null) {
    throw new TypeError("expected a seeded attachment");
  }
  // A live row whose bytes are gone: the shape a crash between an object
  // delete and its row delete leaves behind.
  fakeS3.objects.delete(`${BUCKET}/${attachment.s3Key}`);
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const copiedFiles = await testDb
    .select({ id: userFiles.id })
    .from(userFiles)
    .where(eq(userFiles.threadId, newThreadId))
    .limit(1);
  expect(copiedFiles).toHaveLength(0);
  // Nothing to share, so the reference is inherited as-is rather than pointed
  // at a copy that would have no bytes either.
  const copiedMessages = await readMessages(newThreadId);
  expect(copiedMessages).toHaveLength(2);
  expect(JSON.stringify(copiedMessages.at(0)?.content)).toContain(
    toUserFileUrl(attachment.fileId),
  );
});

test("a metered fork reports capacity refusal without creating a copy", async () => {
  const source = await seedThread({
    texts: ["See the exhibit", "Reviewed"],
    withAttachment: true,
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);
  const policyId = createSafeId<"usagePolicy">();
  const entitlementId = createSafeId<"usageEntitlement">();
  const assignmentId = createSafeId<"usageSeatAssignment">();
  await testDb.insert(usagePolicies).values({
    id: policyId,
    policyKey: `chat-fork-${policyId}`.slice(0, 64),
    displayName: "Chat fork capacity fixture",
    monthlyUsageUnits: 0,
    storageBytesPerAssignment: 1n,
  });
  await testDb.insert(usageEntitlements).values({
    id: entitlementId,
    organizationId: ids.orgA,
    usagePolicyId: policyId,
    status: "active",
    seats: 1,
    currentPeriodStart: new Date(Date.now() - 60_000),
    currentPeriodEnd: new Date(Date.now() + 60_000),
    source: "manual",
  });
  await testDb.insert(usageSeatAssignments).values({
    id: assignmentId,
    organizationId: ids.orgA,
    userId: ids.userA1,
  });

  const priorWorkerFlag = envBase.FEATURE_FILE_USAGE_LIMITS;
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
  try {
    const meteredFork = createForkThread({
      fileUsageDb:
        asTestRaw<
          NonNullable<Parameters<typeof copyOrganizationFile>[0]["db"]>
        >(testDb),
      flushSearchRepairs: flushSearchRepairsMock,
    });
    const refused = await meteredFork.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    );
    expect(refused).toMatchObject({ code: 413 });
    expect(await readFork(newThreadId)).toBeUndefined();
    expect(
      await testDb
        .select({ id: userFiles.id })
        .from(userFiles)
        .where(eq(userFiles.threadId, newThreadId)),
    ).toHaveLength(0);
  } finally {
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", priorWorkerFlag);
    await testDb
      .delete(usageSeatAssignments)
      .where(eq(usageSeatAssignments.id, assignmentId));
    await testDb
      .delete(usageEntitlements)
      .where(eq(usageEntitlements.id, entitlementId));
    await testDb.delete(usagePolicies).where(eq(usagePolicies.id, policyId));
  }
});

test.each(["available", "inaccessible"])(
  "a metered fork skips a missing source object when its thumbnail is %s",
  async (thumbnailState) => {
    const source = await seedThread({
      texts: ["See the exhibit", "Reviewed"],
      withAttachment: true,
    });
    const attachment = source.attachment;
    if (attachment === null) {
      throw new TypeError("expected a seeded attachment");
    }
    fakeS3.objects.delete(`${BUCKET}/${attachment.s3Key}`);
    if (thumbnailState === "inaccessible") {
      fakeS3.failNext({
        method: "HEAD",
        key: attachment.thumbnailKey,
        code: "AccessDenied",
        status: 403,
      });
    }
    const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(newThreadId);
    const previousKeys = new Set(
      (
        await testDb
          .select({ objectKey: organizationFileObjects.objectKey })
          .from(organizationFileObjects)
          .where(eq(organizationFileObjects.organizationId, ids.orgA))
      ).map((row) => row.objectKey),
    );
    const fileUsageDb =
      asTestRaw<NonNullable<Parameters<typeof copyOrganizationFile>[0]["db"]>>(
        testDb,
      );

    const priorWorkerFlag = envBase.FEATURE_FILE_USAGE_LIMITS;
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    try {
      const meteredFork = createForkThread({
        fileUsageDb,
        flushSearchRepairs: flushSearchRepairsMock,
      });
      await expectForked(
        meteredFork.handler(
          forkContext({
            newThreadId,
            threadId: source.threadId,
            upToMessageId: messageAt(source, 1),
          }),
        ),
      );
      expect(
        await testDb
          .select({ id: userFiles.id })
          .from(userFiles)
          .where(eq(userFiles.threadId, newThreadId)),
      ).toHaveLength(0);
      const copiedMessages = await readMessages(newThreadId);
      expect(JSON.stringify(copiedMessages.at(0)?.content)).toContain(
        toUserFileUrl(attachment.fileId),
      );
      const remainingKeys = (
        await testDb
          .select({ objectKey: organizationFileObjects.objectKey })
          .from(organizationFileObjects)
          .where(eq(organizationFileObjects.organizationId, ids.orgA))
      ).map((row) => row.objectKey);
      expect(new Set(remainingKeys)).toEqual(previousKeys);
      expect(
        fakeS3.requests.filter(({ key }) => key === attachment.thumbnailKey),
      ).toHaveLength(0);
      expect(
        fakeS3.requests.filter(({ method }) => method === "COPY"),
      ).toHaveLength(0);
    } finally {
      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", priorWorkerFlag);
      const pending = await testDb
        .select({
          objectKey: organizationFileObjects.objectKey,
          writeId: organizationFileObjects.writeId,
        })
        .from(organizationFileObjects)
        .where(
          and(
            eq(organizationFileObjects.organizationId, ids.orgA),
            eq(organizationFileObjects.status, "reserved"),
          ),
        );
      for (const row of pending) {
        if (previousKeys.has(row.objectKey) || row.writeId === null) {
          continue;
        }
        await releaseOrganizationFileBytes(
          {
            status: "reserved",
            organizationId: ids.orgA,
            objectKey: row.objectKey,
            writeId: row.writeId,
          },
          fileUsageDb,
        );
      }
    }
  },
);

test.each([true, false])(
  "a missing main with an inaccessible thumbnail preserves later fork rounds (metered: %s)",
  async (metered) => {
    const source = await seedThread({
      texts: ["See the exhibits", "Reviewed"],
      withAttachment: true,
    });
    if (source.attachment === null) {
      throw new TypeError("expected a seeded attachment");
    }
    const attachments = [source.attachment];
    for (let index = 1; index < 130; index += 1) {
      attachments.push(
        await seedAttachment({
          organizationId: ids.orgA,
          threadId: source.threadId,
          userId: ids.userA1,
        }),
      );
    }
    expect(attachments.length).toBeGreaterThan(128);
    const first = attachments.at(0);
    const last = attachments.at(-1);
    if (!first || !last) {
      throw new TypeError("expected first and final round attachments");
    }
    await testDb
      .update(userFiles)
      .set({ fileName: "last-round-exhibit.png" })
      .where(eq(userFiles.id, last.fileId));
    await testDb
      .update(chatMessages)
      .set({
        content: toPersistedChatMessageContentV3({
          data: [
            { content: "See the exhibits", type: "text" },
            ...attachments.map((attachment) =>
              createChatAttachmentPart({
                filename: "exhibit.png",
                mimeType: IMAGE_MIME_TYPE,
                url: toUserFileUrl(attachment.fileId),
              }),
            ),
          ],
        }),
      })
      .where(eq(chatMessages.id, messageAt(source, 0)));
    // The main exists for its metered HEAD, then its COPY reports missing.
    // The ignored thumbnail failure must never stop unrelated later rounds.
    fakeS3.failNext({
      method: "COPY",
      copySourceKey: first.s3Key,
      code: "NoSuchKey",
      status: 404,
    });
    fakeS3.failNext({
      method: "COPY",
      copySourceKey: first.thumbnailKey,
      code: "AccessDenied",
      status: 403,
    });
    const previousObjects = await testDb
      .select()
      .from(organizationFileObjects)
      .where(eq(organizationFileObjects.organizationId, ids.orgA));
    const previousKeys = new Set(previousObjects.map((row) => row.objectKey));
    const previousUsage = (
      await testDb
        .select()
        .from(organizationFileUsage)
        .where(eq(organizationFileUsage.organizationId, ids.orgA))
    ).at(0);
    const fileUsageDb =
      asTestRaw<NonNullable<Parameters<typeof copyOrganizationFile>[0]["db"]>>(
        testDb,
      );

    const priorWorkerFlag = envBase.FEATURE_FILE_USAGE_LIMITS;
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", metered);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", metered);
    const newThreadId = createSafeId<"chatThread">();
    seededThreadIds.push(newThreadId);
    try {
      const fork = createForkThread({
        fileUsageDb,
        flushSearchRepairs: flushSearchRepairsMock,
      });
      const pending = fork.handler(
        forkContext({
          newThreadId,
          threadId: source.threadId,
          upToMessageId: messageAt(source, 1),
        }),
      );
      await pending;
      expect(
        fakeS3.requests.filter(
          ({ method, copySourceKey }) =>
            method === "COPY" && copySourceKey === first.s3Key,
        ),
      ).toHaveLength(1);
      if (metered) {
        expect(
          fakeS3.requests.filter(
            ({ method, key }) => method === "HEAD" && key === first.s3Key,
          ),
        ).toHaveLength(1);
      }
      await expectForked(pending);
      const copiedFiles = await testDb
        .select()
        .from(userFiles)
        .where(eq(userFiles.threadId, newThreadId));
      expect(copiedFiles).toHaveLength(129);
      expect(
        copiedFiles.find((file) => file.fileName === "last-round-exhibit.png"),
      ).toBeDefined();
      expect(
        fakeS3.requests.filter(
          ({ method, copySourceKey }) =>
            method === "COPY" && copySourceKey === first.s3Key,
        ),
      ).toHaveLength(1);
      expect(
        fakeS3.requests.filter(
          ({ method, copySourceKey }) =>
            method === "COPY" && copySourceKey === last.s3Key,
        ),
      ).toHaveLength(1);
      expect(
        fakeS3.requests.filter(
          ({ key, copySourceKey }) =>
            key === first.thumbnailKey || copySourceKey === first.thumbnailKey,
        ),
      ).toHaveLength(0);
      for (const file of copiedFiles) {
        expect(fakeS3.objects.has(`${BUCKET}/${file.s3Key}`)).toBe(true);
        expect(file.thumbnailFileId).not.toBeNull();
        expect(
          fakeS3.objects.has(
            `${BUCKET}/${createUserFileThumbnailKey({ sourceKey: file.s3Key, thumbnailFileId: file.thumbnailFileId ?? "", organizationId: ids.orgA, uploaderUserId: ids.userA1 }) ?? panic("The copied attachment key must have a valid owner")}`,
          ),
        ).toBe(true);
      }
      const copiedMessages = await readMessages(newThreadId);
      expect(JSON.stringify(copiedMessages.at(0)?.content)).toContain(
        toUserFileUrl(first.fileId),
      );
      expect(JSON.stringify(copiedMessages.at(0)?.content)).not.toContain(
        toUserFileUrl(last.fileId),
      );
      const objects = await testDb
        .select()
        .from(organizationFileObjects)
        .where(eq(organizationFileObjects.organizationId, ids.orgA));
      const added = objects.filter((row) => !previousKeys.has(row.objectKey));
      expect(added).toHaveLength(metered ? 258 : 0);
      expect(
        added.every(
          (row) => row.status === "committed" && row.writeId === null,
        ),
      ).toBe(true);
      const usage = (
        await testDb
          .select()
          .from(organizationFileUsage)
          .where(eq(organizationFileUsage.organizationId, ids.orgA))
      ).at(0);
      expect(
        (usage?.committedBytes ?? 0n) - (previousUsage?.committedBytes ?? 0n),
      ).toBe(metered ? 2967n : 0n);
      expect(usage?.reservedBytes ?? 0n).toBe(
        previousUsage?.reservedBytes ?? 0n,
      );
    } finally {
      // Settle test-owned identities before restoring the flag; uncertain
      // reservation retention remains part of the production helper contract.
      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
      const added = (
        await testDb
          .select()
          .from(organizationFileObjects)
          .where(eq(organizationFileObjects.organizationId, ids.orgA))
      ).filter((row) => !previousKeys.has(row.objectKey));
      for (const row of added) {
        if (row.writeId === null) {
          continue;
        }
        await releaseOrganizationFileBytes(
          {
            status: "reserved",
            organizationId: ids.orgA,
            objectKey: row.objectKey,
            writeId: row.writeId,
          },
          fileUsageDb,
        );
      }
      await removeOrganizationFilesBytes(
        added.map((row) => row.objectKey),
        fileUsageDb,
      );

      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", priorWorkerFlag);
    }
  },
);

test("a missing thumbnail copies the attachment without one", async () => {
  const source = await seedThread({
    texts: ["See the exhibit", "Reviewed"],
    withAttachment: true,
  });
  const attachment = source.attachment;
  if (attachment === null) {
    throw new TypeError("expected a seeded attachment");
  }
  fakeS3.objects.delete(`${BUCKET}/${attachment.thumbnailKey}`);
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const copiedFile = (
    await testDb
      .select({
        s3Key: userFiles.s3Key,
        thumbnailFileId: userFiles.thumbnailFileId,
      })
      .from(userFiles)
      .where(eq(userFiles.threadId, newThreadId))
      .limit(1)
  ).at(0);
  if (!copiedFile) {
    throw new TypeError("expected the fork to own a duplicated file row");
  }
  expect(copiedFile.thumbnailFileId).toBeNull();
  expect(fakeS3.objects.has(`${BUCKET}/${copiedFile.s3Key}`)).toBe(true);
});

test("copies a prefix longer than one insert batch", async () => {
  const texts = Array.from({ length: 450 }, (_, index) => `Turn ${index}`);
  const source = await seedThread({ texts });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, texts.length - 1),
      }),
    ),
  );

  const copied = await readMessages(newThreadId);
  expect(messageTexts(copied)).toEqual(texts);
});

/** A local run of member A1 going in `threadId`, for the turn answering `userMessageId`. */
const seedLocalRun = async (
  threadId: SafeId<"chatThread">,
  userMessageId: SafeId<"chatMessage">,
) => {
  const seen = new Date("2026-01-01T00:00:00.000Z");
  const turnId = createSafeId<"chatTurn">();
  await testDb.insert(chatTurns).values({
    id: turnId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    threadId,
    userMessageId,
    status: "running",
    executionId: Bun.randomUUIDv7(),
    leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
  });
  const desktopId = Bun.randomUUIDv7();
  const deviceJkt = `jkt-${desktopId}`;
  await testDb.insert(desktopRunners).values({
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId,
    deviceJkt,
    keyId: `key-${desktopId}`,
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-test",
    connection: "connected",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: seen,
    lastSeenAt: seen,
  });
  const runId = Bun.randomUUIDv7();
  await testDb.insert(desktopRunnerRuns).values({
    runId,
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId,
    deviceJkt,
    harness: "codex",
    harnessVersion: "1.0.0",
    workspaceIds: [],
    state: "running",
    leaseExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
    chatThreadId: threadId,
    chatTurnId: turnId,
  });
  return runId;
};

/** The chat call id of a step of `runId`, and the key its content is stored under. */
const stepOf = (runId: string, name: string) => {
  const callId = `${runId.replaceAll("-", "")}_${name}`;
  return { callId, stepKey: sha256Hex(callId) };
};

/** Make the seeded answer show the steps of a local run, as a turn stores them. */
const showSteps = async (
  messageId: SafeId<"chatMessage">,
  callIds: readonly string[],
) => {
  await testDb
    .update(chatMessages)
    .set({
      content: toPersistedChatMessageContentV3(
        // SAFETY: a stored tool call as a turn on a computer writes it; the
        // builder checks every part it is given before it stores one.
        asTestRaw<Parameters<typeof toPersistedChatMessageContentV3>[0]>({
          data: [
            { content: "Done", type: "text" },
            ...callIds.map((id) => ({
              arguments: "{}",
              id,
              input: {},
              name: "command_execution",
              output: { status: "completed" },
              state: "complete",
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
              type: "tool-call",
            })),
          ],
        }),
      ),
    })
    .where(eq(chatMessages.id, messageId));
};

const stepRows = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      stepKey: chatLocalRunStepContents.stepKey,
      runId: chatLocalRunStepContents.runId,
      turnId: chatLocalRunStepContents.turnId,
      messageId: chatLocalRunStepContents.messageId,
      kind: chatLocalRunStepContents.kind,
      outcome: chatLocalRunStepContents.outcome,
      userFileId: chatLocalRunStepContents.userFileId,
    })
    .from(chatLocalRunStepContents)
    .where(eq(chatLocalRunStepContents.threadId, threadId))
    .orderBy(asc(chatLocalRunStepContents.kind));

test("a fork copies what its copied steps stored, each owned by the fork's own message", async () => {
  const source = await seedThread({
    texts: ["Run the tests", "Done", "And again", "Done again"],
    withAttachment: true,
  });
  const owner = { userId: ids.userA1, organizationId: ids.orgA };
  const runId = await seedLocalRun(source.threadId, messageAt(source, 0));
  const command = stepOf(runId, "call-1");
  const image = stepOf(runId, "call-2");
  const later = stepOf(runId, "call-3");
  await showSteps(messageAt(source, 1), [command.callId, image.callId]);
  await showSteps(messageAt(source, 3), [later.callId]);
  for (const [step, text] of [
    [command, "3 pass"],
    [later, "after the fork point"],
  ] as const) {
    await storeStepText(runnerDb(), {
      writer: { type: "run", owner, runId },
      stepKey: step.stepKey,
      kind: "command",
      content: maskStepText({ text, totalBytes: Buffer.byteLength(text) }),
    });
  }
  // The image a step viewed is a chat file of the source thread.
  const sourceImage = source.attachment?.fileId ?? panic("seeded no file");
  await storeStepImage(runnerDb(), {
    writer: { type: "run", owner, runId },
    stepKey: image.stepKey,
    sha256Hex: "a".repeat(64),
    userFileId: sourceImage,
    sizeBytes: 12,
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);

  const forked = await expectForked(
    forkThreadWithSteps.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );
  expect(forked.stepContent).toBe("complete");

  const forkAnswer = (await readMessages(newThreadId)).at(1)?.id;
  const copied = await stepRows(newThreadId);
  // The steps of the copied answer, and not the one past the fork point.
  expect(copied).toEqual([
    {
      stepKey: command.stepKey,
      runId,
      turnId: null,
      messageId: forkAnswer ?? null,
      kind: "command",
      outcome: "stored",
      userFileId: null,
    },
    {
      stepKey: image.stepKey,
      runId,
      turnId: null,
      messageId: forkAnswer ?? null,
      kind: "image",
      outcome: "stored",
      userFileId: expect.any(String),
    },
  ]);
  // The fork names its own copy of the image, never the source's file.
  const forkImage = copied.at(1)?.userFileId;
  expect(forkImage).not.toBe(sourceImage);
  const [forkFile] = await testDb
    .select({ threadId: userFiles.threadId })
    .from(userFiles)
    .where(eq(userFiles.id, toSafeId<"userFile">(forkImage ?? "")));
  expect(forkFile).toEqual({ threadId: newThreadId });
  // The member reads the copied text in the fork, in their own scope.
  expect(
    (
      await readVisibleStepContent(safeDb, {
        owner,
        threadId: newThreadId,
        stepKey: command.stepKey,
      })
    ).unwrap(),
  ).toMatchObject({ type: "text", kind: "command", text: "3 pass" });

  // A copy goes with the fork's message; the source keeps its own.
  await testDb
    .delete(chatMessages)
    .where(eq(chatMessages.id, forkAnswer ?? panic("the fork has no answer")));
  expect(await stepRows(newThreadId)).toEqual([]);
  expect(await stepRows(source.threadId)).toHaveLength(3);
});

test("a fork whose step content did not copy says so, and the same request again completes it", async () => {
  const source = await seedThread({ texts: ["Run the tests", "Done"] });
  const owner = { userId: ids.userA1, organizationId: ids.orgA };
  const runId = await seedLocalRun(source.threadId, messageAt(source, 0));
  const step = stepOf(runId, "call-1");
  await showSteps(messageAt(source, 1), [step.callId]);
  await storeStepText(runnerDb(), {
    writer: { type: "run", owner, runId },
    stepKey: step.stepKey,
    kind: "command",
    content: maskStepText({ text: "3 pass", totalBytes: 6 }),
  });
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(newThreadId);
  const request = async () =>
    await expectForked(
      forkThreadWithSteps.handler(
        forkContext({
          newThreadId,
          threadId: source.threadId,
          upToMessageId: messageAt(source, 1),
        }),
      ),
    );
  const readStep = async () =>
    (
      await readVisibleStepContent(safeDb, {
        owner,
        threadId: newThreadId,
        stepKey: step.stepKey,
      })
    ).unwrap();

  // The copy fails once: the fork is returned whole, and says what it lacks.
  stepCopy.failuresLeft = 1;
  const first = await request();
  expect(first).toMatchObject({
    stepContent: "incomplete",
    threadId: newThreadId,
  });
  expect(messageTexts(await readMessages(newThreadId))).toEqual([
    "Run the tests",
    "Done",
  ]);
  expect(await stepRows(newThreadId)).toEqual([]);
  // The step reads as not copied, never as something that was never stored.
  expect(await readStep()).toEqual({ type: "not_copied" });

  // The same request again finds the fork and copies what is missing.
  const second = await request();
  expect(second).toMatchObject({
    stepContent: "complete",
    threadId: newThreadId,
  });
  const copied = await stepRows(newThreadId);
  expect(copied).toHaveLength(1);
  expect(await readStep()).toMatchObject({ type: "text", text: "3 pass" });

  // A third time changes nothing.
  const third = await request();
  expect(third).toMatchObject({ stepContent: "complete" });
  expect(await stepRows(newThreadId)).toEqual(copied);
  expect(await readMessages(newThreadId)).toHaveLength(2);
});

test.each(COMMIT_FAULTS)(
  "a fork settles its copied files after %s",
  async (fault) => {
    const source = await seedThread({
      texts: ["See the exhibit", "Reviewed"],
      withAttachment: true,
    });
    const newThreadId = createSafeId<"chatThread">();
    seededThreadIds.push(newThreadId);
    const faulty = withCommitFault(
      driverScopedDb(
        createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
      ),
      fault,
    );
    const response = await forkThread.handler(
      forkContext({
        db: safeDbFromScoped(faulty.scopedDb),
        newThreadId,
        recordAuditEvent: faulty.insideWrite,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    );
    const copiedKeys = fakeS3.requests
      .filter(({ method }) => method === "COPY")
      .map(({ key }) => key.replace(`${BUCKET}/`, ""));
    // The attachment and its thumbnail.
    expect(copiedKeys).toHaveLength(2);
    const storedCopies = copiedKeys.filter((key) =>
      fakeS3.objects.has(`${BUCKET}/${key}`),
    );
    const intents = await testDb
      .select({ objectKey: bufferObjectCleanupIntents.objectKey })
      .from(bufferObjectCleanupIntents)
      .where(inArray(bufferObjectCleanupIntents.objectKey, copiedKeys));
    const ownedByIntents = new Set(intents.map(({ objectKey }) => objectKey));
    const fork = await readFork(newThreadId);
    switch (fault) {
      case "write-refused":
        expect(response).toMatchObject({ code: 500 });
        expect(fork).toBeUndefined();
        expect(storedCopies).toEqual([]);
        break;
      case "commit-answer-lost":
        expect(response).toMatchObject({ threadId: newThreadId });
        expect(fork).toBeDefined();
        expect(await readMessages(newThreadId)).toHaveLength(2);
        expect(storedCopies).toEqual(copiedKeys);
        expect(ownedByIntents).toEqual(new Set());
        expect(flushSearchRepairsMock.mock.calls).toEqual([[[newThreadId]]]);
        expect(
          await testDb
            .select({ kind: searchProjectionRepairQueue.kind })
            .from(searchProjectionRepairQueue)
            .where(eq(searchProjectionRepairQueue.sourceId, newThreadId)),
        ).toEqual([{ kind: "chat-thread" }]);
        break;
      case "commit-answer-and-read-lost":
        expect(response).toMatchObject({ code: 500 });
        expect(fork).toBeDefined();
        expect(storedCopies).toEqual(copiedKeys);
        expect(ownedByIntents).toEqual(new Set());
        break;
      case "commit-lost":
        expect(response).toMatchObject({ code: 500 });
        expect(fork).toBeUndefined();
        expect(storedCopies).toEqual(copiedKeys);
        // The sweeper owns what no stored row refers to.
        expect(ownedByIntents).toEqual(new Set(copiedKeys));
        break;
      default:
        fault satisfies never;
    }
  },
);

const COMPUTER_TARGET: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "auto",
  folder: {
    desktopId: "00000000-0000-4000-8000-000000000011",
    linkId: "00000000-0000-4000-8000-000000000022",
    name: "Case files",
  },
  reasoningEffort: null,
};

const USABLE_CLOUD_ORG_CONFIG: OrgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-key" }],
  overrideModels: { chat: { provider: "openai", modelId: "gpt-5.4" } },
  decision: null,
};

test("branching an own computer chat keeps its run target so follow-ups and a next turn make no cloud call", async () => {
  const source = await seedThread({
    texts: ["Check the local lease draft", "Clause 4 has a break option."],
  });
  await testDb
    .update(chatThreads)
    .set({ chatLocalRunTarget: COMPUTER_TARGET, chatCloudApprovals: null })
    .where(eq(chatThreads.id, source.threadId));

  const newThreadId = createSafeId<"chatThread">();
  seededThreadIds.push(newThreadId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const forkedRow = (
    await testDb
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, newThreadId))
      .limit(1)
  ).at(0);
  expect(forkedRow).toEqual({
    chatCloudApprovals: null,
    chatLocalRunTarget: COMPUTER_TARGET,
  });

  // Follow-ups on the forked thread with a usable cloud model and no connected
  // computer must not call the cloud model.
  const suggestHandler = createGetSuggestedPrompts((db) => {
    const base = customerCompletionDeps(db);
    return {
      ...base,
      readAccess: async () => await Promise.resolve("allowed"),
      control: {
        ...base.control,
        readMemberRunners: async () => await Promise.resolve(Result.ok([])),
      },
    };
  });
  const suggested = await suggestHandler.handler(
    asTestRaw<Parameters<typeof suggestHandler.handler>[0]>({
      ...forkContext({
        newThreadId,
        threadId: newThreadId,
      }),
      params: { threadId: newThreadId },
      query: { workspaceId: undefined },
      getOrgAISettings: async () =>
        await Promise.resolve({
          orgAIConfig: USABLE_CLOUD_ORG_CONFIG,
          orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
          promptCachingEnabled: false,
          managedAIResidency: "eu",
          desktopAIActions: "preferred",
          lawSuggestions: "off",
        }),
    }),
  );
  expect(suggested).toEqual({
    prompts: [],
    absence: {
      type: "unavailable",
      code: AI_FAILURE_CODES.local_runner_unavailable,
    },
  });

  // Next turn on the forked thread keeps the computer target and withholds
  // cloud side models even when a cloud provider is configured.
  testState.setConfig("FEATURE_ORG_ACCESS_STATE", false);
  const placed = await decideChatTurnPlace({
    consult: undefined,
    devModelId: undefined,
    getOrgAISettings: async () =>
      await Promise.resolve({
        orgAIConfig: USABLE_CLOUD_ORG_CONFIG,
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
        promptCachingEnabled: false,
        managedAIResidency: "eu",
        desktopAIActions: "preferred",
        lawSuggestions: "off",
      }),
    organizationId: ids.orgA,
    runMode: undefined,
    runTarget: chatRunTargetOf(
      forkedRow ?? { chatCloudApprovals: null, chatLocalRunTarget: null },
    ),
    safeDb,
    thread: { chatModel: null, chatReasoningEffort: null },
    userId: ids.userA1,
  });
  expect(placed.isOk()).toBe(true);
  if (placed.isOk()) {
    expect(placed.value.type).toBe("computer");
    expect(placed.value.sideModels.type).toBe("unavailable");
    if (placed.value.sideModels.type === "unavailable") {
      expect(placed.value.sideModels.reason.code).toBe(
        SKILL_FROM_CHAT_REFUSAL_CODE.localRunThread,
      );
    }
  }
});

test("a branch of an own chat keeps its placeholders, and a copy of a shared one takes none", async () => {
  const source = await seedThread({ texts: ["Dopis", "Hotovo."] });
  const stored = [
    { label: "ORGANIZATION", number: 1, original: "Harbourline" },
    { label: "PERSON", number: 7, original: "Tomáš Vrbický" },
  ];
  await testDb
    .insert(chatThreadPlaceholders)
    .values(stored.map((row) => ({ ...row, threadId: source.threadId })));
  // What a connected service returned under one of them.
  const connectorId = createSafeId<"mcpConnector">();
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug: `registry-${connectorId}`,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "none",
  });
  const connectionId = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id: connectionId,
    connectorId,
    organizationId: ids.orgA,
    status: "connected",
    userId: ids.userA1,
  });
  const returned = {
    connectionId,
    label: "PERSON",
    number: 7,
    sourceKey: "source",
    value: "TOMÁŠ VRBICKÝ",
  };
  await testDb
    .insert(chatPlaceholderOrigins)
    .values({ ...returned, threadId: source.threadId });
  await testDb.insert(chatThreadShares).values({
    threadId: source.threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA2,
    role: "cowork",
    invitedByUserId: ids.userA1,
  });

  const placeholdersOfForkBy = async (userId: SafeId<"user">) => {
    const newThreadId = createSafeId<"chatThread">();
    seededThreadIds.push(newThreadId);
    await expectForked(
      forkThread.handler(
        forkContext({
          // As the member, so the thread's own access rules apply.
          db: scopedFor({
            organizationId: ids.orgA,
            userId,
            workspaceIds: [ids.wsA1, ids.wsA2],
          }),
          newThreadId,
          threadId: source.threadId,
          upToMessageId: messageAt(source, 1),
          userId,
        }),
      ),
    );
    const placeholders = await testDb
      .select({
        label: chatThreadPlaceholders.label,
        number: chatThreadPlaceholders.number,
        original: chatThreadPlaceholders.original,
      })
      .from(chatThreadPlaceholders)
      .where(eq(chatThreadPlaceholders.threadId, newThreadId))
      .orderBy(asc(chatThreadPlaceholders.label))
      .limit(10);
    const origins = await testDb
      .select({
        connectionId: chatPlaceholderOrigins.connectionId,
        label: chatPlaceholderOrigins.label,
        number: chatPlaceholderOrigins.number,
        sourceKey: chatPlaceholderOrigins.sourceKey,
        value: chatPlaceholderOrigins.value,
      })
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, newThreadId));
    return { origins, placeholders };
  };

  expect(await placeholdersOfForkBy(ids.userA1)).toEqual({
    origins: [returned],
    placeholders: stored,
  });
  expect(await placeholdersOfForkBy(ids.userA2)).toEqual({
    origins: [],
    placeholders: [],
  });
  await testDb.delete(mcpConnectors).where(eq(mcpConnectors.id, connectorId));
});

test("copying a shared computer chat clears the owner's run target and linked folder, while branching an own cloud chat keeps its approvals", async () => {
  const sharedComputer = await seedThread({
    texts: ["Summarize the local notes", "Summary ready."],
  });
  await testDb
    .update(chatThreads)
    .set({ chatLocalRunTarget: COMPUTER_TARGET, chatCloudApprovals: null })
    .where(eq(chatThreads.id, sharedComputer.threadId));
  await testDb.insert(chatThreadShares).values({
    threadId: sharedComputer.threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA2,
    role: "view",
    invitedByUserId: ids.userA1,
  });

  const sharedCopyId = createSafeId<"chatThread">();
  seededThreadIds.push(sharedCopyId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId: sharedCopyId,
        threadId: sharedComputer.threadId,
        upToMessageId: messageAt(sharedComputer, 1),
        userId: ids.userA2,
      }),
    ),
  );
  const sharedCopyRow = (
    await testDb
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, sharedCopyId))
      .limit(1)
  ).at(0);
  expect(sharedCopyRow).toEqual({
    chatCloudApprovals: null,
    chatLocalRunTarget: null,
  });

  const ownCloud = await seedThread({
    texts: ["Check cloud approvals", "Checked."],
  });
  await testDb
    .update(chatThreads)
    .set({ chatLocalRunTarget: null, chatCloudApprovals: "auto" })
    .where(eq(chatThreads.id, ownCloud.threadId));
  const ownCloudForkId = createSafeId<"chatThread">();
  seededThreadIds.push(ownCloudForkId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId: ownCloudForkId,
        threadId: ownCloud.threadId,
        upToMessageId: messageAt(ownCloud, 1),
      }),
    ),
  );
  const ownCloudForkRow = (
    await testDb
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, ownCloudForkId))
      .limit(1)
  ).at(0);
  expect(ownCloudForkRow).toEqual({
    chatCloudApprovals: "auto",
    chatLocalRunTarget: null,
  });
});

test("branching an own chat with a stored place the contract no longer reads keeps both columns and send mode", async () => {
  const legacyTarget = asTestRaw<ChatLocalRunTarget>({
    kind: "local",
    harness: "retired-harness",
    model: "retired-model",
  });
  const source = await seedThread({
    texts: ["Check the legacy local run", "Checked."],
  });
  await testDb
    .update(chatThreads)
    .set({ chatLocalRunTarget: legacyTarget, chatCloudApprovals: "auto" })
    .where(eq(chatThreads.id, source.threadId));

  const ownForkId = createSafeId<"chatThread">();
  seededThreadIds.push(ownForkId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId: ownForkId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
      }),
    ),
  );

  const [sourceRow, forkedRow] = await Promise.all(
    [source.threadId, ownForkId].map(async (id) =>
      (
        await testDb
          .select({
            chatCloudApprovals: chatThreads.chatCloudApprovals,
            chatLocalRunTarget: chatThreads.chatLocalRunTarget,
            usedAnonymization: chatThreads.usedAnonymization,
          })
          .from(chatThreads)
          .where(eq(chatThreads.id, id))
          .limit(1)
      ).at(0),
    ),
  );
  expect(forkedRow).toEqual({
    chatCloudApprovals: "auto",
    chatLocalRunTarget: legacyTarget,
    usedAnonymization: false,
  });
  expect(threadStoredContentSendModeOf(forkedRow)).toBe(
    THREAD_STORED_CONTENT_SEND_MODE.memberComputer,
  );
  expect(threadStoredContentSendModeOf(forkedRow)).toBe(
    threadStoredContentSendModeOf(sourceRow),
  );

  // Sharing that same thread with a colleague still clears both columns on their copy.
  await testDb.insert(chatThreadShares).values({
    threadId: source.threadId,
    organizationId: ids.orgA,
    targetKind: "member",
    userId: ids.userA2,
    role: "view",
    invitedByUserId: ids.userA1,
  });
  const sharedCopyId = createSafeId<"chatThread">();
  seededThreadIds.push(sharedCopyId);
  await expectForked(
    forkThread.handler(
      forkContext({
        newThreadId: sharedCopyId,
        threadId: source.threadId,
        upToMessageId: messageAt(source, 1),
        userId: ids.userA2,
      }),
    ),
  );
  const sharedCopyRow = (
    await testDb
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, sharedCopyId))
      .limit(1)
  ).at(0);
  expect(sharedCopyRow).toEqual({
    chatCloudApprovals: null,
    chatLocalRunTarget: null,
  });
});
