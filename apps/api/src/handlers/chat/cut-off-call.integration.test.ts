import { afterAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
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

describe("a call the output limit cut off", () => {
  test.each([
    { before: "an approval", next: approvalStep(APPROVAL_CALL_ID) },
    { before: "the answer's end", next: DONE },
  ])("is stored as never run before $before", async ({ next }) => {
    const { client, harness, threadId } = await open();
    try {
      harness.script(threadId, [
        { ...approvalStep(CUT_CALL_ID), finishReason: "length" },
        next,
      ]);
      await client.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      await harness.expectSoundWebClient({ client, threadId });
      const stored = await harness.readThreadMessages(threadId);
      expect(
        stored
          .flatMap(({ parts }) => parts)
          .find((part) => part.type === "tool-call" && part.id === CUT_CALL_ID),
      ).toMatchObject({
        output: {
          error: expect.stringContaining("no tool call in it ran"),
        },
        state: "error",
      });
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
