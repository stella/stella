import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { toSafeId } from "@/api/lib/branded-types";
import { getChatRefBindings } from "@/api/lib/chat/ref-token";
import {
  APPROVAL_CALL_ID,
  COUNT_DOCUMENTS_SCRIPT,
  createContinuedAnswerMattersFixture,
  FAILS_BEFORE_ITS_FIRST_WORD,
  firstRunOf,
  says,
} from "@/api/tests/helpers/continued-answer-matters";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";

const testState = createTestState({ file: import.meta.path, config: env });

const { answerOf, mattersOfThread, openConversation, readMatters } =
  createContinuedAnswerMattersFixture(testState);

/** Returns the matters themselves, as the refs its model knows them by. */
const LIST_MATTERS_SCRIPT = `const { matters } = await external_list_matters({});
return matters.map(({ id }) => id);`;

describe("an answer two runs wrote", () => {
  test("keeps how its refs are read when the second run writes nothing", async () => {
    const conversation = await openConversation();
    const { client, harness, threadId } = conversation;
    try {
      harness.script(threadId, firstRunOf(LIST_MATTERS_SCRIPT));
      await client.sendUserMessage(
        Bun.randomUUIDv7(),
        "List my matters, then delete the old draft",
      );
      await client.settle();
      const paused = await answerOf(conversation);
      expect(
        paused.metadata?.refContext === undefined
          ? []
          : getChatRefBindings(paused.metadata.refContext),
      ).not.toEqual([]);

      harness.script(threadId, FAILS_BEFORE_ITS_FIRST_WORD);
      await client.approve(APPROVAL_CALL_ID, true);
      await client.settle();
      client.takeErrors();
      const { metadata } = await answerOf(conversation);
      expect(metadata?.turnOutcome?.type).toBe("failed");
      expect(metadata?.refContext).toEqual(paused.metadata?.refContext);
      expect(metadata?.refEncoding).toBe(paused.metadata?.refEncoding);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});

describe("an edit of a thread's first message", () => {
  test("takes the matters only its removed answer named off the thread", async () => {
    const conversation = await openConversation();
    const { client, harness, threadId } = conversation;
    try {
      const questionId = Bun.randomUUIDv7();
      harness.script(threadId, [
        ...firstRunOf(COUNT_DOCUMENTS_SCRIPT).slice(0, 1),
        says("Eleven."),
      ]);
      await client.sendUserMessage(questionId, "Count my documents");
      await client.settle();
      expect(await mattersOfThread(threadId)).toEqual(readMatters());

      harness.script(threadId, [says("A lease is a contract.")]);
      expect(
        await harness.send(
          harness.sendContext({
            edits: true,
            message: {
              id: toSafeId<"chatMessage">(questionId),
              parts: [{ type: "text", content: "What is a lease?" }],
              role: "user",
            },
            runId: webChatRunId(),
            threadId,
          }),
        ),
      ).toEqual({ status: "streamed" });
      expect(await mattersOfThread(threadId)).toEqual([]);
    } finally {
      client.dispose();
      await harness.close();
    }
  });
});
