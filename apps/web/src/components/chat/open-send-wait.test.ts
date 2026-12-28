import { describe, expect, test } from "bun:test";

import type {
  ChatLocalRunQuestion,
  LocalRunQuestionPause,
} from "@stll/api-contract/chat-local-run-question";
import type { ChatLocalRunRequest } from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_SEND_WAIT,
  CHAT_TURN_STEERING,
  chatSendIntent,
  type ChatSendWait,
} from "@stll/api-contract/chat-send-intent";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import {
  openMemberWaitKeys,
  openSendWaitOf,
  questionAnsweredBySend,
} from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";

type Parts = PersistedChatMessage["parts"];

const askUser = (id: string): Parts[number] => {
  const input = {
    analysis: "The draft depends on it.",
    questions: [
      { question: "Which side?", reason: "It decides the draft." },
      { question: "Which term?", reason: "It sets the end date." },
    ],
  };
  return {
    type: "tool-call",
    id,
    name: "ask-user",
    arguments: JSON.stringify(input),
    input,
    state: "input-complete",
  };
};
const approval: Parts[number] = {
  type: "tool-call",
  id: "call-delete",
  name: "delete_document",
  arguments: "{}",
  input: {},
  state: "approval-requested",
  approval: { id: engineApprovalId("call-delete"), needsApproval: true },
};
const question = (
  asked: Partial<ChatLocalRunQuestion> = {},
): ChatLocalRunQuestion => ({
  id: "law",
  header: "Governing law",
  prompt: "Which law governs the lease?",
  options: [{ label: "Czech", description: "" }],
  allowsFreeText: true,
  multiSelect: false,
  secret: false,
  ...asked,
});
const pause = (
  ...questions: ChatLocalRunQuestion[]
): LocalRunQuestionPause => ({
  interruptId: "interrupt-1",
  questions,
});

const {
  approval: approvalWait,
  other,
  optionsOnly,
  questionSet,
} = CHAT_SEND_WAIT;
const CASES: readonly {
  name: string;
  parts: Parts;
  asked: LocalRunQuestionPause | null;
  wait: ChatSendWait | null;
}[] = [
  { name: "nothing", parts: [], asked: null, wait: null },
  {
    name: "one card, whatever number of questions it asks",
    parts: [askUser("ask-1")],
    asked: null,
    wait: CHAT_SEND_WAIT.question,
  },
  {
    name: "two cards",
    parts: [askUser("ask-1"), askUser("ask-2")],
    asked: null,
    wait: other,
  },
  { name: "an approval", parts: [approval], asked: null, wait: approvalWait },
  {
    name: "an approval beside a card",
    parts: [askUser("ask-1"), approval],
    asked: null,
    wait: approvalWait,
  },
  {
    name: "a local run's question",
    parts: [],
    asked: pause(question()),
    wait: CHAT_SEND_WAIT.question,
  },
  {
    name: "a local run's question beside a card",
    parts: [askUser("ask-1")],
    asked: pause(question()),
    wait: other,
  },
  {
    name: "a local run's questions",
    parts: [],
    asked: pause(question(), question({ id: "term" })),
    wait: questionSet,
  },
  {
    name: "a local run's options",
    parts: [],
    asked: pause(question({ allowsFreeText: false })),
    wait: optionsOnly,
  },
  {
    name: "a local run's secret",
    parts: [],
    asked: pause(question({ secret: true })),
    wait: CHAT_SEND_WAIT.secretQuestion,
  },
  {
    name: "a local run's secret beside an approval",
    parts: [approval],
    asked: pause(question({ secret: true })),
    wait: CHAT_SEND_WAIT.secretQuestion,
  },
  {
    name: "a local run's secret beside a card",
    parts: [askUser("ask-1")],
    asked: pause(question(), question({ id: "term", secret: true })),
    wait: CHAT_SEND_WAIT.secretQuestion,
  },
];

const messagesOf = (parts: Parts): PersistedChatMessage[] => [
  { id: "user-1", role: "user", parts: [{ type: "text", content: "Draft" }] },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [{ type: "text", content: "One thing first." }, ...parts],
  },
];

describe("what a message typed now finds the turn waiting for", () => {
  for (const { name, parts, asked, wait } of CASES) {
    test(name, () => {
      const conversation = {
        localRunQuestion: asked,
        messages: messagesOf(parts),
      };
      const found = openSendWaitOf({
        ...conversation,
        actsOnTurnOf: () => true,
      });
      expect(found?.wait ?? null).toBe(wait);
      expect(found === null).toBe(
        openMemberWaitKeys(conversation).length === 0,
      );
    });
  }

  test("shows a question as answered by the message exactly where sending answers it", () => {
    for (const { asked, name, parts } of CASES) {
      const waiting = openSendWaitOf({
        actsOnTurnOf: () => true,
        localRunQuestion: asked,
        messages: messagesOf(parts),
      });
      if (waiting === null) {
        expect(
          questionAnsweredBySend(waiting, CHAT_TURN_STEERING.steerable),
        ).toBeNull();
        continue;
      }
      for (const steering of Object.values(CHAT_TURN_STEERING)) {
        const intent = chatSendIntent(
          { type: "waiting_on_member", steering, wait: waiting.wait },
          CHAT_MEMBER_SEND_ACTION.send,
        );
        expect({
          name,
          steering,
          answers: questionAnsweredBySend(waiting, steering) !== null,
        }).toEqual({
          name,
          steering,
          answers:
            intent === CHAT_SEND_INTENT.answerQuestion ||
            intent === CHAT_SEND_INTENT.answerThenSteer,
        });
      }
    }
  });

  test("a secret question behind an earlier one", () => {
    const asking = (
      id: string,
      asked: ChatLocalRunQuestion,
    ): ChatLocalRunRequest => ({
      requestId: `0198f3a4-6b1c-7d2e-8f3a-4b5c6d7e8f9${id}`,
      toolCallId: `call-${id}`,
      status: "pending",
      ask: {
        kind: "question",
        questions: [{ ...asked, options: [...asked.options] }],
      },
    });
    const messages = messagesOf([]).map((message) =>
      message.role === "assistant"
        ? {
            ...message,
            metadata: {
              localRunRequests: [
                asking("0", question()),
                asking("1", question({ secret: true })),
              ],
            },
          }
        : message,
    );
    expect(
      openSendWaitOf({
        actsOnTurnOf: () => true,
        localRunQuestion: pause(question()),
        messages,
      }),
    ).toEqual({ wait: CHAT_SEND_WAIT.secretQuestion });
  });

  test("never another person's question", () => {
    expect(
      openSendWaitOf({
        actsOnTurnOf: (messageId) => messageId !== "assistant-1",
        localRunQuestion: null,
        messages: messagesOf([askUser("ask-1")]),
      }),
    ).toEqual({ wait: other });
  });
});
