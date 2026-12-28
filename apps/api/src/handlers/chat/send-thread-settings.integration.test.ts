import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  chatCloudRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import { chatThreads, chatThreadShares } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { changeBeforeAuditedWrite } from "@/api/tests/helpers/change-before-audited-write";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// What a send stores on its thread beside the message: the matters its
// context names and the permission level it runs at. Each is recorded only
// when the thread took it.

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let ids: TestIds;
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await releaseRlsFixture();
});

type SendOptions = {
  /** The matters the send's context names. */
  contextMatterIds?: readonly SafeId<"workspace">[];
  /** Commits between the send's reads and its write of `setting`. */
  change?: () => Promise<unknown>;
  runTarget?: ChatRunTarget;
  setting: "chatCloudApprovals" | "contextMatterIds";
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

const namesSetting =
  (setting: SendOptions["setting"]) =>
  ({ changes }: AuditEvent): boolean =>
    changes !== undefined && changes !== null && setting in changes;

/** Sends one message; answers what it was told and what it recorded. */
const send = async ({
  change = async () => undefined,
  contextMatterIds,
  runTarget,
  setting,
  threadId,
  userId,
}: SendOptions) => {
  const workspaceIds = [ids.wsA1, ids.wsA2];
  const { recordAuditEvent, recorded, reached, safeDb } =
    changeBeforeAuditedWrite({
      base: createSafeDb(testDb, workspaceIds, ids.orgA, userId),
      change,
      isAudited: namesSetting(setting),
    });
  const harness = createApprovalHarness({
    model: installScriptedProvider({ testState }),
    ids,
    safeDb: asTestRaw<SafeDb>(safeDb),
    scopedDb: driverScopedDb(
      createScopedDb(testDb, workspaceIds, ids.orgA, userId),
    ),
    sources: { contextMatterIds },
    testDb,
    user: { id: userId },
    workspaceId: ids.wsA2,
  });
  try {
    harness.script(threadId, [
      { finishReason: "stop", text: "Lhůta běží dva roky.", type: "text" },
    ]);
    const context = harness.sendContext({
      message: {
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        parts: [{ content: "Jak dlouho běží lhůta?", type: "text" }],
        role: "user",
      },
      runId: webChatRunId(),
      threadId,
    });
    Object.assign(context, { recordAuditEvent });
    for (const props of [context.body.forwardedProps, context.body.data]) {
      if (props !== undefined) {
        Object.assign(props, { runTarget });
      }
    }
    return {
      outcome: await harness.send(context),
      reached: reached(),
      recorded: recorded().map(({ changes }) => changes),
    };
  } finally {
    await harness.close();
  }
};

/** A thread of A1's with one answered question. */
const answeredThread = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  const { outcome } = await send({
    setting: "contextMatterIds",
    threadId,
    userId: ids.userA1,
  });
  expect(outcome).toEqual({ status: "streamed" });
  return threadId;
};

const storedSettings = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({
        chatCloudApprovals: chatThreads.chatCloudApprovals,
        contextMatterIds: chatThreads.contextMatterIds,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
  ).at(0);

const threadGone = {
  rejection: {
    code: 404,
    response: expect.objectContaining({ message: "Chat thread not found" }),
  },
  status: "rejected",
} as const;

const removeThread = (threadId: SafeId<"chatThread">) => async () =>
  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));

describe("the matters a send names on its thread", () => {
  test("are stored and recorded once", async () => {
    const threadId = await answeredThread();
    const pinned = await send({
      contextMatterIds: [ids.wsA1],
      setting: "contextMatterIds",
      threadId,
      userId: ids.userA1,
    });
    expect(pinned).toEqual({
      outcome: { status: "streamed" },
      reached: true,
      recorded: [{ contextMatterIds: { new: [ids.wsA1], old: [] } }],
    });
    expect(await storedSettings(threadId)).toMatchObject({
      contextMatterIds: [ids.wsA1],
    });
  });

  test("are recorded against the ones they replace, stored since the send read them", async () => {
    const threadId = await answeredThread();
    const { recorded } = await send({
      change: async () =>
        await testDb
          .update(chatThreads)
          .set({ contextMatterIds: [ids.wsA2] })
          .where(eq(chatThreads.id, threadId)),
      contextMatterIds: [ids.wsA1],
      setting: "contextMatterIds",
      threadId,
      userId: ids.userA1,
    });
    expect(recorded).toEqual([
      { contextMatterIds: { new: [ids.wsA1], old: [ids.wsA2] } },
    ]);
  });

  test("are refused and not recorded once the thread is gone", async () => {
    const threadId = await answeredThread();
    expect(
      await send({
        change: removeThread(threadId),
        contextMatterIds: [ids.wsA1],
        setting: "contextMatterIds",
        threadId,
        userId: ids.userA1,
      }),
    ).toEqual({ outcome: threadGone, reached: true, recorded: [] });
  });
});

describe("the permission level a send names on its thread", () => {
  const runTarget = chatCloudRunTarget("auto");

  test("is recorded against the one it replaces, stored since the send read it", async () => {
    const threadId = await answeredThread();
    const { recorded } = await send({
      change: async () =>
        await testDb
          .update(chatThreads)
          .set({ chatCloudApprovals: "plan" })
          .where(eq(chatThreads.id, threadId)),
      runTarget,
      setting: "chatCloudApprovals",
      threadId,
      userId: ids.userA1,
    });
    expect(recorded).toMatchObject([
      { chatCloudApprovals: { new: "auto", old: "plan" } },
    ]);
  });

  test("is refused and not recorded once the thread is gone", async () => {
    const threadId = await answeredThread();
    expect(
      await send({
        change: removeThread(threadId),
        runTarget,
        setting: "chatCloudApprovals",
        threadId,
        userId: ids.userA1,
      }),
    ).toEqual({ outcome: threadGone, reached: true, recorded: [] });
  });

  test("is the owner's to store: a co-worker's send leaves it and records nothing", async () => {
    const threadId = await answeredThread();
    await testDb.insert(chatThreadShares).values({
      threadId,
      organizationId: ids.orgA,
      targetKind: "member",
      userId: ids.userA2,
      role: "cowork",
      invitedByUserId: ids.userA1,
    });
    const before =
      (await storedSettings(threadId)) ?? panic("The thread is not stored");

    expect(
      await send({
        runTarget,
        setting: "chatCloudApprovals",
        threadId,
        userId: ids.userA2,
      }),
    ).toEqual({
      outcome: { status: "streamed" },
      reached: false,
      recorded: [],
    });
    expect(await storedSettings(threadId)).toEqual(before);

    const owned = await send({
      runTarget,
      setting: "chatCloudApprovals",
      threadId,
      userId: ids.userA1,
    });
    expect(owned).toMatchObject({
      outcome: { status: "streamed" },
      recorded: [{ chatCloudApprovals: { new: "auto" } }],
    });
    expect(await storedSettings(threadId)).toMatchObject({
      chatCloudApprovals: "auto",
    });
  });
});
