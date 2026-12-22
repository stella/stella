import { StrictMode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  CHAT_CONSULT_ACTIVITY_TYPE,
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  type ChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import { UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE } from "@stll/api-contract/chat-unsupported-part";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import type { ChatActivitySession } from "@/features/chat/chat-runtime";
import type { Analytics } from "@/lib/analytics/types";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });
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
const { default: messages } = await import("@/i18n/langs/cs.json");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { ChatMattersContext } = await import("./chat-matters-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatThreadMessages } = await import("./chat-thread-messages");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ClientTelemetryError } = await import("@/lib/errors/telemetry");

afterEach(cleanup);
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const activityMessage = (activityType: string) =>
  ({
    id: "activity-message",
    role: "activity",
    parts: [
      {
        type: "activity",
        activityType,
        content: { secret: "private-payload" },
      },
    ],
  }) satisfies ChatUIMessage;

type ActivityViewOptions = {
  transcript: ChatUIMessage[];
  analytics: Analytics;
  activitySession: ChatActivitySession;
  stickyUserMessages?: boolean;
};

const activityView = ({
  transcript,
  analytics,
  activitySession,
  stickyUserMessages = false,
}: ActivityViewOptions) => (
  <StrictMode>
    <ChatThreadTestRouter>
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="cs" messages={messages} timeZone="UTC">
          <FormattingProvider locale="cs" timeZone="UTC">
            <AnalyticsContext value={analytics}>
              <ChatMattersContext
                value={{ createDocumentMattersView: { type: "empty" } }}
              >
                <ChatApprovalContext value={testChatApprovalContextValue}>
                  <ChatEditorProvider>
                    <ChatThreadMessages
                      threadAnonymization={{ status: "unknown" }}
                      activitySession={activitySession}
                      messages={transcript}
                      onAskUserSubmit={() => {}}
                      onCreateDocumentResolve={() => {}}
                      onOpenCreatedDocument={() => {}}
                      stickyUserMessages={stickyUserMessages}
                      streamdownComponents={{
                        a: ({ children, ...props }) => (
                          <a {...props}>{children}</a>
                        ),
                      }}
                    />
                  </ChatEditorProvider>
                </ChatApprovalContext>
              </ChatMattersContext>
            </AnalyticsContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>
  </StrictMode>
);

test("unknown chat activities report once per type across remounts without rendering or reporting private payloads", () => {
  const errors: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => errors.push(error),
  };
  const activitySession = { reportedUnknownActivityTypes: new Set<string>() };
  const message = activityMessage("private-activity-type");
  const view = render(
    activityView({ transcript: [message], analytics, activitySession }),
  );
  view.rerender(
    activityView({
      transcript: [structuredClone(message)],
      analytics,
      activitySession,
    }),
  );

  expect(
    errors,
    JSON.stringify({ oracle: "chat.client.no-errors" }),
  ).toHaveLength(1);
  expect(errors.at(0)).toBeInstanceOf(ClientTelemetryError);
  expect(errors.at(0)).toMatchObject({
    area: "chat-unknown-activity",
    message: "A chat activity has no registered renderer",
  });
  expect(JSON.stringify(errors)).not.toContain("private-activity-type");
  expect(JSON.stringify(errors)).not.toContain("private-payload");
  expect(view.container.querySelector("figure")).toBeNull();
  expect(view.container.textContent).not.toContain("private-activity-type");
  expect(view.container.textContent).not.toContain("private-payload");

  view.unmount();
  const remounted = render(
    activityView({
      transcript: [structuredClone(message)],
      analytics,
      activitySession,
    }),
  );
  expect(errors).toHaveLength(1);

  remounted.rerender(
    activityView({
      transcript: [activityMessage("another-private-type")],
      analytics,
      activitySession,
    }),
  );
  expect(errors).toHaveLength(2);
  expect(JSON.stringify(errors)).not.toContain("another-private-type");

  remounted.rerender(
    activityView({
      transcript: [structuredClone(message)],
      analytics,
      activitySession,
    }),
  );
  expect(errors).toHaveLength(2);
});

test("a new chat session reports an unknown activity again with the same analytics owner", () => {
  const errors: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => errors.push(error),
  };
  const firstActivitySession = {
    reportedUnknownActivityTypes: new Set<string>(),
  };
  const secondActivitySession = {
    reportedUnknownActivityTypes: new Set<string>(),
  };
  const message = activityMessage("session-scoped-private-type");
  const firstSession = render(
    activityView({
      transcript: [message],
      analytics,
      activitySession: firstActivitySession,
    }),
  );
  expect(errors).toHaveLength(1);
  firstSession.unmount();

  const secondSession = render(
    activityView({
      transcript: [message],
      analytics,
      activitySession: secondActivitySession,
    }),
  );
  secondSession.rerender(
    activityView({
      transcript: [structuredClone(message)],
      analytics,
      activitySession: secondActivitySession,
    }),
  );
  expect(errors).toHaveLength(2);
});

test("review activities use the dedicated translated chat label without telemetry", () => {
  const errors: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => errors.push(error),
  };
  const view = render(
    activityView({
      transcript: [activityMessage("review")],
      analytics,
      activitySession: { reportedUnknownActivityTypes: new Set<string>() },
    }),
  );
  expect(view.getByText(messages.chat.activity.review)).toBeDefined();
  expect(view.container.textContent).not.toContain("private-payload");
  expect(errors).toEqual([]);
});

test("a part only a newer release can read shows a neutral row in its place, never its content", () => {
  const errors: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => errors.push(error),
  };
  const message = {
    id: "answer-from-newer-release",
    role: "assistant",
    parts: [
      { type: "text", content: "The NDA is mutual." },
      {
        type: "activity",
        activityType: UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE,
        content: { part: { type: "citation", quote: "private-payload" } },
      },
    ],
  } satisfies ChatUIMessage;
  const view = render(
    activityView({
      transcript: [message],
      analytics,
      activitySession: { reportedUnknownActivityTypes: new Set<string>() },
    }),
  );
  expect(view.getByText(messages.chat.activity.newerVersion)).toBeDefined();
  expect(view.container.textContent).toContain("The NDA is mutual.");
  expect(view.container.textContent).not.toContain("private-payload");
  expect(view.container.textContent).not.toContain("citation");
  expect(errors).toEqual([]);
});

const CONSULT_CONTENT = {
  version: 1,
  status: CHAT_CONSULT_STATUS.completed,
  synthesizer: {
    kind: "cloud",
    provider: "google",
    requestedModelId: "synthesizer-model",
  },
  workers: [
    {
      id: "worker-1",
      target: { kind: "cloud", provider: "google", modelId: "first-model" },
      status: CHAT_CONSULT_WORKER_STATUS.done,
      actualModelId: "first-model",
      answer: "First worker answer.",
    },
    {
      id: "worker-2",
      target: { kind: "cloud", provider: "google", modelId: "second-model" },
      status: CHAT_CONSULT_WORKER_STATUS.error,
      errorCode: CHAT_CONSULT_ERROR_CODE.emptyResponse,
      message: "Second worker failed.",
    },
  ],
} satisfies ChatConsultActivityContent;

test.each([{ stickyUserMessages: false }, { stickyUserMessages: true }])(
  "opened consult rows stay open when the stored answer replaces the streamed card: %o",
  async ({ stickyUserMessages }) => {
    const consultPart = {
      type: "activity",
      activityType: CHAT_CONSULT_ACTIVITY_TYPE,
      content: CONSULT_CONTENT,
    } as const;
    const question = {
      id: "question",
      role: "user",
      parts: [{ type: "text", content: "Compare the two drafts." }],
    } satisfies ChatUIMessage;
    const text = { type: "text", content: "Combined answer." } as const;
    const viewOf = (transcript: ChatUIMessage[]) =>
      activityView({
        transcript,
        analytics: noopAnalytics,
        activitySession: { reportedUnknownActivityTypes: new Set<string>() },
        stickyUserMessages,
      });

    const view = render(
      viewOf([
        question,
        { id: "consult-run", role: "activity", parts: [consultPart] },
        { id: "answer", role: "assistant", parts: [text] },
      ]),
    );
    expect(view.queryByText("First worker answer.")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /first-model/u }));
    const pending = view.getByRole("button", { name: /second-model/u });
    await act(async () => {
      await import("@/components/ai-elements/message-response");
      pending.focus();
    });
    fireEvent.pointerDown(pending);
    expect(view.getByText("First worker answer.")).toBeDefined();

    view.rerender(
      viewOf([
        question,
        {
          id: "answer",
          role: "assistant",
          parts: [structuredClone(consultPart), text],
        },
      ]),
    );
    expect(view.getByText("First worker answer.")).toBeDefined();
    // A native click needs the same target at press and release.
    expect(
      view.getByRole("button", { name: /second-model/u }) === pending,
    ).toBe(true);
    expect(document.activeElement === pending).toBe(true);
    expect(
      pending
        .closest("[data-chat-message-id]")
        ?.matches('[data-chat-message-id="answer"]'),
    ).toBe(true);
    fireEvent.pointerUp(pending);
    fireEvent.click(pending);
    expect(view.getByText("Second worker failed.")).toBeDefined();

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /first-model/u }));
    });
    expect(
      view
        .getByRole("button", { name: /first-model/u })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(view.getByText("Second worker failed.")).toBeDefined();
  },
);
