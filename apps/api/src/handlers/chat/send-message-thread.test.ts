import { Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";
import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";

import type { SafeDb } from "@/api/db/safe-db";
import type { chatThreads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import { loadThread } from "./send-message-thread";

const organizationId = toSafeId<"organization">(
  "00000000-0000-0000-0000-000000000001",
);
const userId = toSafeId<"user">("00000000-0000-0000-0000-000000000002");
/** What a thread read selects about its owner and shares, for the caller's own private thread. */
const OWN_PRIVATE_THREAD = {
  userId,
  sharedRole: null,
  shared: false,
  coworkShared: false,
};
const threadId = toSafeId<"chatThread">("00000000-0000-0000-0000-000000000003");
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000004",
);
const otherWorkspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000005",
);

describe("send-message thread loading", () => {
  test("rejects an existing thread whose scope differs from the request", async () => {
    const insert = mock(() => ({ values: async () => undefined }));
    const findFirst = mock(async () => ({
      chatModel: null,
      chatReasoningEffort: null,
      contextMatterIds: [],
      dataWorkspaceIds: [otherWorkspaceId],
      id: threadId,
      title: "Existing thread",
      rollbackToken: null,
      webSearchEnabled: false,
      workspaceId: otherWorkspaceId,
    }));
    const { safeDb } = createScopedDbMock({
      insert,
      query: {
        chatThreads: {
          findFirst,
        },
      },
    });

    const result = await loadThread({
      initialDataWorkspaceIds: [],
      initialContextMatterIds: [],
      organizationId,
      recordAuditEvent: async () => undefined,
      safeDb,
      subjectDecisionId: null,
      threadId,
      title: "Incoming title",
      userId,
      workspaceId,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      throw new Error("Expected the scope mismatch to fail");
    }
    expect(result.error).toMatchObject({
      message: "Chat thread scope does not match request",
      status: 400,
    });
    expect(insert).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { eq: threadId },
          organizationId: { eq: organizationId },
          RAW: expect.any(Function),
        },
      }),
    );
  });

  test("initializes a workspace thread with its workspace in the data scope", async () => {
    await expectCreatedThreadDataScope(workspaceId, [workspaceId]);
  });

  test("initializes an organization thread with an empty data scope", async () => {
    await expectCreatedThreadDataScope(null, []);
  });

  test("copies an origin draft's data scope before its first message persists", async () => {
    await expectCreatedThreadDataScope(
      null,
      [workspaceId, otherWorkspaceId],
      [workspaceId, otherWorkspaceId],
    );
  });

  test("keeps the destination workspace in a draft thread's inherited scope", async () => {
    await expectCreatedThreadDataScope(
      workspaceId,
      [workspaceId, otherWorkspaceId],
      [otherWorkspaceId],
    );
  });

  test("retries creation when rollback deletes before the adoption claim", async () => {
    const rollbackToken = "rollback-token";
    let lookupCount = 0;
    const insertValues = mock(async () => undefined);
    const claimReturning = mock(async () => []);
    const { safeDb } = createScopedDbMock({
      insert: () => ({ values: insertValues }),
      query: {
        chatThreads: {
          findFirst: async () => {
            lookupCount += 1;
            if (lookupCount > 1) {
              return null;
            }
            return {
              ...OWN_PRIVATE_THREAD,
              chatModel: null,
              chatReasoningEffort: null,
              contextMatterIds: [],
              dataWorkspaceIds: [workspaceId],
              id: threadId,
              title: "Concurrent thread",
              rollbackToken,
              webSearchEnabled: false,
              workspaceId,
            };
          },
        },
      },
      update: () => ({
        set: () => ({
          where: () => ({ returning: claimReturning }),
        }),
      }),
    });

    const result = await loadThread({
      initialDataWorkspaceIds: [],
      initialContextMatterIds: [],
      organizationId,
      recordAuditEvent: async () => undefined,
      safeDb,
      subjectDecisionId: null,
      threadId,
      title: "New thread",
      userId,
      workspaceId,
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value.type).toBe("created");
    expect(claimReturning).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledTimes(1);
  });

  test("propagates an audit unique violation instead of treating it as a thread race", async () => {
    const auditUniqueError = new DatabaseError({
      code: PG_ERROR.UNIQUE_VIOLATION,
      message: "Audit event already exists",
      cause: Object.assign(new Error("duplicate audit event"), {
        code: PG_ERROR.UNIQUE_VIOLATION,
        constraint: "audit_log_event_id_key",
      }),
    });
    const tx = transactionDouble({
      insert: () => ({ values: async () => undefined }),
      query: { chatThreads: { findFirst: async () => null } },
    });
    const safeDb: SafeDb = async (operation) =>
      await Result.tryPromise({
        try: async () => await operation(tx),
        catch: () => auditUniqueError,
      });
    const recordAuditEvent = mock(async () => {
      throw auditUniqueError;
    });

    const result = await loadThread({
      initialDataWorkspaceIds: [],
      initialContextMatterIds: [],
      organizationId,
      recordAuditEvent,
      safeDb,
      subjectDecisionId: null,
      threadId,
      title: "New thread",
      userId,
      workspaceId,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      throw new Error("Expected the audit write to fail");
    }
    expect(result.error).toBe(auditUniqueError);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
  });
});

const expectCreatedThreadDataScope = async (
  requestedWorkspaceId: SafeId<"workspace"> | null,
  expectedDataWorkspaceIds: SafeId<"workspace">[],
  initialDataWorkspaceIds: SafeId<"workspace">[] = [],
) => {
  const insertedRows: unknown[] = [];
  const insertValues = mock(async (values: unknown) => {
    insertedRows.push(values);
  });
  const recordAuditEvent = mock(async () => undefined);
  const { safeDb } = createScopedDbMock({
    insert: () => ({ values: insertValues }),
    query: { chatThreads: { findFirst: async () => null } },
  });

  const result = await loadThread({
    initialDataWorkspaceIds,
    initialContextMatterIds: [],
    organizationId,
    recordAuditEvent,
    safeDb,
    subjectDecisionId: null,
    threadId,
    title: "New thread",
    userId,
    workspaceId: requestedWorkspaceId,
  });

  expect(Result.isOk(result)).toBe(true);
  if (Result.isError(result)) {
    throw result.error;
  }
  if (result.value.type !== "created") {
    throw new Error("Expected a newly created thread");
  }
  expect(result.value).toMatchObject({
    type: "created",
    data: {
      dataWorkspaceIds: expectedDataWorkspaceIds,
      workspaceId: requestedWorkspaceId,
    },
    rollbackToken: expect.any(String),
  });
  expect(insertedRows).toEqual([
    expect.objectContaining({
      dataWorkspaceIds: expectedDataWorkspaceIds,
      rollbackToken: result.value.rollbackToken,
      workspaceId: requestedWorkspaceId,
    }),
  ]);
  expect(recordAuditEvent).toHaveBeenCalledTimes(1);
};

test("a co-worker's send into the owner's empty thread decides none of its fields", async () => {
  const { safeDb } = createScopedDbMock({
    query: {
      chatThreadCompactions: {
        findFirst: async () => await Promise.resolve(null),
      },
      chatThreads: {
        findFirst: async () =>
          await Promise.resolve({
            activeSkill: null,
            chatCloudApprovals: null,
            chatLocalRunTarget: null,
            contextMatterIds: [],
            coworkShared: true,
            dataWorkspaceIds: [otherWorkspaceId],
            id: threadId,
            rollbackToken: null,
            shared: true,
            sharedRole: CHAT_THREAD_PARTICIPANT_ROLE.cowork,
            subjectDecisionId: null,
            title: CHAT_THREAD_PLACEHOLDER_TITLE,
            userId: toSafeId<"user">("00000000-0000-0000-0000-000000000007"),
            webSearchEnabled: false,
            workspaceId: null,
          }),
      },
    },
    select: () => createSelectQueryMock([]),
  });

  const result = await loadThread({
    initialActiveSkill: { skillName: "review" },
    initialContextMatterIds: [workspaceId],
    initialDataWorkspaceIds: [workspaceId],
    organizationId,
    recordAuditEvent: async () => undefined,
    safeDb,
    subjectDecisionId: toSafeId<"caseLawDecision">(
      "00000000-0000-0000-0000-000000000006",
    ),
    threadId,
    title: "Incoming title",
    userId,
    workspaceId: null,
  });

  expect(result.unwrap()).toMatchObject({
    adoption: null,
    data: {
      firstSend: false,
      sendFields: {
        activeSkill: null,
        contextMatterIds: [],
        dataWorkspaceIds: [otherWorkspaceId],
        subjectDecisionId: null,
      },
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      writeAccess: { writer: { type: "coworker" } },
    },
    type: "existing",
  });
});

describe("the decision a thread is about", () => {
  const decisionId = toSafeId<"caseLawDecision">(
    "00000000-0000-0000-0000-000000000006",
  );

  test("a send that creates the thread records its decision", async () => {
    const insertedRows: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      insert: () => ({
        values: async (values: unknown) => {
          insertedRows.push(values);
        },
      }),
      query: { chatThreads: { findFirst: async () => null } },
    });

    const result = await loadThread({
      initialDataWorkspaceIds: [],
      initialContextMatterIds: [],
      organizationId,
      recordAuditEvent: async () => undefined,
      safeDb,
      subjectDecisionId: decisionId,
      threadId,
      title: "New thread",
      userId,
      workspaceId: null,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(insertedRows).toEqual([
      expect.objectContaining({ subjectDecisionId: decisionId }),
    ]);
  });

  test("the first send into a row a setting stored plans its decision and writes nothing", async () => {
    // What a composer setting chosen before the first message stores.
    const existingThread = {
      id: threadId,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      workspaceId: null,
      activeSkill: null,
      contextMatterIds: [],
      dataWorkspaceIds: [],
      webSearchEnabled: false,
      chatModel: "openai::gpt-5.4",
      chatReasoningEffort: null,
      chatLocalRunTarget: null,
      chatCloudApprovals: null,
      rollbackToken: null,
      subjectDecisionId: null,
    } satisfies Partial<typeof chatThreads.$inferSelect>;
    const insert = mock((_table: unknown) => ({
      values: async () => await Promise.resolve(),
    }));
    const audits: unknown[] = [];
    const { safeDb } = createScopedDbMock({
      insert,
      query: {
        chatThreads: {
          findFirst: async () =>
            await Promise.resolve({ ...OWN_PRIVATE_THREAD, ...existingThread }),
        },
        chatThreadCompactions: {
          findFirst: async () => await Promise.resolve(null),
        },
      },
      select: () => createSelectQueryMock([]),
      update: () => ({
        set: (values: Partial<typeof chatThreads.$inferInsert>) => ({
          where: () => ({
            returning: async () => {
              Object.assign(existingThread, values);
              return await Promise.resolve([{ id: threadId }]);
            },
          }),
        }),
      }),
    });

    const recordAuditEvent = async (_tx: unknown, event: unknown) => {
      audits.push(event);
      await Promise.resolve();
    };
    const result = await loadThread({
      initialActiveSkill: { skillName: "review" },
      initialDataWorkspaceIds: [],
      initialContextMatterIds: undefined,
      organizationId,
      recordAuditEvent,
      safeDb,
      subjectDecisionId: decisionId,
      threadId,
      title: "Incoming title",
      userId,
      workspaceId: null,
    });

    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value).toMatchObject({
      type: "existing",
      adoption: {
        request: {
          activeSkill: { skillName: "review" },
          subjectDecisionId: decisionId,
        },
        title: "Incoming title",
      },
      data: {
        firstSend: true,
        sendFields: {
          activeSkill: { skillName: "review" },
          subjectDecisionId: decisionId,
        },
        title: "Incoming title",
      },
    });
    // Accepting the send stores what loading its thread planned.
    expect(existingThread).toMatchObject({
      activeSkill: null,
      subjectDecisionId: null,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
    });
    expect(audits).toEqual([]);
    expect(insert).not.toHaveBeenCalled();
  });
});
