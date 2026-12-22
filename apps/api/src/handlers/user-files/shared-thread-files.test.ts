import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";
import { UNSCANNED_CONTENT_WARNING } from "@stll/api-contract/file-scan-warnings";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

import {
  chatMessages,
  chatThreads,
  chatThreadShares,
  userFiles,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { loadChatMessagePage } from "@/api/handlers/chat/message-page";
import { toResponse } from "@/api/http/respond";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import readUserFileContent from "./read-content";
import readUserFileThumbnail from "./read-thumbnail";
import { createReadUserFileVisual } from "./read-visual";

const ids = createTestIds();
let database: TestDatabase;
let fake: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  fake = startFakeS3();
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  fake.stop();
  await releaseTestDb();
});

const OWNER = ids.userA1;
const COWORKER = ids.userA2;
const VIEWER = ids.userAdmin;
const PLACEHOLDER = "data:image/png;base64,AAAA";

/** A thread its owner shares, and a file its co-worker sent to it. */
const sharedThreadFile = async () => {
  const threadId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: OWNER,
    title: "Lease review",
  });
  const share = {
    threadId,
    organizationId: ids.orgA,
    invitedByUserId: OWNER,
    targetKind: "member" as const,
  };
  await database.insert(chatThreadShares).values([
    { ...share, userId: COWORKER, role: CHAT_THREAD_PARTICIPANT_ROLE.cowork },
    { ...share, userId: VIEWER, role: CHAT_THREAD_PARTICIPANT_ROLE.view },
  ]);
  await database.insert(userFiles).values({
    id: fileId,
    userId: COWORKER,
    fileName: "overview.txt",
    mimeType: "text/plain",
    sizeBytes: 10,
    sha256Hex: "e".repeat(64),
    s3Key: createUserFileKey({
      fileId,
      mimeType: "text/plain",
      organizationId: ids.orgA,
    }),
    threadId,
    thumbnailFileId: Bun.randomUUIDv7(),
    placeholder: PLACEHOLDER,
  });
  await database.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: COWORKER,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [
        createChatAttachmentPart({
          filename: "overview.txt",
          mimeType: "text/plain",
          url: toUserFileUrl(fileId),
        }),
      ],
    }),
  });
  return { fileId, threadId };
};

const visual = createReadUserFileVisual(async () =>
  testScannedFile({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        title: "Court overview",
        html: "<p>Overview</p>",
        data: {},
        links: [],
      }),
    ).buffer,
    mimeType: "text/plain",
  }),
);

/** The status each way of opening the file answers `userId` with. */
const opened = async (fileId: SafeId<"userFile">, userId: SafeId<"user">) => {
  const request = new Request("https://example.test/file");
  const base = {
    scopedDb: NO_DB,
    params: { fileId },
    session: { activeOrganizationId: ids.orgA, id: null },
    user: { id: userId },
    safeDb: createSafeDb(database, [], ids.orgA, userId),
    audit: createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: null,
      userId,
      request,
      server: null,
    }),
    request,
  };
  const linked = { ...base, query: { delivery: LINK_DELIVERY.redirect } };
  const content =
    createTestHandlerContext<Parameters<typeof readUserFileContent.handler>[0]>(
      linked,
    );
  const thumbnail =
    createTestHandlerContext<
      Parameters<typeof readUserFileThumbnail.handler>[0]
    >(linked);
  const view =
    createTestHandlerContext<Parameters<typeof visual.handler>[0]>(base);
  return {
    content: toResponse(await readUserFileContent.handler(content), content.set)
      .status,
    thumbnail: toResponse(
      await readUserFileThumbnail.handler(thumbnail),
      thumbnail.set,
    ).status,
    visual: toResponse(await visual.handler(view), view.set).status,
  };
};

const FOUND = { content: 302, thumbnail: 302, visual: 200 };
const NOT_FOUND = { content: 404, thumbnail: 404, visual: 404 };

describe("a file a co-worker sent to a shared thread", () => {
  test("opens for everyone who reads the thread", async () => {
    const { fileId } = await sharedThreadFile();
    expect({
      owner: await opened(fileId, OWNER),
      coworker: await opened(fileId, COWORKER),
      viewer: await opened(fileId, VIEWER),
    }).toEqual({ owner: FOUND, coworker: FOUND, viewer: FOUND });
  });

  test("opens for its thread's owner alone once the thread is no longer shared", async () => {
    const { fileId, threadId } = await sharedThreadFile();
    await database
      .delete(chatThreadShares)
      .where(eq(chatThreadShares.threadId, threadId));
    expect({
      owner: await opened(fileId, OWNER),
      coworker: await opened(fileId, COWORKER),
      viewer: await opened(fileId, VIEWER),
    }).toEqual({ owner: FOUND, coworker: NOT_FOUND, viewer: NOT_FOUND });
  });

  /** The thread's page as `reader` loads it. */
  const pageFor = async (
    reader: SafeId<"user">,
    threadId: SafeId<"chatThread">,
  ) => {
    const page = await loadChatMessagePage({
      safeDb: createSafeDb(database, [], ids.orgA, reader),
      threadId,
      userId: OWNER,
    });
    return JSON.stringify(page.unwrap().messages);
  };

  test("shows its placeholder to everyone who reads the thread", async () => {
    const { threadId } = await sharedThreadFile();
    for (const reader of [OWNER, COWORKER, VIEWER]) {
      expect(await pageFor(reader, threadId)).toContain(PLACEHOLDER);
    }
  });

  test("says to everyone who reads the thread what of it was not scanned", async () => {
    const { fileId, threadId } = await sharedThreadFile();
    await database
      .update(userFiles)
      .set({ scanWarnings: [UNSCANNED_CONTENT_WARNING.encrypted] })
      .where(eq(userFiles.id, fileId));
    for (const reader of [OWNER, COWORKER, VIEWER]) {
      expect(await pageFor(reader, threadId)).toContain(
        '"unscannedContent":["encrypted"]',
      );
    }
  });
});
