import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CUT_OFF_CALL_ERROR } from "@/api/lib/chat/tanstack-chat-runtime";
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

// The output limit can end a call inside its arguments. The call fails, and a
// later call of the same answer can still wait for the user.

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
const FAILED_CALL_ID = "call-failed";

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;

const CUT_ARGUMENTS = '{"name":"ND';

const CUT_STEP = {
  finishReason: "length",
  toolCalls: [
    {
      arguments: CUT_ARGUMENTS,
      cutInArguments: true,
      toolCallId: FAILED_CALL_ID,
      toolName: APPROVAL_TOOL_NAME,
    },
  ],
  type: "step",
} as const;

const APPROVAL_STEP = {
  toolCalls: [
    {
      arguments: approvalToolArguments("NDA"),
      toolCallId: APPROVAL_CALL_ID,
      toolName: APPROVAL_TOOL_NAME,
    },
  ],
  type: "step",
} as const;

type Opened = Awaited<ReturnType<typeof open>>;

/** The stored thread keeps what the model wrote. */
const expectStoredArguments = async ({
  harness,
  threadId,
}: Pick<Opened, "harness" | "threadId">) => {
  const parts = (await harness.readThreadMessages(threadId)).flatMap(
    (message) => message.parts,
  );
  expect(
    parts.find(
      (part) => part.type === "tool-call" && part.id === FAILED_CALL_ID,
    ),
  ).toMatchObject({ arguments: CUT_ARGUMENTS, state: "error" });
};

describe("an answer with a call cut off inside its arguments goes on", () => {
  test("from an approval on a reopened chat", async () => {
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [CUT_STEP, APPROVAL_STEP]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      await expectStoredArguments({ harness, threadId });
      const page = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [DONE]);
        await page.approve(APPROVAL_CALL_ID, true);
        await harness.expectSoundWebClient({ client: page, threadId });
      } finally {
        page.dispose();
      }
      expect(harness.executions).toEqual(["NDA"]);
      await expectStoredArguments({ harness, threadId });
    } finally {
      client.dispose();
      await harness.close();
    }
  });

  test("from a question answered, and answered again, on a reopened chat", async () => {
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [CUT_STEP, asks(SIDE)]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      const page = await harness.openWebClient(threadId);
      try {
        harness.script(threadId, [DONE]);
        await page.answer(SIDE.callId, answerTo(SIDE, "The buyer"));
        await harness.expectSoundWebClient({ client: page, threadId });
        harness.script(threadId, [DONE]);
        expect(
          await page.answerAgain(SIDE.callId, answerTo(SIDE, "The seller")),
        ).toEqual({ delivery: "sent", error: undefined });
        await harness.expectSoundWebClient({ client: page, threadId });
      } finally {
        page.dispose();
      }
      await expectStoredArguments({ harness, threadId });
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});

test("a stop keeps why a call cut off inside its arguments failed", async () => {
  const { client, harness, threadId } = await open();
  const stop = async () => {
    const running = await fixture.testDb.query.chatTurns.findFirst({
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
    harness.script(threadId, [
      CUT_STEP,
      {
        ...APPROVAL_STEP,
        pause: { at: "before-tool-end", wait: stop },
        quietUntilAborted: "before-tool-end",
      },
    ]);
    await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
    await harness.awaitSettledTurns(threadId);
    await expectStoredArguments({ harness, threadId });
    const { metadata, parts } = await harness.lastAssistant(threadId);
    expect(metadata?.turnOutcome).toMatchObject({ type: "cancelled" });
    for (const shown of [parts, client.messages().at(-1)?.parts]) {
      expect(shown?.slice(0, 2)).toMatchObject([
        { id: FAILED_CALL_ID, output: { error: CUT_OFF_CALL_ERROR } },
        { error: CUT_OFF_CALL_ERROR, toolCallId: FAILED_CALL_ID },
      ]);
    }
    const page = await harness.openWebClient(threadId);
    try {
      harness.script(threadId, [DONE]);
      await page.sendUserMessage(Bun.randomUUIDv7(), "Now the cover note");
    } finally {
      page.dispose();
    }
    expect(harness.promptsOf(threadId).at(-1)?.join("")).toContain(
      CUT_OFF_CALL_ERROR,
    );
  } finally {
    client.dispose();
    await harness.close();
  }
});
