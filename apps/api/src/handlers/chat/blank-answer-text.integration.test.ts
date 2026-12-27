import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createApprovalHarness,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });

// A model may write blank lines around its tool calls. An answer is stored
// without them, so a later turn sends the model the same step it read while
// that step's turn ran.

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
  const model = installScriptedProvider({ testState });
  const harness = createApprovalHarness({
    ids,
    model,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    testDb,
  });
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  return {
    client: await harness.openWebClient(threadId),
    harness,
    model,
    threadId,
  };
};

const DONE = { finishReason: "stop", text: "Done.", type: "text" } as const;
const BLANK = "\n\n";

describe("blank text a model writes around a call", () => {
  test.each([
    { text: { text: BLANK }, where: "before the call" },
    { text: { textAfterCalls: BLANK }, where: "after the call" },
    {
      text: { text: "I will look.", textAfterCalls: BLANK },
      where: "after the call that followed text",
    },
  ])("is sent in no request ($where)", async ({ text }) => {
    const { client, harness, model, threadId } = await open();
    try {
      harness.script(
        threadId,
        [
          {
            ...text,
            toolCalls: [
              {
                arguments: PLAIN_TOOL_ARGUMENTS,
                toolCallId: "call-plain",
                toolName: PLAIN_TOOL_NAME,
              },
            ],
            type: "step",
          },
          DONE,
        ],
        [DONE],
      );
      await client.sendUserMessage(Bun.randomUUIDv7(), "Which templates?");
      await client.sendUserMessage(Bun.randomUUIDv7(), "Thank you");
      await harness.expectSoundWebClient({ client, threadId });

      const [, sameTurn = [], laterTurn = []] = model.promptsOf(threadId);
      expect(sameTurn.length).toBeGreaterThan(0);
      expect(laterTurn.slice(0, sameTurn.length)).toEqual([...sameTurn]);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
