import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_PROTOCOL } from "@stll/api-contract/desktop-runner";
import { createTestState } from "@stll/test-state";

import {
  chatQueuedMessages,
  chatThreads,
  desktopRunnerRuns,
  desktopRunners,
} from "@/api/db/schema";
import { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import {
  answerAgainContext,
  createAnswerAgainChats,
  newMessageId,
  refusalOf,
  refused,
  says,
  SIDE,
} from "@/api/tests/helpers/answer-again-chats";

const testState = createTestState({ file: import.meta.path, config: env });

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const DESKTOP_ID = Bun.randomUUIDv7();

// Before the chats take their own hook, which closes the database.
afterAll(async () => {
  await chats.testDb
    .delete(desktopRunners)
    .where(eq(desktopRunners.desktopId, DESKTOP_ID));
});

const chats = createAnswerAgainChats(testState);

testState.beforeAll(async () => {
  const { ids, testDb } = chats;
  const seen = new Date("2026-01-01T00:00:00.000Z");
  await testDb.insert(desktopRunners).values({
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId: DESKTOP_ID,
    deviceJkt: "jkt",
    keyId: "key",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-elsewhere",
    connection: "connected",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: seen,
    lastSeenAt: seen,
  });
});

/** An answered chat that runs at `runsOn`. */
const chatOn = async (runsOn: ChatRunTarget) => {
  const chat = await chats.inHarness(chats.ids.userA1, chats.answeredThread);
  await chats.testDb
    .update(chatThreads)
    .set(storedChatRunTarget(runsOn))
    .where(eq(chatThreads.id, chat.threadId));
  return chat;
};

/** A message waiting in the chat's queue and an ended run on the computer. */
const addQueuedAndRun = async (threadId: SafeId<"chatThread">) => {
  const { ids, testDb } = chats;
  await testDb.insert(chatQueuedMessages).values({
    id: newMessageId(),
    organizationId: ids.orgA,
    userId: ids.userA1,
    threadId,
    position: 1,
    request: {},
  });
  await testDb.insert(desktopRunnerRuns).values({
    runId: Bun.randomUUIDv7(),
    userId: ids.userA1,
    organizationId: ids.orgA,
    desktopId: DESKTOP_ID,
    deviceJkt: "jkt",
    harness: "codex",
    harnessVersion: "1.0.0",
    workspaceIds: [],
    state: "finished",
    outcome: "completed",
    leaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
    chatThreadId: threadId,
  });
};

const storedThread = async (threadId: SafeId<"chatThread">) =>
  await chats.testDb
    .select()
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId));

describe("an answer given again that would run on a computer", () => {
  const SENDS: {
    name: string;
    named: ChatRunTarget | undefined;
    runsOn: ChatRunTarget;
  }[] = [
    {
      name: "as the send says",
      named: CODEX,
      runsOn: chatCloudRunTarget("ask"),
    },
    { name: "as its chat does", named: undefined, runsOn: CODEX },
  ];

  test.each(SENDS)(
    "$name is refused and leaves the chat as it was",
    async ({ named, runsOn }) => {
      const { asked, threadId } = await chatOn(runsOn);
      await addQueuedAndRun(threadId);
      const before = await chats.storedChat(threadId);
      const threadBefore = await storedThread(threadId);
      expect(before.messages.length).toBeGreaterThan(1);
      expect(before.queued).toHaveLength(1);
      expect(before.runs).toHaveLength(1);

      await chats.inHarness(chats.ids.userA1, async (harness) => {
        expect(
          refusalOf(
            await harness.send(
              answerAgainContext(harness, {
                answer: "The seller",
                messageId: asked.id,
                question: SIDE,
                runTarget: named,
                threadId,
              }),
            ),
          ),
        ).toEqual(
          refused(400, AI_FAILURE_CODES.local_runner_harness_unavailable),
        );
      });

      expect(await chats.storedChat(threadId)).toEqual(before);
      expect(await storedThread(threadId)).toEqual(threadBefore);
    },
  );

  test("is taken by stella once the send names it", async () => {
    const { asked, threadId } = await chatOn(CODEX);
    await chats.inHarness(chats.ids.userA1, async (harness) => {
      harness.script(threadId, [says("Here is the seller's draft.")]);
      const outcome = await harness.send(
        answerAgainContext(harness, {
          answer: "The seller",
          messageId: asked.id,
          question: SIDE,
          runTarget: chatCloudRunTarget("ask"),
          threadId,
        }),
      );
      expect(outcome.status).not.toBe("rejected");
    });
    expect((await chats.latestReply(threadId)).parts).toContainEqual({
      text: "Here is the seller's draft.",
    });
  });
});
