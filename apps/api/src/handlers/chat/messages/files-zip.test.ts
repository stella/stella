import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { ZipArchive } from "@stll/docx-core/zip";

import { auditLogs, chatMessages, userFiles } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  buildMessageFilesZipName,
  extractMessageUserFileIds,
  uniqueZipEntryName,
} from "@/api/handlers/chat/messages/files-zip.logic";
import type { PersistedChatMessageContent } from "@/api/handlers/chat/persisted-chat-types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { provePersistedChatMessageContentV3 } from "@/api/lib/chat/persisted-message-content";
import { createUserFileKey } from "@/api/lib/file-key";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import downloadMessageFilesZip from "./files-zip";

describe("message files.zip pure helpers", () => {
  test("uniqueZipEntryName strips path traversal and deduplicates with -2, -3 suffixes", () => {
    const seen = new Set<string>();
    const first = uniqueZipEntryName(seen, "../contracts/lease.docx");
    const second = uniqueZipEntryName(seen, "../contracts/lease.docx");
    const third = uniqueZipEntryName(seen, "../contracts/lease.docx");
    const noExtFirst = uniqueZipEntryName(seen, "summary");
    const noExtSecond = uniqueZipEntryName(seen, "summary");

    expect(first).not.toContain("..");
    expect(first).not.toContain("/");
    expect(first.endsWith(".docx")).toBe(true);
    expect(second).toBe(first.replace(/\.docx$/u, "-2.docx"));
    expect(third).toBe(first.replace(/\.docx$/u, "-3.docx"));
    expect(noExtFirst).toBe("summary");
    expect(noExtSecond).toBe("summary-2");
  });

  test("buildMessageFilesZipName uses sanitized thread title with date and falls back cleanly", () => {
    const fixedDate = new Date("2026-04-15T12:00:00.000Z");
    expect(
      String(buildMessageFilesZipName("Lease Review / Q2", fixedDate)),
    ).toBe("Lease Review _ Q2-2026-04-15.zip");
    expect(String(buildMessageFilesZipName("", fixedDate))).toBe(
      "stella-files-2026-04-15.zip",
    );
    expect(String(buildMessageFilesZipName(null, fixedDate))).toBe(
      "stella-files-2026-04-15.zip",
    );
  });

  test("extractMessageUserFileIds collects unique stella://file:: ids in order", () => {
    const id1 = createSafeId<"userFile">();
    const id2 = createSafeId<"userFile">();
    const extracted = extractMessageUserFileIds([
      { type: "text" },
      {
        type: "document",
        source: { type: "url", value: toUserFileUrl(id1) },
      },
      {
        type: "image",
        source: { type: "url", value: toUserFileUrl(id2) },
      },
      {
        type: "document",
        source: { type: "url", value: toUserFileUrl(id1) },
      },
      {
        type: "document",
        source: { type: "url", value: "https://external.invalid/file.pdf" },
      },
    ]);
    expect(extracted).toEqual([id1, id2]);
  });
});

describe("GET /v1/chat/threads/:threadId/messages/:messageId/files.zip", () => {
  const ids = createTestIds();
  let database: TestDatabase;
  let fake: FakeS3;

  // timeout: migrates and seeds the shared test database on a first run.
  beforeAll(async () => {
    fake = startFakeS3();
    database = await getTestDb();
    await setupRlsTestData(database, ids);
  }, 30_000);

  afterEach(() => {
    fake.objects.clear();
  });

  afterAll(async () => {
    fake.stop();
    await releaseTestDb();
  });

  const seedStoredFile = async (
    fileName: string,
    mimeType: string,
    bodyBytes: Uint8Array | null,
  ) => {
    const id = createSafeId<"userFile">();
    const s3Key = createUserFileKey({
      fileId: id,
      mimeType,
      organizationId: ids.orgA,
    });
    await database.insert(userFiles).values({
      id,
      userId: ids.userA1,
      fileName,
      mimeType,
      sizeBytes: bodyBytes?.byteLength ?? 10,
      sha256Hex: "a".repeat(64),
      s3Key,
      threadId: ids.chatThreadWorkspaceA1,
    });
    if (bodyBytes !== null) {
      fake.put(env.S3_BUCKET, s3Key, bodyBytes, mimeType);
    }
    return { id, s3Key };
  };

  const seedMessage = async (
    role: "assistant" | "user",
    parts: PersistedChatMessageContent["data"],
  ) => {
    const id = createSafeId<"chatMessage">();
    const content: PersistedChatMessageContent =
      provePersistedChatMessageContentV3(
        {
          version: 3,
          data: parts,
        },
        () => true,
      );
    await database.insert(chatMessages).values({
      id,
      threadId: ids.chatThreadWorkspaceA1,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      role,
      content,
    });
    return id;
  };

  const invokeHandler = async ({
    messageId,
    threadId = ids.chatThreadWorkspaceA1,
    organizationId = ids.orgA,
    userId = ids.userA1,
    workspaceIds = [ids.wsA1],
    workspaceId = ids.wsA1,
  }: {
    messageId: ReturnType<typeof createSafeId<"chatMessage">>;
    threadId?: ReturnType<typeof createSafeId<"chatThread">>;
    organizationId?: typeof ids.orgA;
    userId?: typeof ids.userA1;
    workspaceIds?: (typeof ids.wsA1)[];
    workspaceId?: typeof ids.wsA1;
  }) => {
    const request = new Request(
      `http://localhost/v1/chat/threads/${threadId}/messages/${messageId}/files.zip`,
    );
    return await downloadMessageFilesZip.handler(
      createTestHandlerContext<
        Parameters<typeof downloadMessageFilesZip.handler>[0]
      >({
        scopedDb: NO_DB,
        params: { threadId, messageId },
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
        workspaceId,
        safeDb: createSafeDb(database, workspaceIds, organizationId, userId),
        audit: createAuditRecorder({
          organizationId,
          workspaceId,
          userId,
          request,
          server: null,
        }),
        request,
      }),
    );
  };

  test("streams a valid ZIP with deduplicated filenames, security headers, and an audit log", async () => {
    const firstBytes = new TextEncoder().encode("First draft body");
    const secondBytes = new TextEncoder().encode("Second draft body");
    const first = await seedStoredFile(
      "memorandum.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      firstBytes,
    );
    const second = await seedStoredFile(
      "memorandum.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      secondBytes,
    );
    const messageId = await seedMessage("assistant", [
      {
        type: "document",
        source: {
          type: "url",
          value: toUserFileUrl(first.id),
          mimeType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        metadata: { filename: "memorandum.docx" },
      },
      {
        type: "document",
        source: {
          type: "url",
          value: toUserFileUrl(second.id),
          mimeType:
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        metadata: { filename: "memorandum.docx" },
      },
    ]);

    const response = await invokeHandler({ messageId });
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      return;
    }

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("content-disposition")).toContain(".zip");
    expect(response.headers.get("cache-control")).toBe("private, no-store");

    const bytes = new Uint8Array(await response.arrayBuffer());
    const archive = await ZipArchive.read(bytes);
    expect(archive.paths().toSorted()).toEqual([
      "memorandum-2.docx",
      "memorandum.docx",
    ]);
    expect(await archive.entry("memorandum.docx")?.text()).toBe(
      "First draft body",
    );
    expect(await archive.entry("memorandum-2.docx")?.text()).toBe(
      "Second draft body",
    );

    const audits = await database
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, messageId));
    expect(audits.length).toBe(1);
    expect(audits[0]?.action).toBe(AUDIT_ACTION.DOWNLOAD);
    expect(audits[0]?.resourceType).toBe(AUDIT_RESOURCE_TYPE.CHAT_MESSAGE);
  });

  test("rejects cross-tenant and unauthorized callers with 404", async () => {
    const stored = await seedStoredFile(
      "privileged-brief.pdf",
      "application/pdf",
      new TextEncoder().encode("Privileged content"),
    );
    const messageId = await seedMessage("assistant", [
      {
        type: "document",
        source: {
          type: "url",
          value: toUserFileUrl(stored.id),
          mimeType: "application/pdf",
        },
        metadata: { filename: "privileged-brief.pdf" },
      },
    ]);

    // Different organization
    const crossOrg = await invokeHandler({
      messageId,
      organizationId: ids.orgB,
      userId: ids.userB1,
      workspaceIds: [ids.wsB1],
      workspaceId: ids.wsB1,
    });
    expect(crossOrg).toMatchObject({ code: 404 });

    // Same organization, unshared user
    const unsharedUser = await invokeHandler({
      messageId,
      organizationId: ids.orgA,
      userId: ids.userA2,
      workspaceIds: [ids.wsA1],
      workspaceId: ids.wsA1,
    });
    expect(unsharedUser).toMatchObject({ code: 404 });
  });

  test("returns 404 when the message has no downloadable files or is not an assistant message", async () => {
    const emptyAssistantMessageId = await seedMessage("assistant", [
      { type: "text", content: "No files attached here." },
    ]);
    const emptyResponse = await invokeHandler({
      messageId: emptyAssistantMessageId,
    });
    expect(emptyResponse).toMatchObject({ code: 404 });

    const stored = await seedStoredFile(
      "client-upload.pdf",
      "application/pdf",
      new TextEncoder().encode("Uploaded by user"),
    );
    const userMessageId = await seedMessage("user", [
      {
        type: "document",
        source: {
          type: "url",
          value: toUserFileUrl(stored.id),
          mimeType: "application/pdf",
        },
        metadata: { filename: "client-upload.pdf" },
      },
    ]);
    const userResponse = await invokeHandler({ messageId: userMessageId });
    expect(userResponse).toMatchObject({ code: 404 });
  });

  test("skips missing storage objects cleanly and includes an error manifest", async () => {
    const analytics = installRecordingAnalytics();
    try {
      const present = await seedStoredFile(
        "schedule.pdf",
        "application/pdf",
        new TextEncoder().encode("Schedule data"),
      );
      const missing = await seedStoredFile(
        "expired.pdf",
        "application/pdf",
        null,
      );
      const messageId = await seedMessage("assistant", [
        {
          type: "document",
          source: {
            type: "url",
            value: toUserFileUrl(present.id),
            mimeType: "application/pdf",
          },
          metadata: { filename: "schedule.pdf" },
        },
        {
          type: "document",
          source: {
            type: "url",
            value: toUserFileUrl(missing.id),
            mimeType: "application/pdf",
          },
          metadata: { filename: "expired.pdf" },
        },
      ]);

      const response = await invokeHandler({ messageId });
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) {
        return;
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      const archive = await ZipArchive.read(bytes);
      expect(archive.paths().toSorted()).toEqual([
        "_DOWNLOAD ERRORS.txt",
        "schedule.pdf",
      ]);
      expect(await archive.entry("_DOWNLOAD ERRORS.txt")?.text()).toContain(
        "expired.pdf",
      );
    } finally {
      analytics.restore();
    }
  });
});
