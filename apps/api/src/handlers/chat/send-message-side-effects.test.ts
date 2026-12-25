import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { envBase } from "@/api/env-base";
import { EMPTY_CHAT_HISTORY_SNAPSHOT } from "@/api/handlers/chat/history-window";
import type { ChatThreadState } from "@/api/handlers/chat/send-message-thread";
import type { UploadedChatFile } from "@/api/handlers/chat/upload-files";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testFileKey } from "@/api/tests/helpers/file-key";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import { rollbackUnpersistedChatSideEffects } from "./send-message-side-effects";

const bucket = envBase.S3_BUCKET;
let fake: FakeS3;

const threadId = toSafeId<"chatThread">("00000000-0000-0000-0000-000000000001");
const userId = toSafeId<"user">("00000000-0000-0000-0000-000000000002");
const organizationId = toSafeId<"organization">("organization_test");
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000003",
);
const rollbackToken = "rollback-token";
const pgDialect = new PgDialect();
const allowDeletion = async () => Result.ok();

const selectNoChatMessages = () => ({
  from: () => ({
    where: () => sql`select 1 where false`,
  }),
});

const threadData: ChatThreadState["data"] = {
  writeAccess: {
    writer: { type: "owner" },
    contextMode: "private",
    runTargets: "any",
  },
  chatLocalRunTarget: null,
  chatCloudApprovals: null,
  contextMatterIds: [],
  dataWorkspaceIds: [workspaceId],
  firstSend: true,
  historySnapshot: EMPTY_CHAT_HISTORY_SNAPSHOT,
  id: threadId,
  messages: [],
  sendFields: {
    activeSkill: null,
    contextMatterIds: [],
    dataWorkspaceIds: [workspaceId],
    subjectDecisionId: null,
  },
  title: "New thread",
  webSearchEnabled: false,
  workspaceId,
};

describe("send-message side-effect rollback", () => {
  beforeEach(() => {
    fake = startFakeS3();
  });

  afterEach(() => {
    fake.stop();
  });

  test("deletes a created thread while its ownership marker matches", async () => {
    const where = mock((condition: SQL) => ({
      returning: async () => {
        const { params } = pgDialect.sqlToQuery(condition);
        return params.includes(rollbackToken) && params.includes(userId)
          ? [{ id: threadId }]
          : [];
      },
    }));
    const recordAuditEvent = mock(async () => undefined);
    const { safeDb } = createScopedDbMock({
      delete: () => ({
        where,
      }),
      select: selectNoChatMessages,
    });

    const result = await rollbackUnpersistedChatSideEffects({
      organizationId,
      checkHold: allowDeletion,
      recordAuditEvent,
      safeDb,
      threadId,
      threadState: { type: "created", data: threadData, rollbackToken },
      uploadedFiles: [],
      userId,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(where).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test("preserves a created thread after an adopter changes its marker", async () => {
    const adoptedRollbackToken = "adopted-rollback-token";
    const where = mock((condition: SQL) => ({
      returning: async () => {
        const { params } = pgDialect.sqlToQuery(condition);
        return params.includes(adoptedRollbackToken) && params.includes(userId)
          ? [{ id: threadId }]
          : [];
      },
    }));
    const recordAuditEvent = mock(async () => undefined);
    const { safeDb } = createScopedDbMock({
      delete: () => ({
        where,
      }),
      select: selectNoChatMessages,
    });

    const result = await rollbackUnpersistedChatSideEffects({
      organizationId,
      checkHold: allowDeletion,
      recordAuditEvent,
      safeDb,
      threadId,
      threadState: { type: "created", data: threadData, rollbackToken },
      uploadedFiles: [],
      userId,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(where).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test("never deletes an existing thread", async () => {
    const deleteThread = mock(() => ({ where: async () => undefined }));
    const recordAuditEvent = mock(async () => undefined);
    const { safeDb } = createScopedDbMock({ delete: deleteThread });

    const result = await rollbackUnpersistedChatSideEffects({
      organizationId,
      recordAuditEvent,
      safeDb,
      threadId,
      threadState: { type: "existing", adoption: null, data: threadData },
      uploadedFiles: [],
      userId,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(deleteThread).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test("removes uploaded attachments without deleting an existing thread", async () => {
    const deleteRowsWhere = mock(async () => undefined);
    const deleteRows = mock(() => ({ where: deleteRowsWhere }));
    const recordAuditEvent = mock(async () => undefined);
    const recordCleanup = mock(async () => undefined);
    const { safeDb } = createScopedDbMock({
      delete: deleteRows,
      insert: () => ({ values: recordCleanup }),
      query: {
        chatThreads: {
          findFirst: async () => ({
            organizationId,
          }),
        },
      },
      select: () => createSelectQueryMock([]),
      selectDistinctOn: () => createSelectQueryMock([]),
    });
    const uploadedFile: UploadedChatFile = {
      id: toSafeId<"userFile">("00000000-0000-0000-0000-000000000004"),
      s3Key: testFileKey("chat/thread/attachment.txt"),
      thumbnailS3Key: null,
      storedFor: {
        type: "message",
        messageId: toSafeId<"chatMessage">(
          "00000000-0000-0000-0000-000000000005",
        ),
      },
    };
    fake.put(bucket, uploadedFile.s3Key, "attachment body");

    const result = await rollbackUnpersistedChatSideEffects({
      organizationId,
      recordAuditEvent,
      safeDb,
      threadId,
      threadState: { type: "existing", adoption: null, data: threadData },
      uploadedFiles: [uploadedFile],
      userId,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(fake.objects.size).toBe(1);
    expect(fake.requests.filter(({ method }) => method === "DELETE")).toEqual(
      [],
    );
    expect(recordCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ s3Keys: [uploadedFile.s3Key] }),
    );
    expect(deleteRows).toHaveBeenCalledTimes(1);
    expect(deleteRowsWhere).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        resourceId: uploadedFile.id,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_FILE,
      }),
    ]);
  });
});
