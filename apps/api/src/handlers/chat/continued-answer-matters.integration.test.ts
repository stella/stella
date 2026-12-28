import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { extractMessageWorkspaceIds } from "@/api/handlers/chat/data-scope";
import { toSafeId } from "@/api/lib/branded-types";
import type { ScriptedRun } from "@/api/tests/helpers/chat-scripted-provider";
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

// An answer that pauses to ask its member is written by more than one run.
// The matters of all its runs belong to it, and to the thread, for as long as
// the thread keeps the answer.

const { answerOf, mattersOfThread, openConversation, readMatters } =
  createContinuedAnswerMattersFixture(testState);

/** How the run after the approval ends; it reads no matter. */
const SECOND_RUN: Record<string, ScriptedRun> = {
  "ends its answer": [says("Deleted.")],
  "fails before its first word": FAILS_BEFORE_ITS_FIRST_WORD,
};

const isNamedIn = (value: unknown, matters: readonly string[]) => {
  const text = JSON.stringify(value);
  return matters.filter((matter) => text.includes(matter));
};

describe("an answer two runs wrote", () => {
  test.each(Object.entries(SECOND_RUN))(
    "keeps the matters of its first run when the second %s, through a later edit",
    async (_ending, secondRun) => {
      const conversation = await openConversation();
      const { client, harness, threadId } = conversation;
      const read = readMatters();
      try {
        harness.script(threadId, firstRunOf(COUNT_DOCUMENTS_SCRIPT));
        await client.sendUserMessage(
          Bun.randomUUIDv7(),
          "Count my documents, then delete the old draft",
        );
        await client.settle();
        // The first run read both matters and named neither.
        const paused = await answerOf(conversation);
        expect(isNamedIn(paused.parts, read)).toEqual([]);
        expect(extractMessageWorkspaceIds(paused).toSorted()).toEqual(read);
        expect(await mattersOfThread(threadId)).toEqual(read);

        harness.script(threadId, secondRun);
        await client.approve(APPROVAL_CALL_ID, true);
        await client.settle();
        client.takeErrors();
        const continued = await answerOf(conversation);
        expect(isNamedIn(continued.parts, read)).toEqual([]);
        expect(await mattersOfThread(threadId)).toEqual(read);

        // The member writes a next message, then edits it: the thread keeps
        // the answer above it and forms its matters anew.
        const nextMessageId = Bun.randomUUIDv7();
        harness.script(threadId, [says("You are welcome.")]);
        await client.sendUserMessage(nextMessageId, "Thanks");
        await client.settle();
        harness.script(threadId, [says("Anything else?")]);
        const edited = await harness.send(
          harness.sendContext({
            edits: true,
            message: {
              id: toSafeId<"chatMessage">(nextMessageId),
              parts: [{ type: "text", content: "Thank you" }],
              role: "user",
            },
            runId: webChatRunId(),
            threadId,
          }),
        );
        expect(edited).toEqual({ status: "streamed" });
        await answerOf(conversation);
        expect(await mattersOfThread(threadId)).toEqual(read);
      } finally {
        client.dispose();
        await harness.close();
      }
    },
  );
});
