import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";
import { UNSCANNED_CONTENT_WARNING } from "@stll/api-contract/file-scan-warnings";
import { LINK_DELIVERY } from "@stll/api-contract/storage-link";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatThreadShares,
  userFiles,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { loadChatMessagePage } from "@/api/handlers/chat/message-page";
import { toResponse } from "@/api/http/respond";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testFileKey } from "@/api/tests/helpers/file-key";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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

/**
 * Where a file's bytes and thumbnail may be stored: under its organization,
 * or, as older files are, under whoever uploaded it.
 */
const KEY_FOLDERS = { organization: ids.orgA, uploader: COWORKER } as const;

/** A thread its owner shares, and a file its co-worker sent to it. */
const sharedThreadFile = async (
  folder: keyof typeof KEY_FOLDERS = "organization",
) => {
  const threadId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  const thumbnailFileId = Bun.randomUUIDv7();
  const s3Key = testFileKey(`${KEY_FOLDERS[folder]}/${fileId}.txt`);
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
  // Files stored under their uploader are older than the guard that now
  // refuses such keys, so one is written as it was then: without it.
  await database.transaction(async (tx) => {
    await tx.execute(
      sql`ALTER TABLE user_files DISABLE TRIGGER user_files_organization_key_guard`,
    );
    await tx.insert(userFiles).values({
      id: fileId,
      userId: COWORKER,
      fileName: "overview.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      sha256Hex: "e".repeat(64),
      s3Key,
      threadId,
      thumbnailFileId,
      placeholder: PLACEHOLDER,
    });
    await tx.execute(
      sql`ALTER TABLE user_files ENABLE TRIGGER user_files_organization_key_guard`,
    );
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
  const thumbnailKey = `${KEY_FOLDERS[folder]}/${thumbnailFileId}.webp`;
  return {
    fileId,
    threadId,
    found: {
      content: { status: 302, key: s3Key },
      thumbnail: { status: 302, key: thumbnailKey },
      visual: { status: 200, key: s3Key },
    },
  };
};

/** The storage key each generated view was read from. */
const viewedKeys: string[] = [];
const visual = createReadUserFileVisual(async ({ key }) => {
  viewedKeys.push(key);
  return testScannedFile({
    bytes: new TextEncoder().encode(
      JSON.stringify({
        title: "Court overview",
        html: "<p>Overview</p>",
        data: {},
        links: [],
      }),
    ).buffer,
    mimeType: "text/plain",
  });
});

/** The storage key a redirect to a stored file asks for, if it is one. */
const redirectedKey = ({ headers }: Response): string | null => {
  const location = headers.get("Location");
  return location === null
    ? null
    : new URL(location).pathname.replace(`/${envBase.S3_BUCKET}/`, "");
};

/** What each way of opening the file answers `userId`, and the key it reads. */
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
  const contentResponse = toResponse(
    await readUserFileContent.handler(content),
    content.set,
  );
  const thumbnailResponse = toResponse(
    await readUserFileThumbnail.handler(thumbnail),
    thumbnail.set,
  );
  viewedKeys.length = 0;
  const viewResponse = toResponse(await visual.handler(view), view.set);
  return {
    content: {
      status: contentResponse.status,
      key: redirectedKey(contentResponse),
    },
    thumbnail: {
      status: thumbnailResponse.status,
      key: redirectedKey(thumbnailResponse),
    },
    visual: { status: viewResponse.status, key: viewedKeys.at(0) ?? null },
  };
};

const MISSING = { status: 404, key: null };
const NOT_FOUND = { content: MISSING, thumbnail: MISSING, visual: MISSING };

describe("a file a co-worker sent to a shared thread", () => {
  test.each(["organization", "uploader"] as const)(
    "stored under its %s, opens for everyone who reads the thread",
    async (folder) => {
      const { fileId, found } = await sharedThreadFile(folder);
      expect({
        owner: await opened(fileId, OWNER),
        coworker: await opened(fileId, COWORKER),
        viewer: await opened(fileId, VIEWER),
      }).toEqual({ owner: found, coworker: found, viewer: found });
    },
  );

  test("opens for its thread's owner alone once the thread is no longer shared", async () => {
    const { fileId, found, threadId } = await sharedThreadFile();
    await database
      .delete(chatThreadShares)
      .where(eq(chatThreadShares.threadId, threadId));
    expect({
      owner: await opened(fileId, OWNER),
      coworker: await opened(fileId, COWORKER),
      viewer: await opened(fileId, VIEWER),
    }).toEqual({ owner: found, coworker: NOT_FOUND, viewer: NOT_FOUND });
  });

  /** The thread's page as `reader` loads it. */
  const pageFor = async (
    reader: SafeId<"user">,
    threadId: SafeId<"chatThread">,
  ) => {
    const page = await loadChatMessagePage({
      safeDb: asTestRaw<SafeDb>(createSafeDb(database, [], ids.orgA, reader)),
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
