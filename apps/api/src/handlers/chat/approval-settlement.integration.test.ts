import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatThreadCompactions, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runChatThreadCompaction } from "@/api/lib/chat/thread-compaction";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
  pendingApprovalCallOf,
} from "@/api/tests/helpers/chat-approval-harness";
import type { ChatHarness } from "@/api/tests/helpers/chat-approval-harness";
import { seedActiveChatCompaction } from "@/api/tests/helpers/chat-compaction-checkpoint";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import type { WebChatClient } from "@/api/tests/helpers/chat-web-client";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { withFreeStoredContentEgress } from "@/api/tests/helpers/stored-content-egress";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { API_TEST_WAIT_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const testState = createTestState({ file: import.meta.path, config: env });

// An approved server tool runs inside the continuation that resumes its turn.
// Whatever the model does next, the stored thread must carry that call's
// result, so a reload shows it settled and the thread's next turn starts clean.
// The web app's chat runtime answers the approval card it shows, and the
// harness checks the stored thread, the wire and the live view against a
// reload after every step.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let scopedDb: ScopedDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const openThread = async () => {
  const harness = createApprovalHarness({
    model: installScriptedProvider({ testState }),
    ids,
    safeDb,
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  const client = await harness.openWebClient(threadId);
  return { client, harness, threadId };
};

const closeThread = async ({
  client,
  harness,
}: {
  client: WebChatClient;
  harness: ChatHarness;
}) => {
  client.dispose();
  await harness.close();
};

const storedCall = (
  messages: readonly { parts: readonly ChatPart[] }[],
  toolCallId: string,
) =>
  messages
    .flatMap(({ parts }) => parts)
    .find((part) => part.type === "tool-call" && part.id === toolCallId);

/**
 * Asks for the approval-gated tool on `name` and approves its card, with
 * `continuation` scripting the model's steps after the tool runs. Returns the
 * approved call's id.
 */
const requestAndApprove = async ({
  client,
  continuation,
  harness,
  name,
  threadId,
}: {
  client: WebChatClient;
  continuation: ScriptedTurn[];
  harness: ChatHarness;
  name: string;
  threadId: SafeId<"chatThread">;
}): Promise<string> => {
  const callId = `call-${name}`;
  harness.script(threadId, [
    {
      arguments: approvalToolArguments(name),
      toolCallId: callId,
      toolName: APPROVAL_TOOL_NAME,
      type: "tool-call",
    },
  ]);
  await client.sendUserMessage(Bun.randomUUIDv7(), `Delete the ${name}`);
  await harness.expectSoundWebClient({ client, threadId });

  harness.script(threadId, continuation);
  await client.approve(callId, true);
  await harness.expectSoundWebClient({ client, threadId });
  return callId;
};

/**
 * `requestAndApprove` on the server's own request path: the approval is
 * answered from the stored thread rather than from a page, and the harness
 * checks the wire and the stored thread after each send.
 */
const requestAndApproveStored = async ({
  continuation,
  harness,
  name,
  threadId,
}: {
  continuation: ScriptedTurn[];
  harness: ChatHarness;
  name: string;
  threadId: SafeId<"chatThread">;
}): Promise<void> => {
  const runId = `run-${Bun.randomUUIDv7()}`;
  harness.script(threadId, [
    {
      arguments: approvalToolArguments(name),
      toolCallId: `call-${name}`,
      toolName: APPROVAL_TOOL_NAME,
      type: "tool-call",
    },
  ]);
  expect(
    await harness.send(
      harness.sendContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: `Delete the ${name}`, type: "text" }],
          role: "user",
        },
        runId,
        threadId,
      }),
    ),
  ).toEqual({ status: "streamed" });

  const pending = await harness.lastAssistant(threadId);
  const call = pendingApprovalCallOf(pending.parts);

  harness.script(threadId, continuation);
  expect(
    await harness.send(
      harness.approveContext({
        call,
        interruptedRunId: runId,
        messageId: pending.id,
        parts: pending.parts,
        threadId,
      }),
    ),
  ).toEqual({ status: "streamed" });
};

describe("an approved server tool's result", () => {
  test("is stored on its owning message when the model's next step is another approval", async () => {
    // The second call is still open, and owned by the turn awaiting its answer;
    // the first is settled.
    const thread = await openThread();
    const { harness, threadId } = thread;
    try {
      const callId = await requestAndApprove({
        ...thread,
        continuation: [
          {
            arguments: approvalToolArguments("Lease"),
            toolCallId: "call-Lease",
            toolName: APPROVAL_TOOL_NAME,
            type: "tool-call",
          },
        ],
        name: "NDA",
      });

      expect(harness.executions).toEqual(["NDA"]);
      expect(
        storedCall(await harness.readThreadMessages(threadId), callId),
      ).toMatchObject({ output: { deleted: "NDA" }, state: "complete" });
    } finally {
      await closeThread(thread);
    }
  });

  test("is stored on its owning message when the model answers in text", async () => {
    const thread = await openThread();
    const { harness, threadId } = thread;
    try {
      const callId = await requestAndApprove({
        ...thread,
        continuation: [
          { finishReason: "stop", text: "Deleted.", type: "text" },
        ],
        name: "NDA",
      });

      // The fixture must reach the fault: the tool ran and the turn settled.
      expect(harness.executions).toEqual(["NDA"]);
      expect(
        storedCall(await harness.readThreadMessages(threadId), callId),
      ).toMatchObject({ output: { deleted: "NDA" }, state: "complete" });
    } finally {
      await closeThread(thread);
    }
  });

  test("leaves a later approval in the same thread answerable", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    try {
      await requestAndApproveStored({
        continuation: [
          { finishReason: "stop", text: "Deleted.", type: "text" },
        ],
        harness,
        name: "NDA",
        threadId,
      });
      await requestAndApproveStored({
        continuation: [
          { finishReason: "stop", text: "Deleted too.", type: "text" },
        ],
        harness,
        name: "Lease",
        threadId,
      });

      expect(harness.executions).toEqual(["NDA", "Lease"]);
    } finally {
      await harness.close();
    }
  });

  test("reaches a model that still sees the thread's compacted summary", async () => {
    // A long thread's earlier exchanges live only in its active summary. The
    // continuation stores its owning assistant message, which lies after the
    // summary's cursor, so the summary must survive that write: the resumed
    // run and the thread's next turn both read it.
    const summarizedFact = "The user's vault code is ORCHID-7 (summarized).";
    const thread = await openThread();
    const { client, harness, threadId } = thread;
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "Noted.", type: "text" },
      ]);
      await client.sendUserMessage(
        Bun.randomUUIDv7(),
        "Remember my vault code ORCHID-7.",
      );
      await harness.expectSoundWebClient({ client, threadId });
      harness.script(threadId, [
        {
          arguments: approvalToolArguments("NDA"),
          toolCallId: "call-NDA",
          toolName: APPROVAL_TOOL_NAME,
          type: "tool-call",
        },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Delete the NDA");
      await harness.expectSoundWebClient({ client, threadId });

      const [rememberRequest, rememberAnswer, deleteRequest] =
        await harness.readThreadMessages(threadId);
      if (!rememberRequest || !rememberAnswer || !deleteRequest) {
        throw new Error("seed precondition failed: three stored messages");
      }
      const checkpointId = await seedActiveChatCompaction({
        firstKeptMessageId: toSafeId<"chatMessage">(deleteRequest.id),
        firstSummarizedMessageId: toSafeId<"chatMessage">(rememberRequest.id),
        lastSummarizedMessageId: toSafeId<"chatMessage">(rememberAnswer.id),
        summarizedMessageCount: 2,
        summaryMarkdown: `## Critical Context\n- ${summarizedFact}`,
        testDb,
        threadId,
      });
      harness.compacted(threadId);
      const checkpointStatus = async () =>
        (
          await testDb
            .select({ status: chatThreadCompactions.status })
            .from(chatThreadCompactions)
            .where(eq(chatThreadCompactions.id, checkpointId))
        ).at(0)?.status;
      const latestPrompt = () => harness.promptsOf(threadId).at(-1) ?? [];
      const occurrences = (prompt: readonly string[], text: string) =>
        prompt.filter((message) => message.includes(text)).length;

      harness.script(threadId, [
        { finishReason: "stop", text: "Deleted.", type: "text" },
      ]);
      await client.approve("call-NDA", true);
      await harness.expectSoundWebClient({ client, threadId });

      expect(harness.executions).toEqual(["NDA"]);
      const continuationPrompt = latestPrompt();
      expect(occurrences(continuationPrompt, summarizedFact)).toBe(1);
      // The summarized exchange is represented by the summary alone.
      expect(
        occurrences(continuationPrompt, "Remember my vault code ORCHID-7."),
      ).toBe(0);
      expect(occurrences(continuationPrompt, "Delete the NDA")).toBe(1);
      expect(await checkpointStatus()).toBe("active");

      harness.script(threadId, [
        { finishReason: "stop", text: "It is ORCHID-7.", type: "text" },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "What is my code?");
      await harness.expectSoundWebClient({ client, threadId });
      expect(occurrences(latestPrompt(), summarizedFact)).toBe(1);
      expect(await checkpointStatus()).toBe("active");
    } finally {
      await closeThread(thread);
    }
  });

  test("goes on with every part when the thread was summarized up to it while it waited", async () => {
    const thread = await openThread();
    const { client, harness, threadId } = thread;
    try {
      harness.script(threadId, [
        { finishReason: "stop", text: "Noted.", type: "text" },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "The lease is signed.");
      await harness.expectSoundWebClient({ client, threadId });
      harness.script(threadId, [
        {
          text: "The NDA is stale.",
          toolCalls: [
            {
              arguments: approvalToolArguments("NDA"),
              toolCallId: "call-NDA",
              toolName: APPROVAL_TOOL_NAME,
            },
          ],
          type: "step",
        },
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Delete the NDA");
      await harness.expectSoundWebClient({ client, threadId });
      const pending = await harness.lastAssistant(threadId);
      expect(pendingApprovalCallOf(pending.parts).id).toBe("call-NDA");

      // The smallest budget there is: the summary takes all it may take.
      const summarized = await runChatThreadCompaction({
        abortSignal: AbortSignal.timeout(API_TEST_WAIT_TIMEOUT_MS),
        admission: testModelAdmission(ids.orgA),
        extractionFeatureEnabled: false,
        managedAIResidency: "eu",
        orgAIConfig: null,
        organizationId: ids.orgA,
        preserveTokens: 0,
        safeDb,
        summarize: async () =>
          await Promise.resolve("## Goal\nDelete the stale NDA."),
        threadId,
        triggerTokens: 0,
        userId: ids.userA1,
        withStoredContentEgress: withFreeStoredContentEgress,
      });
      expect(summarized.unwrap()).toEqual({
        hasMoreDelta: false,
        summarizedMessageCount: 3,
        type: "advanced",
      });
      harness.compacted(threadId);

      harness.script(threadId, [
        { finishReason: "stop", text: "Deleted.", type: "text" },
      ]);
      await client.approve("call-NDA", true);
      await harness.expectSoundWebClient({ client, threadId });

      expect(harness.executions).toEqual(["NDA"]);
      const { id, parts } = await harness.lastAssistant(threadId);
      expect(id).toBe(pending.id);
      expect(parts).toMatchObject([
        { content: "The NDA is stale.", type: "text" },
        { id: "call-NDA", state: "complete", type: "tool-call" },
        { state: "complete", toolCallId: "call-NDA", type: "tool-result" },
        { content: "Deleted.", type: "text" },
      ]);
    } finally {
      await closeThread(thread);
    }
  });

  test("is stored when the member stops the answer inside its next call", async () => {
    const thread = await openThread();
    const { harness, threadId } = thread;
    const asksToDelete = (name: string) => ({
      arguments: approvalToolArguments(name),
      toolCallId: `call-${name}`,
      toolName: APPROVAL_TOOL_NAME,
    });
    const stop = async () => {
      const running = await testDb.query.chatTurns.findFirst({
        where: { status: { eq: "running" }, threadId: { eq: threadId } },
        columns: { id: true },
      });
      const stopped = await harness.stopTurn({
        threadId,
        turnId: running?.id ?? panic("The stopped answer must have a turn"),
      });
      expect(stopped.status).toBe(200);
    };
    try {
      const askedRunId = `run-${Bun.randomUUIDv7()}`;
      harness.script(threadId, [
        { toolCalls: [asksToDelete("NDA")], type: "step" },
      ]);
      expect(
        await harness.send(
          harness.sendContext({
            message: {
              id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
              parts: [{ content: "Delete the NDA", type: "text" }],
              role: "user",
            },
            runId: askedRunId,
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      const pending = await harness.lastAssistant(threadId);
      harness.script(threadId, [
        {
          pause: { at: "before-tool-end", wait: stop },
          quietUntilAborted: "before-tool-end",
          text: "The lease is stale too.",
          toolCalls: [asksToDelete("Lease")],
          type: "step",
        },
      ]);
      const answered = await harness.sendUnchecked(
        harness.approveContext({
          call: pendingApprovalCallOf(pending.parts),
          interruptedRunId: askedRunId,
          messageId: pending.id,
          parts: pending.parts,
          threadId,
        }),
      );
      expect(answered).toBeInstanceOf(Response);
      await harness.awaitSettledTurns(threadId);

      expect(harness.executions).toEqual(["NDA"]);
      const { metadata, parts } = await harness.lastAssistant(threadId);
      expect(metadata?.turnOutcome).toEqual({
        reason: "user-stop",
        type: "cancelled",
      });
      expect(parts).toMatchObject([
        { id: "call-NDA", state: "complete", type: "tool-call" },
        { state: "complete", toolCallId: "call-NDA", type: "tool-result" },
        { content: "The lease is stale too.", type: "text" },
        { id: "call-Lease", state: "error", type: "tool-call" },
      ]);
    } finally {
      await closeThread(thread);
    }
  });

  test("leaves a later approval in the same thread answerable from the page", async () => {
    const thread = await openThread();
    const { harness } = thread;
    try {
      await requestAndApprove({
        ...thread,
        continuation: [
          { finishReason: "stop", text: "Deleted.", type: "text" },
        ],
        name: "NDA",
      });
      await requestAndApprove({
        ...thread,
        continuation: [
          { finishReason: "stop", text: "Deleted too.", type: "text" },
        ],
        name: "Lease",
      });

      expect(harness.executions).toEqual(["NDA", "Lease"]);
    } finally {
      await closeThread(thread);
    }
  });
});
