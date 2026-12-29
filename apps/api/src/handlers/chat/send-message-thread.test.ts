/**
 * Opening the stored chat a message goes to: a new one starts with the matters
 * its message may draw on, an existing one stays what its owner made it, and a
 * chat that vanishes or appears meanwhile is opened or created exactly once.
 *
 * What the first message stores is in `thread-pre-send-lifecycle`.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import {
  CHAT_THREAD_EXPECTATION,
  CHAT_THREAD_PLACEHOLDER_TITLE,
} from "@stll/api-contract/chat-thread-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatThreads,
  chatThreadShares,
  properties,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { loadThread } from "./send-message-thread";

let database: TestDatabase;
let ids: TestIds;
let threadId: SafeId<"chatThread">;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  threadId = createSafeId<"chatThread">();
});

afterAll(async () => {
  await releaseTestDb();
});

type OpenOptions = {
  /** The matter the message is written in; none for a chat of its own. */
  workspaceId?: SafeId<"workspace"> | null;
  /** The matters behind the draft the chat starts from. */
  draftMatters?: SafeId<"workspace">[];
  /** The matters the sender may open. */
  mayOpen?: SafeId<"workspace">[];
  through?: TestDatabase;
  recordAuditEvent?: AuditRecorder;
};

const recorder = () =>
  createAuditRecorder({
    organizationId: ids.orgA,
    workspaceId: null,
    userId: ids.userA1,
    request: new Request("https://api.example.test/v1/chat"),
    server: null,
  });

const open = async ({
  workspaceId = null,
  draftMatters = [],
  mayOpen = [ids.wsA1, ids.wsA2],
  through = database,
  recordAuditEvent = recorder(),
}: OpenOptions = {}) =>
  await loadThread({
    expectedThread: CHAT_THREAD_EXPECTATION.new,
    initialActiveSkill: { skillName: "review" },
    initialContextMatterIds: undefined,
    initialDataWorkspaceIds: draftMatters,
    organizationId: ids.orgA,
    recordAuditEvent,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(through, mayOpen, ids.orgA, ids.userA1),
    ),
    subjectDecisionId: null,
    threadId,
    title: "Notice periods",
    userId: ids.userA1,
    workspaceId,
  });

const seedThread = async (
  changes: Partial<typeof chatThreads.$inferInsert> = {},
) => {
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: CHAT_THREAD_PLACEHOLDER_TITLE,
    ...changes,
  });
};

const storedThreads = async () =>
  await database
    .select({
      title: chatThreads.title,
      userId: chatThreads.userId,
      workspaceId: chatThreads.workspaceId,
      dataWorkspaceIds: chatThreads.dataWorkspaceIds,
      rollbackToken: chatThreads.rollbackToken,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId));

describe("a new chat", () => {
  test.each([
    {
      where: "in a matter draws on that matter",
      options: () => ({ workspaceId: ids.wsA1 }),
      drawsOn: () => [ids.wsA1],
    },
    {
      where: "of its own draws on none",
      options: () => ({}),
      drawsOn: () => [],
    },
    {
      where: "from a draft draws on the draft's matters",
      options: () => ({ draftMatters: [ids.wsA1, ids.wsA2] }),
      drawsOn: () => [ids.wsA1, ids.wsA2],
    },
    {
      where: "in a matter from another matter's draft draws on both",
      options: () => ({ workspaceId: ids.wsA1, draftMatters: [ids.wsA2] }),
      drawsOn: () => [ids.wsA1, ids.wsA2],
    },
  ])("$where", async ({ drawsOn, options }) => {
    const { workspaceId = null, ...rest }: OpenOptions = options();
    const opened = await open({ workspaceId, ...rest });

    const state = opened.unwrap();
    if (state.type !== "created") {
      panic("The chat did not exist before");
    }
    expect(state.data).toMatchObject({
      dataWorkspaceIds: drawsOn(),
      firstSend: true,
      workspaceId,
    });
    expect(await storedThreads()).toEqual([
      {
        title: "Notice periods",
        userId: ids.userA1,
        workspaceId,
        dataWorkspaceIds: drawsOn(),
        rollbackToken: state.rollbackToken,
      },
    ]);
    expect(
      await database
        .select({
          action: auditLogs.action,
          resourceType: auditLogs.resourceType,
          workspaceId: auditLogs.workspaceId,
        })
        .from(auditLogs)
        .where(eq(auditLogs.resourceId, threadId)),
    ).toEqual([
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
        workspaceId,
      },
    ]);
  });

  test("is not left behind when its creation cannot be recorded, and the reason is passed on", async () => {
    // Another table's duplicate must not read as "this chat exists already".
    const opened = await open({
      recordAuditEvent: async (tx) => {
        await asTestRaw<TestDatabase>(tx)
          .insert(properties)
          .values({
            id: ids.propertyA1,
            workspaceId: ids.wsA1,
            name: "Taken id",
            content: { version: 1, type: "text" },
            tool: { version: 1, type: "manual-input" },
            status: "fresh",
          });
      },
    });
    const error = Result.isError(opened)
      ? opened.error
      : panic("The chat must not open");
    expect(DatabaseError.is(error)).toBe(true);
    expect(error).toMatchObject({ code: PG_ERROR.UNIQUE_VIOLATION });
    expect(await storedThreads()).toEqual([]);
  });
});

describe("a stored chat", () => {
  test("is not opened from another matter", async () => {
    await seedThread({ workspaceId: ids.wsA2, dataWorkspaceIds: [ids.wsA2] });
    const { changes, result } = await changedRows(database, {
      act: async () => await open({ workspaceId: ids.wsA1 }),
    });
    expect(Result.isError(result) ? result.error : null).toMatchObject({
      message: "Chat thread scope does not match request",
      status: 400,
    });
    expect(changes).toEqual({});
  });

  test("that drew on a matter the sender may no longer open is not found", async () => {
    await seedThread({ dataWorkspaceIds: [ids.wsA2] });
    const { changes, result } = await changedRows(database, {
      act: async () => await open({ mayOpen: [ids.wsA1] }),
    });
    expect(Result.isError(result) ? result.error : null).toMatchObject({
      message: "Chat thread not found",
      status: 404,
    });
    expect(changes).toEqual({});
  });

  test("that is still empty is to take the message's title and skill, with nothing written yet", async () => {
    await seedThread();
    const { changes, result } = await changedRows(database, {
      act: async () => await open({ draftMatters: [ids.wsA1] }),
    });
    expect(result.unwrap()).toMatchObject({
      type: "existing",
      adoption: {
        request: {
          activeSkill: { skillName: "review" },
          dataWorkspaceIds: [ids.wsA1],
        },
        title: "Notice periods",
      },
      data: {
        firstSend: true,
        sendFields: { activeSkill: { skillName: "review" } },
        title: "Notice periods",
      },
    });
    expect(changes).toEqual({});
  });

  test("that is still empty stays its owner's when a colleague writes first", async () => {
    await seedThread({ userId: ids.userA2, dataWorkspaceIds: [ids.wsA2] });
    await database.insert(chatThreadShares).values({
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      invitedByUserId: ids.userA2,
      targetKind: "member",
      role: "cowork",
    });

    const opened = await open({ draftMatters: [ids.wsA1] });
    expect(opened.unwrap()).toMatchObject({
      type: "existing",
      adoption: null,
      data: {
        firstSend: false,
        sendFields: { activeSkill: null, dataWorkspaceIds: [ids.wsA2] },
        title: CHAT_THREAD_PLACEHOLDER_TITLE,
        writeAccess: { writer: { type: "coworker" } },
      },
    });
  });
});

describe("a chat another request has just created", () => {
  test("is created anew when that request takes it back meanwhile", async () => {
    await seedThread({ rollbackToken: "unfinished" });
    const { acted, database: through } = actBeforeStatement(database, {
      matches: (statement) => statement.startsWith('update "chat_threads"'),
      act: async (connection) =>
        await connection
          .delete(chatThreads)
          .where(eq(chatThreads.id, threadId)),
    });

    const opened = await open({ through });
    expect(acted()).toBe(true);
    const state = opened.unwrap();
    expect(state.type).toBe("created");
    expect(await storedThreads()).toMatchObject([
      { title: "Notice periods", rollbackToken: expect.any(String) },
    ]);
  });

  test("can no longer be taken back once it is opened", async () => {
    await seedThread({ title: "Created first", rollbackToken: "unfinished" });
    const opened = await open();
    expect(opened.unwrap()).toMatchObject({ type: "existing" });
    expect(await storedThreads()).toMatchObject([
      { title: "Created first", rollbackToken: null },
    ]);
  });
});
