import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { UNSCANNED_CONTENT_WARNING } from "@stll/api-contract/file-scan-warnings";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  decodeMessagePageCursor,
  loadChatMessagePage,
  loadClientMessages,
} from "@/api/handlers/chat/message-page";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Exercises the real keyset SQL in loadChatMessagePage against PGlite, not
// just the cursor codec. The query compares the full-precision (createdAt, id)
// tuple in-DB against the boundary row, so a page cannot skip or duplicate
// rows that share a millisecond (e.g. inserted in one transaction). A
// millisecond-precision cursor would silently drop same-millisecond rows at a
// page boundary; the "share a millisecond" test fails on that regression.

const ARCHIVE_MIME_TYPE = "application/vnd.etsi.asic-e+zip";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
const seededThreadIds: SafeId<"chatThread">[] = [];
const seededFileIds: SafeId<"userFile">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;

  // A real RLS-scoped query over the test DB, presented as the SafeDb the
  // handler expects. The scoped query runs over PGlite, whose transaction
  // type differs from production only in the query-result driver (erased at
  // runtime), so it is cast to the production ScopedDb shape.
  const scoped = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  safeDb = toSafeDbMock(driverScopedDb(scoped));
});

afterAll(async () => {
  // A file keeps its thread from being deleted.
  if (seededFileIds.length > 0) {
    await testDb.delete(userFiles).where(inArray(userFiles.id, seededFileIds));
  }
  if (seededThreadIds.length > 0) {
    // Cascade removes the seeded messages; the fixture DB is shared.
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

type SeededMessage = { id: SafeId<"chatMessage">; createdAt: Date };

const seedThread = async (
  createdAts: Date[],
): Promise<{ threadId: SafeId<"chatThread">; messages: SeededMessage[] }> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Cursor pagination test thread",
    workspaceId: ids.wsA1,
  });
  seededThreadIds.push(threadId);

  const rows = createdAts.map((createdAt, index) => ({
    id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "user" as const,
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text" as const, content: `message ${index}` }],
    }),
    createdAt,
  }));
  if (rows.length > 0) {
    await testDb.insert(chatMessages).values(rows);
  }

  return {
    threadId,
    messages: rows.map((row) => ({ id: row.id, createdAt: row.createdAt })),
  };
};

// The DB orders by (createdAt DESC, id DESC); Postgres uuid order equals
// lexicographic order of the canonical string, so this matches in JS.
const byCreatedThenId = (a: SeededMessage, b: SeededMessage): number => {
  const byTime = a.createdAt.getTime() - b.createdAt.getTime();
  if (byTime !== 0) {
    return byTime;
  }
  if (a.id < b.id) {
    return -1;
  }
  if (a.id > b.id) {
    return 1;
  }
  return 0;
};

const expectedAscendingIds = (
  messages: SeededMessage[],
): SafeId<"chatMessage">[] =>
  [...messages].toSorted(byCreatedThenId).map((message) => message.id);

const loadPage = async (
  threadId: SafeId<"chatThread">,
  before?: SafeId<"chatMessage">,
) => {
  const result = await loadChatMessagePage({
    safeDb,
    threadId,
    userId: ids.userA1,
    before,
  });
  if (Result.isError(result)) {
    throw new TypeError(`loadChatMessagePage failed: ${result.error.message}`);
  }
  return result.value;
};

// Follow olderCursor back to the start, assembling the full ascending history.
// Recursive (not a loop) because each page's cursor comes from the previous
// page; pageSizes is in fetch order (newest page first).
const walkAllPages = async (threadId: SafeId<"chatThread">) => {
  const idsAscending: SafeId<"chatMessage">[] = [];
  const pageSizes: number[] = [];

  const fetchFrom = async (
    before: SafeId<"chatMessage"> | undefined,
  ): Promise<void> => {
    const page = await loadPage(threadId, before);
    pageSizes.push(page.messages.length);
    idsAscending.unshift(...page.messages.map((message) => message.id));
    if (!page.olderCursor) {
      return;
    }
    const decoded = decodeMessagePageCursor(page.olderCursor);
    if (!decoded) {
      throw new Error("olderCursor failed to decode");
    }
    await fetchFrom(decoded);
  };

  await fetchFrom(undefined);
  return { idsAscending, pageSizes };
};

describe("loadChatMessagePage keyset pagination", () => {
  test("returns an empty page with no cursor for a thread with no messages", async () => {
    const { threadId } = await seedThread([]);

    const page = await loadPage(threadId);

    expect(page.messages).toEqual([]);
    expect(page.olderCursor).toBeNull();
    expect(page.lastActivityAt).toBeNull();
  });

  test("returns one ascending page with no cursor when under a full page", async () => {
    const base = Date.parse("2026-02-01T00:00:00.000Z");
    const { threadId, messages } = await seedThread(
      Array.from({ length: 5 }, (_, i) => new Date(base + i)),
    );

    const page = await loadPage(threadId);

    expect(page.messages.map((message) => message.id)).toEqual(
      expectedAscendingIds(messages),
    );
    expect(page.olderCursor).toBeNull();
    expect(page.lastActivityAt).toBe(new Date(base + 4).toISOString());
  });

  test("walks every message across pages with no gaps or duplicates", async () => {
    const base = Date.parse("2026-03-01T00:00:00.000Z");
    const { threadId, messages } = await seedThread(
      Array.from({ length: 120 }, (_, i) => new Date(base + i)),
    );

    const { idsAscending, pageSizes } = await walkAllPages(threadId);

    expect(idsAscending).toEqual(expectedAscendingIds(messages));
    expect(pageSizes).toEqual([50, 50, 20]);
    expect(new Set(idsAscending).size).toBe(120);
  });

  test("does not skip rows that share a millisecond across a page boundary", async () => {
    const sameMs = new Date("2026-04-01T12:00:00.000Z").getTime();
    const { threadId, messages } = await seedThread(
      Array.from({ length: 70 }, () => new Date(sameMs)),
    );

    const { idsAscending, pageSizes } = await walkAllPages(threadId);

    expect(idsAscending).toEqual(expectedAscendingIds(messages));
    expect(pageSizes).toEqual([50, 20]);
    expect(new Set(idsAscending).size).toBe(70);
  });
});

describe("loadChatMessagePage active turn", () => {
  const acceptTurn = async (
    threadId: SafeId<"chatThread">,
    userMessageId: SafeId<"chatMessage">,
    acceptedAt: Date,
    placedApprovals: DesktopRunnerApprovalMode | null = null,
  ) => {
    const turnId = toSafeId<"chatTurn">(Bun.randomUUIDv7());
    await testDb.insert(chatTurns).values({
      activeDurationMs: 0,
      activeStartedAt: acceptedAt,
      createdAt: acceptedAt,
      id: turnId,
      leaseExpiresAt: new Date(acceptedAt.getTime() + 60_000),
      organizationId: ids.orgA,
      placedApprovals,
      status: "accepted",
      threadId,
      userId: ids.userA1,
      userMessageId,
      workspaceId: ids.wsA1,
    });
    return turnId;
  };

  test("names the thread's unsettled turn on every page of it", async () => {
    const base = Date.parse("2026-05-01T00:00:00.000Z");
    const { threadId, messages } = await seedThread(
      Array.from({ length: 60 }, (_, i) => new Date(base + i)),
    );
    const newest = expectedAscendingIds(messages).at(-1);
    if (newest === undefined) {
      throw new Error("seeded thread has no messages");
    }
    const turnId = await acceptTurn(threadId, newest, new Date(base + 60));
    const { threadId: idleThreadId } = await seedThread([new Date(base)]);

    const page = await loadPage(threadId);
    const cursor =
      page.olderCursor === null
        ? undefined
        : (decodeMessagePageCursor(page.olderCursor) ?? undefined);
    expect(cursor).toBeDefined();
    const older = await loadPage(threadId, cursor);

    expect(page.activeTurnId).toBe(turnId);
    expect(older.activeTurnId).toBe(turnId);
    expect((await loadPage(idleThreadId)).activeTurnId).toBeNull();
  });

  test.each(["plan", "ask", "auto", "full_auto", null] as const)(
    "says the level that turn is held to, Ask for one stored without: %p",
    async (placed) => {
      const base = Date.parse("2026-05-02T00:00:00.000Z");
      const { threadId, messages } = await seedThread([new Date(base)]);
      const newest = expectedAscendingIds(messages).at(-1);
      if (newest === undefined) {
        throw new Error("seeded thread has no messages");
      }
      expect((await loadPage(threadId)).activeTurnApprovals).toBeNull();
      await acceptTurn(threadId, newest, new Date(base + 1), placed);
      expect((await loadPage(threadId)).activeTurnApprovals).toBe(
        placed ?? "ask",
      );
    },
  );
});

describe("loadChatMessagePage anonymization", () => {
  test("says whether the thread had used anonymized mode, on every page of it", async () => {
    const base = Date.parse("2026-06-01T00:00:00.000Z");
    const { threadId } = await seedThread(
      Array.from({ length: 60 }, (_, i) => new Date(base + i)),
    );
    expect((await loadPage(threadId)).usedAnonymization).toBe(false);

    await testDb
      .update(chatThreads)
      .set({ usedAnonymization: true })
      .where(eq(chatThreads.id, threadId));

    const page = await loadPage(threadId);
    const cursor =
      page.olderCursor === null
        ? undefined
        : (decodeMessagePageCursor(page.olderCursor) ?? undefined);
    expect(cursor).toBeDefined();
    expect(page.usedAnonymization).toBe(true);
    expect((await loadPage(threadId, cursor)).usedAnonymization).toBe(true);
  });
});

describe("loadClientMessages", () => {
  test("current pages and acceptance snapshots expose the stored revision", async () => {
    const { threadId, messages } = await seedThread([new Date()]);
    const first = messages.at(0);
    if (!first) {
      throw new TypeError("Expected the seeded message");
    }
    await testDb
      .update(chatMessages)
      .set({ revision: 3 })
      .where(eq(chatMessages.id, first.id));

    const page = await loadPage(threadId);
    const served = await loadClientMessages({
      messageIds: [first.id],
      safeDb,
      threadId,
    });

    expect(page.messages.at(0)).toMatchObject({ revision: 3, edited: true });
    expect(served).toEqual(Result.ok(page.messages));
  });

  test("serves each message exactly as the thread's page does", async () => {
    const base = Date.parse("2026-05-01T00:00:00.000Z");
    const { threadId, messages } = await seedThread([
      new Date(base),
      new Date(base + 1),
    ]);
    const fileId = toSafeId<"userFile">(Bun.randomUUIDv7());
    await testDb.insert(userFiles).values({
      fileName: "scan.png",
      id: fileId,
      mimeType: "image/png",
      placeholder: "data:image/png;base64,AAAA",
      s3Key: createUserFileKey({
        fileId,
        mimeType: "image/png",
        organizationId: ids.orgA,
      }),
      sha256Hex: "b".repeat(64),
      sizeBytes: 4,
      threadId,
      userId: ids.userA1,
    });
    seededFileIds.push(fileId);
    const withAttachment = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [
          {
            source: {
              mimeType: "image/png",
              type: "url",
              value: toUserFileUrl(fileId),
            },
            type: "image",
          },
        ],
      }),
      createdAt: new Date(base + 2),
      id: withAttachment,
      role: "user",
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });
    const page = await loadPage(threadId);
    // The fixture must reach the fault: the page fills the attachment's
    // placeholder from the file it references.
    expect(JSON.stringify(page.messages.at(-1))).toContain(
      "data:image/png;base64,AAAA",
    );

    const served = await loadClientMessages({
      messageIds: [withAttachment, ...messages.map(({ id }) => id)],
      safeDb,
      threadId,
    });

    expect(served).toEqual(Result.ok(page.messages));
  });

  test("serves a sent file's unscanned content from the file's scan warnings", async () => {
    const base = Date.parse("2026-05-02T00:00:00.000Z");
    const { threadId } = await seedThread([new Date(base)]);
    const storeArchive = async (scanWarnings: string[] | null) => {
      const fileId = toSafeId<"userFile">(Bun.randomUUIDv7());
      await testDb.insert(userFiles).values({
        fileName: "bundle.asice",
        id: fileId,
        mimeType: ARCHIVE_MIME_TYPE,
        s3Key: createUserFileKey({
          fileId,
          mimeType: ARCHIVE_MIME_TYPE,
          organizationId: ids.orgA,
        }),
        scanWarnings,
        sha256Hex: "c".repeat(64),
        sizeBytes: 4,
        threadId,
        userId: ids.userA1,
      });
      seededFileIds.push(fileId);
      return fileId;
    };
    const locked = await storeArchive([
      "OLE2 compound file container detected",
      UNSCANNED_CONTENT_WARNING.encrypted,
    ]);
    const readable = await storeArchive(null);
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [
          createChatAttachmentPart({
            filename: "bundle.asice",
            mimeType: ARCHIVE_MIME_TYPE,
            url: toUserFileUrl(locked),
          }),
          // A part that claims what its file does not say.
          createChatAttachmentPart({
            filename: "bundle.asice",
            mimeType: ARCHIVE_MIME_TYPE,
            unscannedContent: ["unsupportedCompression"],
            url: toUserFileUrl(readable),
          }),
        ],
      }),
      createdAt: new Date(base + 1),
      id: messageId,
      role: "user",
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    const page = await loadPage(threadId);
    const sent = page.messages.find(({ id }) => id === messageId);

    expect(
      asTestRaw<{ metadata?: unknown }[]>(sent?.parts ?? []).map(
        ({ metadata }) => metadata,
      ),
    ).toEqual([
      { filename: "bundle.asice", unscannedContent: ["encrypted"] },
      { filename: "bundle.asice" },
    ]);
    expect(
      await loadClientMessages({
        messageIds: [messageId],
        safeDb,
        threadId,
      }),
    ).toEqual(Result.ok(sent === undefined ? [] : [sent]));
  });
});
