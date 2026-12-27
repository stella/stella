import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CUT_OFF_CALL_ERROR } from "@/api/lib/chat/tanstack-chat-runtime";
import { isRecord } from "@/api/lib/type-guards";
import { answerTo, asks, SIDE } from "@/api/tests/helpers/answer-again-chats";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  createApprovalHarness,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// The output limit can end a response inside its tool calls. None of them is
// started, and the page, the stored thread and the model all say so.

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const open = async () => {
  const { ids, testDb } = fixture;
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  const harness = createApprovalHarness({
    ids,
    model: installScriptedProvider({ testState }),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return { client: await harness.openWebClient(threadId), harness, threadId };
};

const APPROVAL_CALL_ID = "call-approval";
const CUT_CALL_ID = "call-cut-off";

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;

const approvalStep = (toolCallId: string) => ({
  toolCalls: [
    {
      arguments: approvalToolArguments("NDA"),
      toolCallId,
      toolName: APPROVAL_TOOL_NAME,
    },
  ],
  type: "step" as const,
});

const WHOLE_CALL = { arguments: approvalToolArguments("NDA") };

const cutOff = [
  { call: WHOLE_CALL, where: "after its" },
  {
    call: { arguments: '{"name":"ND', cutInArguments: true },
    where: "inside its",
  },
] as const;

const cutStep = (call: (typeof cutOff)[number]["call"]) => ({
  finishReason: "length" as const,
  toolCalls: [
    { ...call, toolCallId: CUT_CALL_ID, toolName: APPROVAL_TOOL_NAME },
  ],
  type: "step" as const,
});

const isCutCallResult = (message: unknown): boolean =>
  isRecord(message) &&
  message["role"] === "tool" &&
  message["toolCallId"] === CUT_CALL_ID;

type Opened = Awaited<ReturnType<typeof open>>;

const expectNeverRan = async ({
  executed,
  harness,
  threadId,
}: Pick<Opened, "harness" | "threadId"> & { executed: string[] }) => {
  const parts = (await harness.readThreadMessages(threadId)).flatMap(
    (message) => message.parts,
  );
  expect(
    parts.find((part) => part.type === "tool-call" && part.id === CUT_CALL_ID),
  ).toMatchObject({ output: { error: CUT_OFF_CALL_ERROR }, state: "error" });
  // Every request after the cut names the same outcome, the live one included.
  const later = harness.promptsOf(threadId).slice(1);
  expect(later.length).toBeGreaterThan(0);
  for (const prompt of later) {
    const results = prompt
      .map((message): unknown => JSON.parse(message))
      .filter((message) => isCutCallResult(message));
    expect(results).toEqual([
      expect.objectContaining({
        content: expect.stringContaining(CUT_OFF_CALL_ERROR),
      }),
    ]);
  }
  expect(harness.executions).toEqual(executed);
};

describe("a call the output limit cut off", () => {
  test.each(cutOff)(
    "$where arguments never ran, for the next message of a reopened chat too",
    async ({ call }) => {
      const { client, harness, threadId } = await open();
      try {
        harness.script(threadId, [cutStep(call), DONE]);
        await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
        await harness.expectSoundWebClient({ client, threadId });
        const page = await harness.openWebClient(threadId);
        try {
          harness.script(threadId, [DONE]);
          await page.sendUserMessage(Bun.randomUUIDv7(), "Now the cover note");
          await harness.expectSoundWebClient({ client: page, threadId });
        } finally {
          page.dispose();
        }
        await expectNeverRan({ executed: [], harness, threadId });
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );

  test("never ran, for the approval a reopened chat gives", async () => {
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        cutStep(WHOLE_CALL),
        approvalStep(APPROVAL_CALL_ID),
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      const page = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [DONE]);
        await page.approve(APPROVAL_CALL_ID, true);
        await harness.expectSoundWebClient({ client: page, threadId });
      } finally {
        page.dispose();
      }
      await expectNeverRan({ executed: ["NDA"], harness, threadId });
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("never ran, for a question answered again", async () => {
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [cutStep(WHOLE_CALL), asks(SIDE)]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      harness.script(threadId, [DONE]);
      await client.answer(SIDE.callId, answerTo(SIDE, "The buyer"));
      const page = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [DONE]);
        expect(
          await page.answerAgain(SIDE.callId, answerTo(SIDE, "The seller")),
        ).toEqual({ delivery: "sent", error: undefined });
        await harness.expectSoundWebClient({ client: page, threadId });
      } finally {
        page.dispose();
      }
      await expectNeverRan({ executed: [], harness, threadId });
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
