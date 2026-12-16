import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract/resource-ref";

import type { ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreadNames, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatRefBinding, ChatRefContext } from "@/api/lib/chat/ref-token";
import { CHAT_THREAD_NAME_KIND } from "@/api/lib/chat/thread-name-kinds";
import { readChatThreadNames } from "@/api/lib/chat/thread-names";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
let scoped: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scoped = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

describe("a thread's names derived from its stored messages", () => {
  test("hold the ids of stored tool calls", async () => {
    const base = Date.parse("2026-02-21T00:00:00.000Z");
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Thread names test thread",
      workspaceId: ids.wsA1,
    });
    seededThreadIds.push(threadId);
    const row = (index: number) => ({
      createdAt: new Date(base + index),
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "assistant" as const,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });
    await testDb.insert(chatMessages).values([
      {
        ...row(0),
        content: toPersistedChatMessageContentV3({
          data: [
            {
              type: "tool-call",
              id: "call_0",
              name: "mcp__external__lookup",
              arguments: "{}",
              state: "input-complete",
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
            },
          ],
        }),
      },
    ]);

    const names = await scoped(
      async (tx) => await readChatThreadNames({ threadId, tx }),
    );

    expect(names.source).toBe("messages");
    expect(new Set(names.toolCallIds)).toEqual(new Set(["call_0"]));
  });
});

describe("what reading a thread's names reports", () => {
  const seedThread = async () => {
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Thread names report thread",
      workspaceId: ids.wsA1,
    });
    seededThreadIds.push(threadId);
    return threadId;
  };

  const matterBinding = (
    ref: string,
    workspaceId: SafeId<"workspace">,
  ): ChatRefBinding => ({
    kind: "matter",
    ref,
    workspace: resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: workspaceId }),
  });

  const seedAnswer = async ({
    refs,
    text,
    threadId,
  }: {
    /** Absent for a message stored before bindings existed. */
    refs?: ChatRefBinding[];
    text: string;
    threadId: SafeId<"chatThread">;
  }) => {
    const refContext: ChatRefContext | undefined =
      refs === undefined
        ? undefined
        : {
            version: 2,
            entities: [],
            refs,
            unresolvedInputs: [],
            workspaceScope: [],
          };
    await testDb.insert(chatMessages).values({
      id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      role: "assistant",
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: text }],
        ...(refContext === undefined ? {} : { metadata: { refContext } }),
      }),
    });
  };

  const readRecorded = async (threadId: SafeId<"chatThread">) => {
    const recording = installRecordingLogger();
    try {
      const names = await scoped(
        async (tx) => await readChatThreadNames({ threadId, tx }),
      );
      return {
        names,
        defects: recording.at("ERROR").map(({ message }) => message),
        events: recording.records.map(({ message }) => message),
      };
    } finally {
      recording.restore();
    }
  };

  test("retiring refs shown before bindings existed is no defect", async () => {
    const threadId = await seedThread();
    await seedAnswer({ threadId, text: "See mat_1." });
    await seedAnswer({
      threadId,
      text: "See mat_1 and mat_2.",
      refs: [
        matterBinding("mat_1", ids.wsA1),
        matterBinding("mat_2", ids.wsA1),
      ],
    });

    const { defects, events, names } = await readRecorded(threadId);

    expect(names.retiredRefs).toEqual(["mat_1"]);
    expect(names.refBindings.map(({ ref }) => ref)).toEqual(["mat_2"]);
    expect(defects).toEqual([]);
    expect(events).toContain("chat.thread_names.legacy_refs_retired");
  });

  test("a ref bound to two targets is a defect of its own", async () => {
    const threadId = await seedThread();
    for (const workspaceId of [ids.wsA1, ids.wsA2]) {
      // db-await-in-loop: two messages, each its own stored answer.
      await seedAnswer({
        threadId,
        text: "See mat_1.",
        refs: [matterBinding("mat_1", workspaceId)],
      });
    }

    const { defects, names } = await readRecorded(threadId);

    expect(names.retiredRefs).toEqual(["mat_1"]);
    expect(defects).toEqual(["chat.thread_names.ref_bound_twice"]);
  });

  test("a stored binding that no longer parses is a defect of its own", async () => {
    const threadId = await seedThread();
    await testDb.insert(chatThreadNames).values([
      { threadId, kind: CHAT_THREAD_NAME_KIND.ledgerStart, name: "" },
      {
        threadId,
        kind: CHAT_THREAD_NAME_KIND.refBinding,
        name: "mat_1",
        target: { kind: "matter", ref: "mat_1" },
      },
    ]);

    const { defects, names } = await readRecorded(threadId);

    expect(names.retiredRefs).toEqual(["mat_1"]);
    expect(defects).toEqual(["chat.thread_names.stored_binding_invalid"]);
  });
});
