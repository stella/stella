import type { Ref } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  type LocalRunQuestionPause,
  shownLocalRunAnswers,
} from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  closedLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_STEER_EVENT,
  CHAT_RUN_TARGET_SOURCE,
  type ChatLocalRunQuestion,
} from "@stll/api-contract/chat-run-target";
import type { ChatMemberSendAction } from "@stll/api-contract/chat-send-intent";
import {
  DESKTOP_RUNNER_ANSWER_LIMITS,
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
} from "@stll/api-contract/desktop-runner";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { ChatEditorController } from "@/components/chat-editor-provider";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import type { ChatSendDestination } from "@/features/chat/chat-question-reply";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

// The network, for this file: the thread-page test below answers the page's
// requests itself. Installed before the app loads, so a client that keeps a
// reference to `fetch` keeps this one.
const originalFetch = globalThis.fetch;
let routeRequest:
  | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
  | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) =>
    routeRequest === undefined
      ? Response.json({ message: "No server" }, { status: 503 })
      : await routeRequest(input, init),
  { preconnect: () => undefined },
);

const { act, createRef, useImperativeHandle, useSyncExternalStore } =
  await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { createShownQuestionAnswers } =
  await import("@/components/chat/chat-question-answers.test-fixtures");
const { LocalRunQuestionCard } =
  await import("@/components/chat/local-run-question-card");
const { giveFocusToQuestions } = await import("@/hooks/chat-question-focus");
const { openChatThreadDomPage } =
  await import("@/components/chat/chat-thread-dom-page");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { localRunCardPicks } =
  await import("@/features/chat/chat-question-drafts");
const { THREAD_MESSAGE } = await import("@/features/chat/chat-question-reply");
const { invalidateChatThread } = await import("@/features/chat/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { stellaToast } = await import("@stll/ui/toast");
const { detached } = await import("@/lib/detached");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatEditorProvider, useChatEditor } =
  await import("@/components/chat-editor-provider");
const { PromptEditorContent } = await import("@/components/prompt-editor");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");

afterEach(async () => {
  await act(async () => cleanup());
  routeRequest = undefined;
  __resetChatRequestStateForTests();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const governingLaw = {
  id: "law",
  header: "Governing law",
  prompt: "Which law governs the lease?",
  options: [
    { label: "Czech", description: "Czech Civil Code" },
    { label: "Slovak", description: "Slovak Civil Code" },
  ],
  allowsFreeText: false,
  multiSelect: false,
  secret: false,
} as const satisfies ChatLocalRunQuestion;
const signatories = {
  id: "parties",
  header: "Signatories",
  prompt: "Who signs?",
  options: [
    { label: "Lessor", description: "" },
    { label: "Lessee", description: "" },
  ],
  allowsFreeText: true,
  multiSelect: true,
  secret: false,
} as const satisfies ChatLocalRunQuestion;
const passphrase = {
  id: "passphrase",
  header: "Passphrase",
  prompt: "The archive passphrase?",
  options: [],
  allowsFreeText: true,
  multiSelect: false,
  secret: true,
} as const satisfies ChatLocalRunQuestion;

const INTERRUPT_ID = "00000000-0000-7000-8000-0000000000a1";
const pause: LocalRunQuestionPause = {
  interruptId: INTERRUPT_ID,
  questions: [governingLaw, signatories, passphrase],
};

const THREAD = {
  scope: "global",
  threadId: toChatThreadId("00000000-0000-7000-8000-0000000000d1"),
} as const satisfies ChatThreadRef;
const DRAFT_KEY = getChatThreadKey(THREAD);

/** The thread's composer, on screen beside the card. */
const Composer = ({ ref }: { ref: Ref<ChatEditorController> }) => {
  const controller = useChatEditor({ threadRef: THREAD });
  useImperativeHandle(ref, () => controller, [controller]);
  return <PromptEditorContent editor={controller.editor} />;
};

const mountCard = (
  delivery: ChatAnswerDelivery | Promise<ChatAnswerDelivery> = "sent",
  composer: "none" | "live" = "none",
) => {
  const answers: { interruptId: string; answers: unknown }[] = [];
  const live = createRef<ChatEditorController>();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const questionAnswers = createShownQuestionAnswers();
  const Card = () => {
    const shown = useSyncExternalStore(
      questionAnswers.subscribe,
      questionAnswers.read,
    );
    return (
      <LocalRunQuestionCard
        answer={shown.get(INTERRUPT_ID)}
        threadRef={THREAD}
        onAnswer={async (interruptId, given) =>
          await questionAnswers.send({
            attempt: "first",
            content: JSON.stringify(given),
            deliver: async () => {
              answers.push({ interruptId, answers: given });
              return await Promise.resolve(delivery);
            },
            given:
              given === null
                ? { type: "dismissal" }
                : {
                    type: "answers",
                    answers: shownLocalRunAnswers(pause.questions, given),
                  },
            questionId: interruptId,
          })
        }
        pause={pause}
      />
    );
  };
  const tree = (card: "shown" | "gone") => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatThreadTestRouter>
            <ChatEditorProvider>
              {card === "shown" && <Card />}
              {composer === "live" && <Composer ref={live} />}
            </ChatEditorProvider>
          </ChatThreadTestRouter>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree("shown"));
  const closeCard = async () => {
    await act(async () => {
      view.rerender(tree("gone"));
    });
  };
  const openCard = async () => {
    await act(async () => {
      view.rerender(tree("shown"));
    });
  };
  return { answers, view, live, closeCard, openCard };
};

const button = (name: string) => screen.getByRole("button", { name });
const submitButton = () => button(messages.chat.askUser.submit);

test("the card waits on the reader, by its questions, until it is answered", async () => {
  const { view } = mountCard();
  const card = screen.getByRole("group", {
    name: [
      messages.chat.tool["ask-user"],
      ...pause.questions.map(({ prompt }) => prompt),
    ].join(" "),
  });
  expect(card.dataset["awaitsReader"]).toBe(INTERRUPT_ID);
  expect(card.tabIndex).toBe(-1);

  const closeChat = giveFocusToQuestions({
    content: view.container,
    showsQuestion: () => true,
  });
  await act(async () => {});
  expect(document.activeElement).toBe(card);
  closeChat();

  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.chat.localRunQuestion.dismiss,
      }),
    );
  });
  expect(card.dataset["awaitsReader"]).toBeUndefined();
});

describe("local run question card", () => {
  test("shows each question with its options, its own-words field and a masked secret field", () => {
    const { view } = mountCard();
    for (const question of pause.questions) {
      expect(screen.getByText(question.header)).not.toBeNull();
      expect(screen.getByText(question.prompt)).not.toBeNull();
    }
    for (const label of ["Czech", "Slovak", "Lessor", "Lessee"]) {
      expect(button(label).getAttribute("aria-pressed")).toBe("false");
    }
    // Several may be picked only where the question says so.
    expect(
      screen.getAllByText(messages.chat.localRunQuestion.chooseSeveral),
    ).toHaveLength(1);
    // Own words are offered only where the agent takes them.
    expect(
      screen.getAllByRole("button", { name: messages.chat.askUser.custom }),
    ).toHaveLength(1);
    const secret = screen.getByLabelText(passphrase.prompt);
    expect(secret.getAttribute("type")).toBe("password");
    expect(view.container.querySelectorAll('input[type="text"]')).toHaveLength(
      0,
    );
  });

  test("describes each option under it before anything is picked", () => {
    mountCard();
    for (const { label, description } of governingLaw.options) {
      const { id } = screen.getByText(description);
      expect(id).not.toBe("");
      expect(button(label).getAttribute("aria-describedby")).toBe(id);
    }
    // Options without a description have nothing to point at.
    for (const { label } of signatories.options) {
      expect(button(label).getAttribute("aria-describedby")).toBeNull();
    }
  });

  test("offers Submit only once every question is answered as the agent accepts", () => {
    const { answers } = mountCard();
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.click(button("Czech"));
    fireEvent.click(button("Slovak"));
    expect(button("Czech").getAttribute("aria-pressed")).toBe("false");
    expect(button("Slovak").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("Lessor"));
    fireEvent.click(button("Lessee"));
    expect(isDisabledControl(submitButton())).toBe(true);
    fireEvent.change(screen.getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    expect(isDisabledControl(submitButton())).toBe(false);
    fireEvent.click(submitButton());
    expect(answers).toEqual([
      {
        interruptId: INTERRUPT_ID,
        answers: {
          law: ["Slovak"],
          parties: ["Lessor", "Lessee"],
          passphrase: ["open sesame"],
        },
      },
    ]);
  });

  test("sends own words in place of the options and never shows a secret back", () => {
    const { answers, view } = mountCard();
    fireEvent.click(button("Czech"));
    fireEvent.click(button(messages.chat.askUser.custom));
    fireEvent.change(screen.getByLabelText(signatories.prompt), {
      target: { value: "  Guarantor " },
    });
    fireEvent.change(screen.getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    fireEvent.click(submitButton());
    expect(answers.at(0)?.answers).toEqual({
      law: ["Czech"],
      parties: ["Guarantor"],
      passphrase: ["open sesame"],
    });
    // Sent: the answers show, the secret only as hidden, and nothing is
    // offered twice.
    expect(screen.getByText("Guarantor")).not.toBeNull();
    expect(
      screen.getByText(messages.chat.localRunQuestion.secretAnswer),
    ).not.toBeNull();
    expect(view.container.textContent).not.toContain("open sesame");
    expect(view.container.querySelector("input")).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.chat.askUser.submit }),
    ).toBeNull();
  });

  test("an answer that did not go out leaves the card usable, not on a spinner", async () => {
    mountCard("not_sent");
    fireEvent.click(button(messages.chat.localRunQuestion.dismiss));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", {
          name: messages.chat.localRunQuestion.dismiss,
        }) === null,
      ).toBe(false);
    });
  });

  test.each([
    { told: "not_sent", asksAgain: true },
    { told: "sent", asksAgain: false },
  ] as const)(
    "a member who left and came back waits for the answer on its way, told $told",
    async ({ asksAgain, told }) => {
      const delivery = Promise.withResolvers<ChatAnswerDelivery>();
      const { answers, closeCard, openCard } = mountCard(delivery.promise);
      const dismiss = () =>
        screen.queryByRole("button", {
          name: messages.chat.localRunQuestion.dismiss,
        });
      fireEvent.click(button(messages.chat.localRunQuestion.dismiss));
      await closeCard();
      await openCard();
      // One answer is on its way; nothing offers a second.
      expect(dismiss()).toBeNull();
      await act(async () => delivery.resolve(told));
      expect(dismiss() !== null).toBe(asksAgain);
      expect(answers).toHaveLength(1);
    },
  );

  test("a card whose question another answer closed shows no answer of its own", async () => {
    const { view } = mountCard("closed");
    fireEvent.click(button("Czech"));
    fireEvent.click(button(messages.chat.askUser.custom));
    fireEvent.change(screen.getByLabelText(signatories.prompt), {
      target: { value: "The guarantor signs too" },
    });
    fireEvent.change(screen.getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    await act(async () => {
      fireEvent.click(submitButton());
    });
    expect(view.container.textContent).toContain(governingLaw.prompt);
    expect(view.container.textContent).not.toContain("Czech");
    expect(view.container.textContent).not.toContain("The guarantor");
    expect(view.container.textContent).not.toContain(
      messages.chat.localRunQuestion.secretAnswer,
    );
  });

  test("shares only the options picked on it, never what is typed", async () => {
    const { view } = mountCard();
    fireEvent.click(button("Czech"));
    fireEvent.click(button(messages.chat.askUser.custom));
    fireEvent.change(screen.getByLabelText(signatories.prompt), {
      target: { value: "The guarantor signs too" },
    });
    fireEvent.change(screen.getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    expect(localRunCardPicks.read(pause.interruptId)).toEqual({
      [governingLaw.id]: ["Czech"],
    });
    await act(async () => {
      view.unmount();
    });
    expect(localRunCardPicks.read(pause.interruptId)).toBeUndefined();
  });

  test("own words left unsent go to the composer when the card closes; a secret's never do", async () => {
    useChatDraftStore.setState({ draftsByThreadKey: {} });
    const { view } = mountCard();
    fireEvent.click(button(messages.chat.askUser.custom));
    fireEvent.change(screen.getByLabelText(signatories.prompt), {
      target: { value: "The guarantor signs too" },
    });
    fireEvent.change(screen.getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    // The turn ended without the answer: the card goes.
    await act(async () => {
      view.unmount();
    });
    const draft = JSON.stringify(
      useChatDraftStore.getState().getDraft(DRAFT_KEY)?.doc ?? null,
    );
    expect(draft).toContain("The guarantor signs too");
    expect(draft).not.toContain("open sesame");
  });

  test.each([{ told: "not_sent" }, { told: "closed" }] as const)(
    "own words of an answer told $told after the card closed go to the composer",
    async ({ told }) => {
      useChatDraftStore.setState({ draftsByThreadKey: {} });
      const refused = Promise.withResolvers<ChatAnswerDelivery>();
      const { view } = mountCard(refused.promise);
      fireEvent.click(button("Czech"));
      fireEvent.click(button(messages.chat.askUser.custom));
      fireEvent.change(screen.getByLabelText(signatories.prompt), {
        target: { value: "The guarantor signs too" },
      });
      fireEvent.change(screen.getByLabelText(passphrase.prompt), {
        target: { value: "open sesame" },
      });
      fireEvent.click(submitButton());
      await act(async () => {
        view.unmount();
      });
      expect(useChatDraftStore.getState().getDraft(DRAFT_KEY)).toBeNull();
      await act(async () => {
        refused.resolve(told);
        await refused.promise;
      });
      const draft = JSON.stringify(
        useChatDraftStore.getState().getDraft(DRAFT_KEY)?.doc ?? null,
      );
      expect(draft).toContain("The guarantor signs too");
      expect(draft).not.toContain("open sesame");
    },
  );

  test("own words left unsent follow what the member just typed in the live composer", async () => {
    useChatDraftStore.setState({ draftsByThreadKey: {} });
    const { live, closeCard } = mountCard("sent", "live");
    await waitFor(() => {
      expect(live.current?.editor?.isInitialized).toBe(true);
    });
    const editor = live.current?.editor ?? panic("no live composer");
    fireEvent.click(button(messages.chat.askUser.custom));
    fireEvent.change(screen.getByLabelText(signatories.prompt), {
      target: { value: "The guarantor signs too" },
    });
    // Typed a moment ago: the stored draft has not caught up yet.
    act(() => {
      editor.chain().focus("end").insertContent("Also check clause 4. ").run();
    });
    await closeCard();
    // Its own paragraph, so it never runs into what was typed.
    expect(editor.getText()).toBe(
      "Also check clause 4. \n\nThe guarantor signs too",
    );
  });

  test("dismiss sends no answers", () => {
    const { answers } = mountCard();
    fireEvent.click(button(messages.chat.localRunQuestion.dismiss));
    expect(answers).toEqual([{ interruptId: INTERRUPT_ID, answers: null }]);
    expect(
      screen.queryByRole("button", {
        name: messages.chat.localRunQuestion.dismiss,
      }),
    ).toBeNull();
  });
});

// --- The thread page, while the run waits on the question beside its turn --

const API_ORIGIN = "http://localhost:3001";
const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
const THREAD_ID = "00000000-0000-7000-8000-0000000000b1";
const TURN_ID = "00000000-0000-7000-8000-0000000000b2";
const RUN_ID = "run-local-question";
const QUESTION_CALL_ID = "local:run-1:item_q";
const ANSWER_MESSAGE_ID = "00000000-0000-7000-8000-0000000000c2";
const STEER_PATH = `/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/steer`;
const ANSWER_PATH = `/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/requests/${INTERRUPT_ID}/answer`;

/** The question as the run asks it: a request beside its running turn. */
const questionRequest = (
  status: "pending" | "resolved" | "cancelled" = "pending",
): ChatLocalRunRequest => ({
  requestId: INTERRUPT_ID,
  toolCallId: QUESTION_CALL_ID,
  ask: {
    kind: "question",
    questions: [{ ...governingLaw, options: [...governingLaw.options] }],
  },
  status,
});

/** The thread as the API stores it while the run waits on its question:
 *  the answer's metadata holds the request, as the stream restated it. */
const askingPage = (request: ChatLocalRunRequest = questionRequest()) => ({
  activeTurnId: TURN_ID,
  lastActivityAt: "2026-01-01T00:00:11.000Z",
  olderCursor: null,
  messages: [
    {
      createdAt: "2026-01-01T00:00:10.000Z",
      edited: false,
      id: "00000000-0000-7000-8000-0000000000c1",
      metadata: {},
      parts: [{ type: "text", content: "Draft the lease" }],
      revision: 0,
      role: "user",
    },
    {
      createdAt: "2026-01-01T00:00:11.000Z",
      edited: false,
      id: ANSWER_MESSAGE_ID,
      metadata: {
        [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [request],
      },
      parts: [
        { type: "text", content: "One thing first." },
        {
          arguments: "{}",
          id: QUESTION_CALL_ID,
          input: {},
          name: "request_user_input",
          state: "input-complete",
          type: "tool-call",
        },
      ],
      revision: 0,
      role: "assistant",
    },
  ],
});

const EMPTY_PAGE = {
  activeTurnId: null,
  lastActivityAt: null,
  olderCursor: null,
  messages: [],
};

/** The thread once the question was answered on another device and its
 *  turn ended there: the request stored resolved, no turn running. */
const answeredElsewherePage = () => {
  const asking = askingPage();
  return {
    ...asking,
    activeTurnId: null,
    lastActivityAt: "2026-01-01T00:00:15.000Z",
    messages: asking.messages.map((message) =>
      message.id === ANSWER_MESSAGE_ID
        ? {
            ...message,
            metadata: {
              [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [
                questionRequest("resolved"),
              ],
            },
          }
        : message,
    ),
  };
};

const APPROVAL_REQUEST_ID = "00000000-0000-7000-8000-0000000000b9";
const APPROVAL_CALL_ID = "local:run-1:item_format";

/** A step the run asks the member to approve, beside its running turn. */
const APPROVAL_REQUEST = {
  requestId: APPROVAL_REQUEST_ID,
  toolCallId: APPROVAL_CALL_ID,
  status: "pending",
  ask: {
    kind: "approval",
    message: "Run the formatter over the draft",
    scope: {
      type: "known",
      paths: [],
      command: null,
      fields: [],
      grants: [],
      lasting: null,
    },
    reason: null,
    toolName: "command_execution",
    toolNamedBy: "harness",
    input: { command: "format draft.txt" },
    approvalKind: null,
    decisions: ["approve", "approve_for_session", "deny"],
  },
} as const satisfies ChatLocalRunRequest;

const approvalRequest = (
  status: "pending" | "resolved" = "pending",
): ChatLocalRunRequest =>
  status === "pending"
    ? APPROVAL_REQUEST
    : closedLocalRunRequest(APPROVAL_REQUEST, { status });

/** The thread while its run, which takes messages mid-turn, waits on the
 *  member's approval of a step. */
const approvingPage = () => {
  const asking = askingPage();
  return {
    ...asking,
    activeTurnSteering: "steerable" as const,
    messages: asking.messages.map((message) =>
      message.id === ANSWER_MESSAGE_ID
        ? {
            ...message,
            metadata: {
              [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [approvalRequest()],
            },
            parts: [{ type: "text", content: "One thing first." }],
          }
        : message,
    ),
  };
};

/** The run restating its approval request in `status`. */
const restatedApproval = (
  status: "pending" | "resolved",
): Record<string, unknown> => ({
  type: "TEXT_MESSAGE_START",
  messageId: ANSWER_MESSAGE_ID,
  role: "assistant",
  timestamp: 20,
  metadata: {
    [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [approvalRequest(status)],
  },
});

/** The joined run asks for the approval and goes on waiting for it. */
const approvingRun: ChatEvents = (runId) => [
  { type: "RUN_STARTED", runId, threadId: THREAD_ID, timestamp: 1 },
  {
    type: "TEXT_MESSAGE_START",
    messageId: ANSWER_MESSAGE_ID,
    role: "assistant",
    timestamp: 2,
  },
  {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: ANSWER_MESSAGE_ID,
    delta: "One thing first.",
    timestamp: 3,
  },
  { type: "TEXT_MESSAGE_END", messageId: ANSWER_MESSAGE_ID, timestamp: 4 },
  {
    type: "TOOL_CALL_START",
    toolCallId: APPROVAL_CALL_ID,
    toolCallName: "command_execution",
    toolName: "command_execution",
    timestamp: 5,
  },
  {
    type: "TOOL_CALL_ARGS",
    toolCallId: APPROVAL_CALL_ID,
    delta: '{"command":"format draft.txt"}',
    timestamp: 6,
  },
  {
    type: "TOOL_CALL_END",
    toolCallId: APPROVAL_CALL_ID,
    toolCallName: "command_execution",
    toolName: "command_execution",
    toolNamedBy: "harness",
    input: { command: "format draft.txt" },
    timestamp: 7,
  },
  restatedApproval("pending"),
];

type ThreadPage =
  | ReturnType<typeof askingPage>
  | ReturnType<typeof answeredElsewherePage>
  | ReturnType<typeof approvingPage>
  | typeof EMPTY_PAGE;

/** The events a chat request streams back, given the run id it names. */
type ChatEvents = (runId: unknown) => Record<string, unknown>[];

/** A run on the member's computer that asks its question and goes on
 *  waiting for it: the turn keeps running, its stream stays open. */
const askingRun: ChatEvents = (runId) => [
  { type: "RUN_STARTED", runId, threadId: THREAD_ID, timestamp: 1 },
  {
    type: "TEXT_MESSAGE_START",
    messageId: ANSWER_MESSAGE_ID,
    role: "assistant",
    timestamp: 2,
  },
  {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: ANSWER_MESSAGE_ID,
    delta: "One thing first.",
    timestamp: 3,
  },
  { type: "TEXT_MESSAGE_END", messageId: ANSWER_MESSAGE_ID, timestamp: 4 },
  {
    type: "TOOL_CALL_START",
    toolCallId: QUESTION_CALL_ID,
    toolCallName: "request_user_input",
    toolName: "request_user_input",
    timestamp: 5,
  },
  {
    type: "TOOL_CALL_ARGS",
    toolCallId: QUESTION_CALL_ID,
    delta: "{}",
    timestamp: 6,
  },
  {
    type: "TOOL_CALL_END",
    toolCallId: QUESTION_CALL_ID,
    toolCallName: "request_user_input",
    toolName: "request_user_input",
    toolNamedBy: "harness",
    input: {},
    timestamp: 7,
  },
  {
    type: "TEXT_MESSAGE_START",
    messageId: ANSWER_MESSAGE_ID,
    role: "assistant",
    timestamp: 8,
    metadata: { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [questionRequest()] },
  },
];

/** The run once the answer reached it: it restates the request resolved
 *  (cancelled, when the member dismissed it), and finishes. */
const answeredRun = (
  runId: unknown,
  status: "resolved" | "cancelled",
): Record<string, unknown>[] => [
  {
    type: "TEXT_MESSAGE_START",
    messageId: ANSWER_MESSAGE_ID,
    role: "assistant",
    timestamp: 9,
    metadata: {
      [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [questionRequest(status)],
    },
  },
  {
    type: "RUN_FINISHED",
    runId,
    threadId: THREAD_ID,
    finishReason: "stop",
    timestamp: 10,
  },
];

const serveThread = ({
  page: firstPage = askingPage(),
  joined = askingRun,
  held,
}: {
  page?: ThreadPage;
  /** What the joined turn's stream replays. */
  joined?: ChatEvents;
  /** Answers a request itself, or `null` to leave it to this server. */
  held?: (
    method: string,
    pathname: string,
    body: () => Promise<Record<string, unknown>>,
  ) => Promise<Response | null>;
} = {}) => {
  const encoder = new TextEncoder();
  /** The chat requests the page posted: a send, never a resume. */
  const posted: Record<string, unknown>[] = [];
  /** The answers to the run's request the page posted. */
  const answers: { path: string; body: unknown }[] = [];
  const unexpected: string[] = [];
  /** How often the page asked the server where the turn stands. */
  const turnReads: string[] = [];
  let page = firstPage;
  let revision = 1;
  /** The open stream of the run the page sent, and the run's id. */
  let running:
    | {
        controller: ReadableStreamDefaultController<Uint8Array>;
        runId: unknown;
      }
    | undefined;
  const write = (events: Record<string, unknown>[]) => {
    for (const event of events) {
      running?.controller.enqueue(
        encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
      );
    }
  };
  routeRequest = async (input, init) => {
    await Promise.resolve();
    const request = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? request?.method ?? "GET";
    const bodyOf = async (): Promise<Record<string, unknown>> => {
      const text =
        typeof init?.body === "string" ? init.body : await request?.text();
      const body: unknown = JSON.parse(text ?? "null");
      return typeof body === "object" && body !== null && !Array.isArray(body)
        ? Object.fromEntries(Object.entries(body))
        : panic("The page posted a request without a JSON body");
    };
    if (url.origin !== API_ORIGIN) {
      unexpected.push(`${method} ${url.href}`);
      return Response.json({}, { status: 404 });
    }
    const answered = await held?.(method, url.pathname, bodyOf);
    if (answered !== undefined && answered !== null) {
      return answered;
    }
    if (
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/messages`
    ) {
      return Response.json({
        ...page,
        attachedFiles: { fileCount: 0, files: [] },
        context: null,
        contextMatterIds: [],
        forkProvenance: { type: "none" },
        model: null,
        reasoningEffort: null,
        threadRevision: `revision-${String(revision)}`,
        activeSkill: null,
        access: { type: "owner", sharing: "private" },
        threadExists: page.messages.length > 0,
        usedAnonymization: false,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
        webSearchAvailable: false,
        webSearchEnabled: false,
      });
    }
    // A page loaded while the turn runs reads where it stands and joins its
    // stream, which replays the run from its start.
    if (
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/resume`
    ) {
      turnReads.push(url.pathname);
      return Response.json({ type: "running", turnId: TURN_ID, runId: RUN_ID });
    }
    if (
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/join`
    ) {
      turnReads.push(url.pathname);
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            running = { controller, runId: RUN_ID };
            write(joined(RUN_ID));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    if (method === "POST" && url.pathname === ANSWER_PATH) {
      const body = await bodyOf();
      answers.push({ path: url.pathname, body });
      // The run takes the answer and finishes.
      if (running !== undefined) {
        const dismissed =
          JSON.stringify(body) ===
          JSON.stringify({ answer: { type: "dismiss" } });
        write(answeredRun(running.runId, dismissed ? "cancelled" : "resolved"));
        running.controller.close();
        running = undefined;
      }
      return Response.json({ outcome: { type: "answered" } });
    }
    if (method === "POST" && url.pathname === "/v1/chat") {
      const body = await bodyOf();
      posted.push(body);
      const runId: unknown = Reflect.get(body, "runId");
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            running = { controller, runId };
            write(askingRun(runId));
          },
        }),
        {
          headers: {
            "content-type": "text/event-stream",
            [CHAT_RESPONSE_HEADER.turnId]: TURN_ID,
          },
        },
      );
    }
    // Nothing is queued in the chat.
    if (
      method === "GET" &&
      /^\/v1\/chat\/threads\/[^/]+\/queue$/u.test(url.pathname)
    ) {
      return Response.json({ hold: null, items: [] });
    }
    unexpected.push(`${method} ${url.pathname}`);
    return Response.json({ message: "Not served" }, { status: 404 });
  };
  return {
    posted,
    answers,
    unexpected,
    turnReads,
    /** The server stores a new state of the thread for the next read. */
    store: (next: ThreadPage) => {
      page = next;
      revision += 1;
    },
    /** The run's stream the page joined goes on with `events`. */
    send: write,
    /** The run's stream the page joined finishes, its question not
     *  answered on it. */
    endStream: () => {
      if (running !== undefined) {
        write([
          {
            type: "RUN_FINISHED",
            runId: running.runId,
            threadId: THREAD_ID,
            finishReason: "stop",
            timestamp: 9,
          },
        ]);
        running.controller.close();
      }
      running = undefined;
    },
  };
};

/** The question card the page shows for the run's request. */
const questionCard = async (container: HTMLElement): Promise<HTMLElement> =>
  await waitFor(() => {
    const card = container.querySelector(
      `[data-local-run-question="${INTERRUPT_ID}"]`,
    );
    return card instanceof HTMLElement
      ? card
      : panic("The question card is not shown");
  });

/** Settles once the page no longer asks the question: the run restated it
 *  closed. */
const questionClosed = async (container: HTMLElement) => {
  await waitFor(() => {
    if (
      container.querySelector(`[data-local-run-question="${INTERRUPT_ID}"]`)
    ) {
      panic("The question card is still shown");
    }
  });
};

const answerSent = async (server: ReturnType<typeof serveThread>) => {
  await waitFor(() => {
    if (server.answers.length === 0) {
      panic("The answer is not sent yet");
    }
  });
};

/** A page that sends the first message and shows the run's question. */
const openAskingRun = async () => {
  const server = serveThread({ page: EMPTY_PAGE });
  const live = await openChatThreadDomPage({
    organizationId: ORGANIZATION_ID,
    threadId: THREAD_ID,
  });
  let sent: Promise<unknown> | undefined;
  await act(async () => {
    sent = live.session().sendMessage(
      {
        content: "Draft the lease",
        id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c1"),
      },
      live.session().sendDestinationOf("send"),
    );
    await Promise.resolve();
  });
  const card = await questionCard(live.view.container);
  return {
    card,
    live,
    server,
    /** Settles once the run the page sent has finished. */
    finished: async () => {
      await sent;
    },
  };
};

describe("a local run's question beside its running turn", () => {
  test("shows the question again after a reload and answers its request", async () => {
    const server = serveThread();
    const { view } = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    const card = await questionCard(view.container);
    fireEvent.click(within(card).getByRole("button", { name: "Czech" }));
    fireEvent.click(
      within(card).getByRole("button", { name: messages.chat.askUser.submit }),
    );
    await answerSent(server);
    expect(server.answers).toEqual([
      {
        path: ANSWER_PATH,
        body: { answer: { type: "question", answers: { law: ["Czech"] } } },
      },
    ]);
    // The turn never paused: the page joined it, and nothing resumes it.
    expect(server.turnReads).toContain(
      `/v1/chat/threads/${THREAD_ID}/turns/${TURN_ID}/join`,
    );
    expect(server.posted).toEqual([]);
    // The run restated it resolved: the page asks no more.
    await questionClosed(view.container);
    expect(server.unexpected).toEqual([]);
  });

  test("shows the question as the run asks it, while the turn runs, and answers its request", async () => {
    const { card, finished, server } = await openAskingRun();
    fireEvent.click(within(card).getByRole("button", { name: "Slovak" }));
    fireEvent.click(
      within(card).getByRole("button", { name: messages.chat.askUser.submit }),
    );
    await answerSent(server);
    expect(server.answers).toEqual([
      {
        path: ANSWER_PATH,
        body: { answer: { type: "question", answers: { law: ["Slovak"] } } },
      },
    ]);
    await finished();
    // One send, the member's message; the answer went beside it.
    expect(server.posted).toHaveLength(1);
    expect(server.unexpected).toEqual([]);
  });

  test("keeps what the member picked when the thread is read again while the run waits", async () => {
    const { card, finished, live, server } = await openAskingRun();
    fireEvent.click(within(card).getByRole("button", { name: "Slovak" }));

    // A read of the thread lands after the pick, with the answer as the
    // server stored it.
    server.store(askingPage());
    await act(async () => {
      await invalidateChatThread({
        queryClient: live.queryClient,
        threadRef: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
      });
    });

    // The same card, not a fresh one: the pick is still on it.
    expect(await questionCard(live.view.container)).toBe(card);
    expect(
      within(card)
        .getByRole("button", { name: "Slovak" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    const submit = within(card).getByRole("button", {
      name: messages.chat.askUser.submit,
    });
    expect(isDisabledControl(submit)).toBe(false);
    // The running turn was not read from the server again.
    expect(server.turnReads).toEqual([]);
    fireEvent.click(submit);
    await answerSent(server);
    expect(server.answers.map(({ body }) => body)).toEqual([
      { answer: { type: "question", answers: { law: ["Slovak"] } } },
    ]);
    await finished();
    expect(server.unexpected).toEqual([]);
  });

  test("dismissing it sends a dismissal of its request", async () => {
    const server = serveThread();
    const { view } = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    const card = await questionCard(view.container);
    fireEvent.click(
      within(card).getByRole("button", {
        name: messages.chat.localRunQuestion.dismiss,
      }),
    );
    await answerSent(server);
    expect(server.answers).toEqual([
      { path: ANSWER_PATH, body: { answer: { type: "dismiss" } } },
    ]);
    expect(server.posted).toEqual([]);
    await questionClosed(view.container);
    expect(server.unexpected).toEqual([]);
  });

  // An answer is sent through the runtime the page shows when it is sent. A
  // thread read that shows the question answered elsewhere and its turn over
  // rebuilds the runtime the question was asked on; an answer the page
  // offered before that read goes to the rebuilt one, which asks nothing,
  // never to the turn the replaced one still names.
  test("an answer the page offered before the question was answered elsewhere is not sent", async () => {
    const server = serveThread();
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    await questionCard(live.view.container);
    // The joined stream ends with the question still open on the page.
    await act(async () => {
      server.endStream();
      await Promise.resolve();
    });
    await questionCard(live.view.container);
    // The answer as the page offered it then.
    const { answerLocalRunQuestion } = live.session();

    server.store(answeredElsewherePage());
    await act(async () => {
      await invalidateChatThread({
        queryClient: live.queryClient,
        threadRef: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
      });
    });
    await questionClosed(live.view.container);

    let delivery: unknown;
    await act(async () => {
      delivery = await answerLocalRunQuestion(INTERRUPT_ID, {
        law: ["Czech"],
      });
    });
    expect(delivery).toBe("not_sent");
    expect(server.answers).toEqual([]);
    expect(server.unexpected).toEqual([]);
  });

  // A message sent while the run waits on approvals declines them, then is
  // handed to the run. It is queued first; an approval answered elsewhere
  // while it is queued is not the run's to hear again, and the message goes
  // to the run at once rather than after the turn.
  test("a message sent over an approval answered elsewhere meanwhile goes to the run at once", async () => {
    const queueWrite = Promise.withResolvers<undefined>();
    const queued: unknown[] = [];
    const steers: unknown[] = [];
    const server = serveThread({
      page: approvingPage(),
      joined: approvingRun,
      held: async (method, pathname, body) => {
        if (method === "POST" && pathname.endsWith("/steer")) {
          steers.push(await body());
          return Response.json({ steer: { type: "queued" } });
        }
        if (
          method !== "POST" ||
          pathname !== `/v1/chat/threads/${THREAD_ID}/queue`
        ) {
          return null;
        }
        queued.push(await body());
        await queueWrite.promise;
        return Response.json({
          item: {
            attachmentCount: 0,
            createdAt: "2026-01-01T00:00:12.000Z",
            id: "00000000-0000-7000-8000-0000000000c9",
            position: 1,
            preview: "Use the short form",
            refusalCode: null,
            revision: 0,
            runTarget: null,
            senderUserId: "00000000-0000-7000-8000-00000000aaaa",
            sendMode: "raw-override",
          },
        });
      },
    });
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    // The page asks the member to approve the step.
    await within(live.view.container).findByRole("button", {
      name: messages.chat.approval.deny,
    });
    await act(async () => {
      detached(
        live.session().sendMessage(
          {
            content: "Use the short form",
            id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c8"),
          },
          live.session().sendDestinationOf("send"),
        ),
        "local-run-question-card.send",
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queued).toHaveLength(1);
    });

    // The approval is answered on another device while the message is
    // queued; the run restates it resolved.
    await act(async () => {
      server.send([restatedApproval("resolved")]);
      await Promise.resolve();
    });
    await act(async () => {
      queueWrite.resolve(undefined);
    });

    await waitFor(() => {
      expect(steers).toHaveLength(1);
    });
    // Nothing answers the step again.
    expect(server.answers).toEqual([]);
    expect(server.unexpected).toEqual([]);
  });

  // --- A message from the composer while the question waits ---

  type AskedQuestions = readonly ChatLocalRunQuestion[];
  const openLaw = { ...governingLaw, allowsFreeText: true } as const;

  /** The run asking `questions`, on a server that also keeps a queue. */
  const openAsking = async (
    questions: AskedQuestions,
    outcome?: Record<string, unknown> | "lost" | Promise<{ type: string }>,
    /** What the turn makes of a message handed to it mid-turn; without it
     *  the turn takes none. */
    steer?: "steered" | "refused",
  ) => {
    const request: ChatLocalRunRequest = {
      requestId: INTERRUPT_ID,
      toolCallId: QUESTION_CALL_ID,
      ask: {
        kind: "question",
        questions: questions.map((asked) => ({
          ...asked,
          options: [...asked.options],
        })),
      },
      status: "pending",
    };
    const metadata = { [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [request] };
    const queued: unknown[] = [];
    /** The answers and the steers, in the order they came. */
    const handed: unknown[] = [];
    const server = serveThread({
      page: {
        ...askingPage(request),
        ...(steer === undefined
          ? {}
          : { activeTurnSteering: "steerable" as const }),
      },
      joined: (runId) =>
        askingRun(runId).map((event) =>
          "metadata" in event ? { ...event, metadata } : event,
        ),
      held: async (method, pathname, body) => {
        if (method !== "POST") {
          return null;
        }
        if (pathname === ANSWER_PATH && outcome !== undefined) {
          handed.push(await body());
          if (outcome === "lost") {
            throw new TypeError("Failed to fetch");
          }
          return Response.json({ outcome: await outcome });
        }
        if (pathname === STEER_PATH && steer !== undefined) {
          const { inputId, ...message } = await body();
          handed.push(message);
          server.send([
            {
              type: "CUSTOM",
              name: CHAT_LOCAL_RUN_STEER_EVENT,
              value: { inputId, status: steer },
              timestamp: 9,
            },
          ]);
          return Response.json({ steer: { type: "queued" } });
        }
        if (pathname !== `/v1/chat/threads/${THREAD_ID}/queue`) {
          return null;
        }
        queued.push(await body());
        return Response.json({
          item: {
            attachmentCount: 0,
            createdAt: "2026-01-01T00:00:12.000Z",
            id: "00000000-0000-7000-8000-0000000000c9",
            position: 1,
            preview: "A message",
            refusalCode: null,
            revision: 0,
            runTarget: null,
            senderUserId: "00000000-0000-7000-8000-00000000aaaa",
            sendMode: "raw-override",
          },
        });
      },
    });
    const live = await openChatThreadDomPage({
      organizationId: ORGANIZATION_ID,
      threadId: THREAD_ID,
    });
    const card = await questionCard(live.view.container);
    const send = async (
      action: ChatMemberSendAction,
      content: string,
      destination?: ChatSendDestination,
    ) => {
      let sent: unknown;
      await act(async () => {
        sent = await live.session().sendMessage(
          {
            content,
            id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c8"),
          },
          destination ?? live.session().sendDestinationOf(action),
        );
      });
      return sent;
    };
    return { card, handed, live, queued, send, server };
  };

  test("a message answers the open question, with what is picked on its card", async () => {
    const { card, live, queued, send, server } = await openAsking([
      signatories,
    ]);
    expect(live.session().messageAnswers?.type).toBe("local-run");
    fireEvent.click(within(card).getByRole("button", { name: "Lessor" }));
    expect(await send("send", "<p>and a guarantor</p>")).toEqual({
      kind: "sent",
    });
    expect(server.answers.map(({ body }) => body)).toEqual([
      {
        answer: {
          type: "question",
          answers: { parties: ["Lessor", "and a guarantor"] },
        },
      },
    ]);
    // The answer only: no message of its own.
    expect(queued).toEqual([]);
    expect(server.posted).toEqual([]);
    expect(server.unexpected).toEqual([]);
  });

  test("a message that answers the question reads as sent only once the run took it", async () => {
    const taken = Promise.withResolvers<{ type: string }>();
    const { handed, live, send } = await openAsking([openLaw], taken.promise);
    const answerStatus = () =>
      live.session().questionAnswers.get(INTERRUPT_ID)?.status;
    const sent = send("send", "<p>Czech law</p>");
    await waitFor(() => {
      expect(handed).toHaveLength(1);
    });
    expect(answerStatus()).toBe("sending");
    taken.resolve({ type: "answered" });
    expect(await sent).toEqual({ kind: "sent" });
    await waitFor(() => {
      expect(answerStatus()).toBe("sent");
    });
  });

  const KEPT = messages.chat.replyKept;
  /** What the page tells the member from now on, once read. */
  const heardNotices = () => {
    const add = spyOn(stellaToast, "add").mockReturnValue("notice");
    return () => {
      const heard = add.mock.calls.map(([notice]) => notice);
      add.mockRestore();
      return heard;
    };
  };

  test("a message longer than an answer may be says so and stays with the member", async () => {
    const { queued, send, server } = await openAsking([openLaw]);
    const notices = heardNotices();
    const words = "a".repeat(DESKTOP_RUNNER_ANSWER_LIMITS.maxAnswerLength + 1);
    expect(await send("send", `<p>${words}</p>`)).toEqual({
      kind: "kept",
    });
    expect(notices()).toMatchObject([{ title: KEPT.tooLong }]);
    expect(queued).toEqual([]);
    expect(server.answers).toEqual([]);
  });

  test("a message too long to hand over says so, whatever it asks for", async () => {
    // Longer than a turn takes mid-turn, which once let it wait unanswered.
    const long = `<p>${"a".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH)}</p>`;
    // Short enough as sent, too long once each `*` reads as an escaped one.
    const escaped = `<p>${"*".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH / 2 + 1)}</p>`;
    for (const [questions, content] of [
      [[openLaw], long],
      [[openLaw, signatories], long],
      [[openLaw, signatories], escaped],
    ] satisfies [AskedQuestions, string][]) {
      const { handed, queued, send, server } = await openAsking(
        questions,
        { type: "answered" },
        "steered",
      );
      const notices = heardNotices();
      expect(await send("send", content)).toEqual({ kind: "kept" });
      expect(notices()).toMatchObject([{ title: KEPT.tooLong }]);
      expect(handed).toEqual([]);
      expect(queued).toEqual([]);
      expect(server.answers).toEqual([]);
      await act(async () => cleanup());
      __resetChatRequestStateForTests();
    }
  });

  test("an answer whose response is lost stays with the member and goes nowhere else", async () => {
    for (const questions of [
      [openLaw],
      [openLaw, signatories],
    ] satisfies AskedQuestions[]) {
      const { card, handed, live, queued, send } = await openAsking(
        questions,
        "lost",
        "steered",
      );
      fireEvent.click(within(card).getByRole("button", { name: "Czech" }));
      const notices = heardNotices();
      expect(await send("send", "<p>and a guarantor</p>")).toEqual({
        kind: "kept",
      });
      expect(notices()).toMatchObject([{ title: KEPT.answerUnconfirmed }]);
      expect(handed).toHaveLength(1);
      expect(queued).toEqual([]);
      // The card asks again: nothing says the run has an answer.
      expect(live.session().questionAnswers.get(INTERRUPT_ID)).toBeUndefined();
      await act(async () => cleanup());
      __resetChatRequestStateForTests();
    }
  });

  test("a card's answer whose response is lost says it may have arrived", async () => {
    const { card, handed } = await openAsking([governingLaw], "lost");
    const notices = heardNotices();
    fireEvent.click(within(card).getByRole("button", { name: "Czech" }));
    fireEvent.click(
      within(card).getByRole("button", { name: messages.chat.askUser.submit }),
    );
    await waitFor(() => {
      expect(handed).toHaveLength(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(notices()).toMatchObject([{ title: KEPT.answerUnconfirmed }]);
  });

  test("a message sent before the question opened waits behind it", async () => {
    const { queued, send, server } = await openAsking([openLaw], {
      type: "answered",
    });
    expect(
      await send("send", "<p>Then the annex</p>", THREAD_MESSAGE),
    ).toMatchObject({ kind: "sent" });
    expect(queued).toHaveLength(1);
    expect(server.answers).toEqual([]);
  });

  const PICKED_LAW = {
    answer: { type: "question", answers: { law: ["Czech"], parties: [] } },
  };
  const STEERED = {
    source: { type: "composer" },
    text: "<p>and a guarantor</p>",
  };

  test("a message to several questions follows the options picked, into the running turn", async () => {
    const { card, handed, live, queued, send, server } = await openAsking(
      [openLaw, signatories],
      { type: "answered" },
      "steered",
    );
    expect(live.session().messageAnswers?.type).toBe("local-run");
    fireEvent.click(within(card).getByRole("button", { name: "Czech" }));
    expect(await send("send", STEERED.text)).toEqual({ kind: "sent" });
    expect(handed).toEqual([PICKED_LAW, STEERED]);
    expect(queued).toEqual([]);
    expect(server.unexpected).toEqual([]);
  });

  test("a message to several questions stays with the member when either half is not taken", async () => {
    for (const { handed: expected, outcome, steer, told } of [
      {
        outcome: { type: "already_resolved" },
        steer: "steered",
        handed: [PICKED_LAW],
        told: [{ title: KEPT.questionClosed }],
      },
      {
        outcome: { type: "refused", reason: "run_full" },
        steer: "steered",
        handed: [PICKED_LAW],
        told: [{ title: KEPT.notSent }],
      },
      {
        outcome: { type: "refused", reason: "partial_answer_not_taken" },
        steer: "steered",
        handed: [PICKED_LAW],
        told: [{ title: KEPT.partialNotTaken }],
      },
      {
        outcome: { type: "answered" },
        steer: "refused",
        handed: [PICKED_LAW, STEERED],
        told: [
          {
            title: KEPT.messageRefused,
            description: messages.chat.steerRefused.notTaken,
          },
        ],
      },
    ] as const) {
      const { card, handed, queued, send } = await openAsking(
        [openLaw, signatories],
        outcome,
        steer,
      );
      fireEvent.click(within(card).getByRole("button", { name: "Czech" }));
      const notices = heardNotices();
      expect(await send("send", STEERED.text)).toEqual({ kind: "kept" });
      expect(notices()).toMatchObject([...told]);
      expect(handed).toEqual([...expected]);
      expect(queued).toEqual([]);
      await act(async () => cleanup());
      __resetChatRequestStateForTests();
    }
  });

  test("a message sent while a card asks for a secret stays in the box; the queue action still queues it", async () => {
    for (const steer of [undefined, "steered"] as const) {
      for (const questions of [
        [passphrase],
        [openLaw, passphrase],
      ] satisfies AskedQuestions[]) {
        const { handed, live, queued, send, server } = await openAsking(
          questions,
          undefined,
          steer,
        );
        const notices = heardNotices();
        expect(live.session().messageAnswers).toBeNull();
        expect(await send("send", "<p>open sesame</p>")).toEqual({
          kind: "kept",
        });
        // Also one with more than words.
        expect(
          await send("send", "<ul><li><p>open sesame</p></li></ul>"),
        ).toEqual({ kind: "kept" });
        expect(notices()).toMatchObject([
          { title: KEPT.secretInCard },
          { title: KEPT.secretInCard },
        ]);
        expect(queued).toEqual([]);
        expect(handed).toEqual([]);
        expect(server.answers).toEqual([]);
        await send("queue", "<p>Then the annex</p>");
        expect(queued).toHaveLength(1);
        await act(async () => cleanup());
        __resetChatRequestStateForTests();
      }
    }
  });

  test("the card shows what the message answered, not what was entered on it", async () => {
    const taken = Promise.withResolvers<{ type: string }>();
    const { card, handed, send } = await openAsking([openLaw], taken.promise);
    fireEvent.click(
      within(card).getByRole("button", { name: messages.chat.askUser.custom }),
    );
    fireEvent.change(within(card).getByLabelText(openLaw.prompt), {
      target: { value: "Typed on the card" },
    });
    const sent = send("send", "<p>The law of Austria</p>");
    await waitFor(() => {
      expect(handed).toHaveLength(1);
    });
    await waitFor(() => {
      expect(card.textContent).toContain("The law of Austria");
    });
    expect(card.textContent).not.toContain("Typed on the card");
    taken.resolve({ type: "answered" });
    expect(await sent).toEqual({ kind: "sent" });
  });

  test("the page holds a secret's answer only as answered", async () => {
    const taken = Promise.withResolvers<{ type: string }>();
    const { card, handed, live } = await openAsking(
      [passphrase],
      taken.promise,
    );
    fireEvent.change(within(card).getByLabelText(passphrase.prompt), {
      target: { value: "open sesame" },
    });
    fireEvent.click(
      within(card).getByRole("button", { name: messages.chat.askUser.submit }),
    );
    await waitFor(() => {
      expect(handed).toHaveLength(1);
    });
    const given = live.session().questionAnswers.get(INTERRUPT_ID)?.given;
    expect(given).toMatchObject({ type: "answers" });
    expect(JSON.stringify(given)).not.toContain("open sesame");
    expect(card.textContent).toContain(
      messages.chat.localRunQuestion.secretAnswer,
    );
    await act(async () => taken.resolve({ type: "answered" }));
  });

  test("a message never answers an options-only question, or several at once in a turn that takes none", async () => {
    for (const questions of [
      [governingLaw],
      [openLaw, signatories],
    ] satisfies AskedQuestions[]) {
      const { live, queued, send, server } = await openAsking(questions);
      expect(live.session().messageAnswers).toBeNull();
      expect(await send("send", "<p>open sesame</p>")).toMatchObject({
        kind: "sent",
      });
      expect(queued).toHaveLength(1);
      expect(server.answers).toEqual([]);
      await act(async () => cleanup());
      __resetChatRequestStateForTests();
    }
  });

  test("the queue action queues, and a message with more than words does too", async () => {
    const { queued, send, server } = await openAsking([openLaw]);
    await send("queue", "<p>Then the annex</p>");
    expect(queued).toHaveLength(1);
    await send("send", "<ul><li><p>Then the annex</p></li></ul>");
    expect(queued).toHaveLength(2);
    expect(server.answers).toEqual([]);
  });

  test("a message for a question that closed meanwhile stays with the member", async () => {
    for (const outcome of [
      { type: "already_resolved" },
      { type: "expired", expiry: "withdrawn" },
      { type: "cancelled" },
    ]) {
      const { queued, send } = await openAsking([openLaw], outcome);
      const notices = heardNotices();
      expect(await send("send", "<p>Czech law</p>")).toEqual({ kind: "kept" });
      expect(notices()).toMatchObject([{ title: KEPT.questionClosed }]);
      expect(queued).toEqual([]);
      await act(async () => cleanup());
      __resetChatRequestStateForTests();
    }
  });

  test("a message the run refused stays with the member", async () => {
    const { queued, send } = await openAsking([openLaw], {
      type: "refused",
      reason: "run_full",
    });
    const notices = heardNotices();
    expect(await send("send", "<p>Czech law</p>")).toEqual({
      kind: "kept",
    });
    expect(notices()).toMatchObject([{ title: KEPT.notSent }]);
    expect(queued).toEqual([]);
  });
});
