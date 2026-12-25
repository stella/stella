import { expect, test } from "bun:test";
import fc from "fast-check";

import {
  chatCloudRunTarget,
  type ChatRunTarget,
  isApprovalModeWithin,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner";
import { assertProperty } from "@stll/property-testing";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { buildSendRequestBody } from "@/features/chat/chat-runtime";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

test("a new turn names the place shown, an answer to a waiting turn stella at no higher level", () => {
  const threadId = toChatThreadId("thread-A");
  const user = {
    id: "message-A",
    role: "user",
    parts: [{ type: "text", content: "Hello" }],
  } satisfies PersistedChatMessage;
  const assistant = {
    ...user,
    role: "assistant",
  } satisfies PersistedChatMessage;
  const run = { runId: "run-A", threadId };
  const resume = {
    parentRunId: "run-parent",
    resume: [
      { interruptId: "client_tool_call-1", status: "resolved" as const },
    ],
  };
  const answerAgain = {
    messageId: toSafeId<"chatMessage">("answered"),
    output: { answers: [] },
    toolCallId: "call-1",
  };
  const sends = {
    message: { kind: "new", message: user, requestBody: {}, run },
    edit: {
      kind: "new",
      message: user,
      requestBody: { turnIntent: CHAT_TURN_INTENT.edit },
      run,
    },
    regenerate: {
      kind: "new",
      message: user,
      requestBody: { turnIntent: CHAT_TURN_INTENT.regenerate },
      run,
    },
    answerAgain: {
      kind: "new",
      message: assistant,
      requestBody: { answerAgain, turnIntent: CHAT_TURN_INTENT.answerAgain },
      run,
    },
    answer: {
      kind: "resumed",
      message: assistant,
      requestBody: {},
      run: { ...run, ...resume },
    },
    answerWithoutInterrupts: {
      kind: "resumed",
      message: assistant,
      requestBody: {},
      run,
    },
  } as const;
  const level = fc.constantFrom(...DESKTOP_RUNNER_APPROVAL_MODES);
  const place: fc.Arbitrary<ChatRunTarget> = fc.oneof(
    level.map(chatCloudRunTarget),
    fc.record({
      kind: fc.constant("local" as const),
      harness: fc.constantFrom("codex" as const, "claude-code" as const),
      model: fc.constant("model"),
      approvals: level,
      reasoningEffort: fc.constant(null),
    }),
  );
  assertProperty(
    "a new turn names the place shown, an answer to a waiting turn stella at no higher level",
    fc.property(
      fc.constantFrom(...Object.values(sends)),
      place,
      fc.option(place, { nil: undefined }),
      place,
      level,
      (send, picked, snapshot, turn, ceiling) => {
        const { runTarget } = buildSendRequestBody({
          answers: { ceiling, turn },
          context: { getRunTarget: () => picked },
          key: { scope: "global", threadId },
          messages: [send.message],
          requestBody: {
            ...send.requestBody,
            ...(snapshot === undefined ? {} : { runTarget: snapshot }),
          },
          run: send.run,
        });
        if (send.kind === "new") {
          // What the composer snapshot for the send, else what it shows.
          expect(runTarget).toEqual(snapshot ?? picked);
          return;
        }
        expect(runTarget?.kind).toBe("cloud");
        const limits = [turn.approvals, ceiling];
        if (picked.kind === "cloud") {
          limits.push(picked.approvals);
        }
        for (const limit of limits) {
          expect(
            runTarget !== undefined &&
              isApprovalModeWithin(runTarget.approvals, limit),
          ).toBe(true);
        }
      },
    ),
  );
});
