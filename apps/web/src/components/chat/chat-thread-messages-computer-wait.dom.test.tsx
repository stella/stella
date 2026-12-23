import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, spyOn, test } from "bun:test";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  localRunQuestionResultContent,
} from "@stll/api-contract/chat-local-run-question";
import { CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY } from "@stll/api-contract/chat-local-run-request";
import type { ChatLocalRunComputerWait } from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () => await Promise.resolve(Response.json(null)),
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const question = {
  id: "question",
  parts: [{ type: "text", content: "Which leases end this year?" }],
  role: "user",
} satisfies ChatUIMessage;

// What the turn had shown when its computer went away.
const partialAnswer = {
  id: "answer",
  parts: [{ type: "text", content: "Lease " }],
  role: "assistant",
} satisfies ChatUIMessage;

const storedMessageSchema = v.custom<ChatUIMessage>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "parts" in value &&
    Array.isArray(value.parts),
);

const WAITING = messages.chat.localRun.waitingForComputer;
const PICKUP = messages.chat.localRun.waitingForPickup;
const AWAY = { status: "waiting" } as const satisfies ChatLocalRunComputerWait;

const renderTurn = async ({
  isGenerating,
  computerWait,
  turnMessages = [question, partialAnswer],
  turnSentAt = null,
}: {
  isGenerating: boolean;
  computerWait: ChatLocalRunComputerWait | null;
  turnMessages?: ChatUIMessage[];
  turnSentAt?: number | null;
}) => {
  render(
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
                    isGenerating={isGenerating}
                    messages={turnMessages}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    streamdownComponents={{
                      a: ({ children, ...props }) => (
                        <a {...props}>{children}</a>
                      ),
                    }}
                    computerWait={computerWait}
                    turnSentAt={turnSentAt}
                  />
                </ChatEditorProvider>
              </ChatApprovalContext>
            </ChatMattersContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>,
  );
  await act(async () => {
    await Promise.resolve();
  });
};

test("a running turn whose computer is away says so under its answer", async () => {
  await renderTurn({ isGenerating: true, computerWait: AWAY });
  const status = screen.getByText(WAITING).closest("[role='status']");
  expect(status).not.toBeNull();
  // The partial answer stays as it was; the wait follows it.
  expect(screen.getByText("Lease")).toBeTruthy();
  // One status line per turn: the wait takes the place of the live one.
  expect(document.querySelector("[data-turn-live-status]")).toBeNull();
});

test("a running turn whose computer is there shows no wait", async () => {
  await renderTurn({ isGenerating: true, computerWait: null });
  expect(screen.queryByText(WAITING)).toBeNull();
  expect(document.querySelector("[data-turn-live-status]")).not.toBeNull();
});

test("a settled turn never shows a wait left from its stream", async () => {
  await renderTurn({ isGenerating: false, computerWait: AWAY });
  expect(screen.queryByText(WAITING)).toBeNull();
});

test("a turn its computer has not picked up yet says so, with the time since it was sent", async () => {
  // Sent long before the render: the count is whole seconds since then.
  await renderTurn({
    isGenerating: true,
    computerWait: { status: "delivering", since: "2026-01-01T00:00:00.000Z" },
  });
  // The live region announces the wait only; the count beside it is shown
  // but hidden from assistive technology, which reads when it was sent.
  const status = screen.getByText(PICKUP).closest("[role='status']");
  expect(status?.textContent).toBe(PICKUP);
  const row = status?.parentElement;
  const count = row?.querySelector(":scope > [aria-hidden='true']");
  expect(count?.textContent).toMatch(/^\d[\d,]*s$/u);
  expect(
    screen
      .getByText((text) => text.startsWith("Sent at "))
      .closest("[role='status']"),
  ).toBeNull();
  expect(screen.queryByText(WAITING)).toBeNull();
  expect(document.querySelector("[data-turn-live-status]")).toBeNull();
});

const THINKING = messages.chat.thinking;
const liveStatus = () =>
  document.querySelector("[data-turn-live-status]")?.textContent ?? "";

/** Fake timers drive the status line's tick; `performance.now()` follows. */
const withFakeClock = async (
  run: (clock: {
    now: number;
    advance: (ms: number) => Promise<void>;
  }) => Promise<void>,
) => {
  jest.useFakeTimers();
  const clock = {
    now: 1_000_000,
    advance: async (ms: number) => {
      clock.now += ms;
      await act(async () => {
        jest.advanceTimersByTime(ms);
      });
    },
  };
  const performanceNow = spyOn(performance, "now").mockImplementation(
    () => clock.now,
  );
  try {
    await run(clock);
  } finally {
    performanceNow.mockRestore();
    restoreRealTimers();
  }
};

test("a turn on the computer that streams nothing for seconds still counts up from its send", async () => {
  await withFakeClock(async (clock) => {
    // Picked up and running, with no reasoning or answer streamed yet: no
    // assistant message, and no server timing to count from.
    await renderTurn({
      isGenerating: true,
      computerWait: null,
      turnMessages: [question],
      turnSentAt: clock.now,
    });
    // The clock stays out of the line for its first five seconds.
    expect(liveStatus()).toBe(THINKING);
    for (const second of [1, 2, 3, 4, 5, 6]) {
      await clock.advance(1000);
      expect(liveStatus()).toBe(
        second < 5 ? THINKING : `${THINKING}${second}s`,
      );
    }
  });
});

test("a long turn's clock turns from seconds to whole minutes", async () => {
  await withFakeClock(async (clock) => {
    await renderTurn({
      isGenerating: true,
      computerWait: null,
      turnMessages: [question],
      turnSentAt: clock.now - 58_000,
    });
    expect(liveStatus()).toBe(`${THINKING}58s`);
    await clock.advance(2000);
    expect(liveStatus()).toBe(`${THINKING}1 min`);
    await clock.advance(61_000);
    expect(liveStatus()).toBe(`${THINKING}2 min`);
  });
});

test("a turn shown only once its computer picked it up counts from the send, not from then", async () => {
  await withFakeClock(async (clock) => {
    // Sent 7s ago; the wait for pickup stood in for the status until now.
    await renderTurn({
      isGenerating: true,
      computerWait: null,
      turnMessages: [question],
      turnSentAt: clock.now - 7000,
    });
    expect(liveStatus()).toBe(`${THINKING}7s`);
    await clock.advance(2000);
    expect(liveStatus()).toBe(`${THINKING}9s`);
  });
});

test("a running turn this page joined counts from when it showed it until the server says more", async () => {
  await withFakeClock(async (clock) => {
    await renderTurn({
      isGenerating: true,
      computerWait: null,
      turnMessages: [question],
    });
    expect(liveStatus()).toBe(THINKING);
    await clock.advance(6000);
    expect(liveStatus()).toBe(`${THINKING}6s`);
  });
});

test("what the member answered a coding agent stays in the answer, while the turn runs and once stored", async () => {
  const callId = "local:run-1:item_ask";
  const law = {
    id: "law",
    header: "Governing law",
    prompt: "Which law governs the lease?",
    options: [{ label: "Czech", description: "" }],
    allowsFreeText: true,
    multiSelect: false,
    secret: false,
  };
  const key = { ...law, id: "key", prompt: "The archive key?", secret: true };
  // Stored parts reach the chat as JSON; their type names stella's own tools.
  const answered = v.parse(storedMessageSchema, {
    id: "answer",
    metadata: {
      [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [
        {
          requestId: "00000000-0000-7000-8000-0000000000a2",
          toolCallId: callId,
          status: "resolved",
          ask: { kind: "question", questions: [law, key] },
        },
      ],
    },
    parts: [
      { type: "text", content: "Two things first." },
      {
        type: "tool-call",
        id: callId,
        name: CHAT_LOCAL_RUN_QUESTION_TOOL,
        arguments: "{}",
        state: "complete",
        output: localRunQuestionResultContent([law, key], {
          law: ["Austrian law, in German"],
          key: ["open sesame"],
        }),
      },
      { type: "text", content: "Drafting now." },
    ],
    role: "assistant",
  });
  for (const isGenerating of [true, false]) {
    await renderTurn({
      isGenerating,
      computerWait: null,
      turnMessages: [question, answered],
    });
    // Beside the steps, not folded among them.
    expect(screen.getByText(law.prompt)).toBeTruthy();
    expect(screen.getByText("Austrian law, in German")).toBeTruthy();
    expect(
      screen.getByText(messages.chat.localRunQuestion.secretAnswer),
    ).toBeTruthy();
    // The text before it is not lost with the run it would introduce.
    expect(screen.getByText("Two things first.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("open sesame");
    await act(async () => cleanup());
  }
});
