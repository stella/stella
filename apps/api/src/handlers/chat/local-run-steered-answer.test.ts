import { StreamProcessor } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai";
import { expect, test } from "bun:test";

import { harnessSessionId } from "@stll/agent-engine";

import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  processServerChatStream,
  toChatMessage,
} from "@/api/handlers/chat/stream-chat";
import { createChatMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import { diffLiveAgainstReload } from "@/api/tests/helpers/chat-live-reload-invariants";
import {
  createComputer,
  harnessChunks,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const ANSWER_ID = toSafeId<"chatMessage">(
  "11111111-1111-4111-8111-111111111111",
);
const INPUT_ID = "0198c0de-0000-7000-8000-000000000021";

/** What a message shows, in its order: its words, and the steps between. */
const shown = (message: Pick<UIMessage, "parts">) =>
  message.parts.flatMap((part) => {
    if (part.type === "text") {
      return [part.content];
    }
    return part.type === "tool-call" ? [part.arguments] : [];
  });

test("an answer the harness left for a steer keeps its words before the message, streamed and reloaded alike", async () => {
  const computer = createComputer();
  computer.handInput(INPUT_ID, "Only the garage.");
  computer.events(
    await harnessChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("session-steered-answer"),
        continuation: { type: "fresh" },
      },
      { type: "text.delta", messageId: "left", delta: "Reading " },
      { type: "text.delta", messageId: "left", delta: "every lea" },
      {
        type: "text.completed",
        messageId: "left",
        text: "Reading every lea",
      },
      { type: "input.settled", inputId: INPUT_ID, status: "accepted" },
      { type: "text.delta", messageId: "next", delta: "The garage " },
      {
        type: "text.completed",
        messageId: "next",
        text: "The garage lease ends in 2027.",
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]),
  );
  computer.finish();

  const signal = new AbortController().signal;
  const { processor, message } = createStreamMessageCapture({
    initialMessages: [],
    capture: toChatMessage,
  });
  const answers: (ChatMessage | null)[] = [];
  const page = new StreamProcessor({ initialMessages: [] });
  for await (const chunk of processServerChatStream({
    abortSignal: signal,
    runSignal: signal,
    deadlineSignal: signal,
    getResponseMessage: message,
    initialMessages: [],
    mapMessageId: createChatMessageIdMapper(() => ANSWER_ID),
    processor,
    source: localSource(computer)(signal),
    onFinish: async ({ responseMessage }) => {
      answers.push(responseMessage);
      await Promise.resolve();
    },
  })) {
    page.processChunk(chunk);
  }
  const [answer] = answers;
  if (answer === undefined || answer === null) {
    throw new Error("The turn stored no answer");
  }
  const live = page.getMessages();
  const reload = asTestRaw<UIMessage>(
    chatMessageFromPersisted({
      id: ANSWER_ID,
      role: "assistant",
      content: chatMessageContentFromMessage(
        toPersistableChatMessage({ ...answer, id: ANSWER_ID }),
      ),
    }),
  );

  expect(shown(reload)).toEqual([
    "Reading every lea",
    expect.stringContaining("Only the garage."),
    "The garage lease ends in 2027.",
  ]);
  expect(diffLiveAgainstReload({ live, reload: [reload] })).toEqual([]);
});
