import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_STEER_TOOL } from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import {
  type PersistedChatMessage,
  projectCanonicalChatUIMessages,
} from "@/components/chat/chat-ui-tools";
import { toPersistedChatMessages } from "@/features/chat/chat-persisted-messages";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const state = createTestState({ file: import.meta.path, config: {} });
state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");
const { takeChatMessageRow } =
  await import("@/features/chat/chat-message-row-keys");

afterEach(async () => {
  await act(async () => cleanup());
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const REMOVE_CALL_ID = "call-remove";
const STEER_CALL_ID = "steer-annex";
const STEER_TEXT = "Also check the annex";
const harness = {
  [CHAT_TOOL_EXECUTOR_METADATA_KEY]: CHAT_TOOL_EXECUTOR.harness,
};

/** The member declined the run's request to remove the draft. */
const declinedRemoval = {
  requestId: "018f0000-0000-7000-8000-0000000000c1",
  toolCallId: REMOVE_CALL_ID,
  status: "resolved",
  decision: "deny",
  ask: { kind: "approval", approvalKind: "command" },
} as const satisfies ChatLocalRunRequest;

/**
 * A message as the API returns one. Its type names stella's own tools; a
 * coding agent's steps reach the chat as JSON and pass the same check.
 */
const storedMessageSchema = v.custom<PersistedChatMessage>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "parts" in value &&
    Array.isArray(value.parts),
);

/**
 * A finished turn on the member's computer as the thread stores it: the
 * declined command, the message the member sent over it, the answer. The
 * decision rides the answer's metadata, not the call.
 */
const STORED_ANSWER = v.parse(storedMessageSchema, {
  id: "answer-steered",
  role: "assistant",
  metadata: {
    [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [declinedRemoval],
    turnOutcome: { type: "completed" },
  },
  parts: [
    {
      type: "tool-call",
      id: REMOVE_CALL_ID,
      name: "command_execution",
      arguments: JSON.stringify({ command: "rm draft.md" }),
      input: { command: "rm draft.md" },
      metadata: harness,
      output: { status: "declined" },
      state: "error",
    },
    {
      type: "tool-call",
      id: STEER_CALL_ID,
      name: CHAT_LOCAL_RUN_STEER_TOOL,
      arguments: JSON.stringify({ text: STEER_TEXT }),
      input: { text: STEER_TEXT },
      metadata: harness,
      output: { status: "delivered" },
      state: "complete",
    },
    {
      type: "tool-result",
      toolCallId: STEER_CALL_ID,
      content: JSON.stringify({ status: "delivered" }),
      state: "complete",
    },
    {
      type: "tool-result",
      toolCallId: REMOVE_CALL_ID,
      content: JSON.stringify({ status: "declined" }),
      state: "error",
      error: "Tool execution failed",
    },
    { type: "text", content: "Left the draft and checked the annex." },
  ],
});

/** The same answer as the page draws it: the declined call is a card. */
const [DRAWN_ANSWER = panic("The answer draws")] = toPersistedChatMessages([
  STORED_ANSWER,
]);

const transcript = (answer: PersistedChatMessage) => (
  <ChatThreadTestRouter>
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ChatMattersContext
            value={{ createDocumentMattersView: { type: "empty" } }}
          >
            <ChatApprovalContext value={testChatApprovalContextValue}>
              <ChatEditorProvider>
                <ChatThreadMessages
                  threadAnonymization={{ status: "unknown" }}
                  activitySession={{
                    reportedUnknownActivityTypes: new Set<string>(),
                  }}
                  messages={projectCanonicalChatUIMessages([answer])}
                  onAskUserSubmit={() => {}}
                  onCreateDocumentResolve={() => {}}
                  onOpenCreatedDocument={() => {}}
                  streamdownComponents={{
                    a: ({ children, ...props }) => <a {...props}>{children}</a>,
                  }}
                />
              </ChatEditorProvider>
            </ChatApprovalContext>
          </ChatMattersContext>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  </ChatThreadTestRouter>
);

/** The disclosure of the run of steps that holds the member's message. */
const stepsTrigger = (view: ReturnType<typeof render>) => {
  const runs = view.container.querySelectorAll(
    '[data-slot="chat-step-list"] > [data-slot="collapsible"] > [data-slot="collapsible-trigger"]',
  );
  expect(runs).toHaveLength(1);
  return runs[0] ?? panic("The answer has a run of steps");
};

test("a run of steps the member opened stays open while the parts around it change", async () => {
  // Drawn, the declined call is a card of its own, outside the run.
  expect(DRAWN_ANSWER.parts[0]).toMatchObject({
    approval: { approved: false },
  });
  const view = render(transcript(DRAWN_ANSWER));
  const trigger = stepsTrigger(view);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  await act(async () => {
    fireEvent.click(trigger);
  });
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");

  // The declined call joins the run as a step, then leaves it for its card
  // again: the run's place in the answer moves twice, its steps stay.
  view.rerender(transcript(STORED_ANSWER));
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
  view.rerender(transcript(DRAWN_ANSWER));
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
  expect(view.getByText(STEER_TEXT)).toBeDefined();

  // Closing it is the member's choice too.
  await act(async () => {
    fireEvent.click(stepsTrigger(view));
  });
  view.rerender(transcript(STORED_ANSWER));
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("false");
});

test("a run of steps stays open when its answer takes a new id, also as the page's first message", async () => {
  const view = render(transcript(STORED_ANSWER));
  await act(async () => {
    fireEvent.click(stepsTrigger(view));
  });

  const messageId = "018f0000-0000-7000-8000-0000000000d1";
  takeChatMessageRow({ messageId, replacedId: STORED_ANSWER.id });
  view.rerender(transcript({ ...STORED_ANSWER, id: messageId }));
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
});

const REASONING = {
  type: "thinking",
  content: "The cap clause sits in the annex, so read that first.",
} satisfies PersistedChatMessage["parts"][number];

const READ_ANNEX = {
  type: "tool-call",
  id: "call-read-annex",
  name: "read_section",
  arguments: JSON.stringify({ section: "Annex 1" }),
  input: { section: "Annex 1" },
  state: "input-complete",
} satisfies PersistedChatMessage["parts"][number];

const answerOf = (
  parts: PersistedChatMessage["parts"],
): PersistedChatMessage => ({
  id: "answer-reasoning",
  role: "assistant",
  parts,
});

test("a run the member opened while it was reasoning stays open when its first call arrives", async () => {
  const view = render(transcript(answerOf([REASONING])));
  await act(async () => {
    fireEvent.click(stepsTrigger(view));
  });
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");

  view.rerender(transcript(answerOf([REASONING, READ_ANNEX])));
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
});

test("a run opened after an opening text stays open when its first call makes that text the run's intent", async () => {
  const intro = "I will read the annex.";
  const view = render(
    transcript(answerOf([{ type: "text", content: intro }, REASONING])),
  );
  // Before any call the text is the answer's own, outside the run.
  expect(
    view.getByText(intro).closest('[data-slot="chat-step-list"]'),
  ).toBeNull();
  await act(async () => {
    fireEvent.click(stepsTrigger(view));
  });
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");

  view.rerender(
    transcript(
      answerOf([{ type: "text", content: intro }, REASONING, READ_ANNEX]),
    ),
  );
  // The call makes the text the run's narrated intent: the run now starts
  // at it.
  expect(
    view.getByText(intro).closest('[data-slot="chat-step-list"]'),
  ).not.toBeNull();
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
});

test("the second of two runs a text parts stays open when a call makes that text their joint intent", async () => {
  const between = "Now the annex.";
  const later = {
    type: "thinking",
    content: "The annex lists the cap per claim.",
  } satisfies PersistedChatMessage["parts"][number];
  const view = render(
    transcript(
      answerOf([REASONING, { type: "text", content: between }, later]),
    ),
  );
  const runs = () =>
    view.container.querySelectorAll(
      '[data-slot="chat-step-list"] > [data-slot="collapsible"] > [data-slot="collapsible-trigger"]',
    );
  expect(runs()).toHaveLength(2);
  const second = runs()[1] ?? panic("The answer has a second run");
  expect(second.getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fireEvent.click(second);
  });
  expect(runs()[1]?.getAttribute("aria-expanded")).toBe("true");

  view.rerender(
    transcript(
      answerOf([
        REASONING,
        { type: "text", content: between },
        later,
        READ_ANNEX,
      ]),
    ),
  );
  // The text is now the intent of one run holding both.
  expect(stepsTrigger(view).getAttribute("aria-expanded")).toBe("true");
});
