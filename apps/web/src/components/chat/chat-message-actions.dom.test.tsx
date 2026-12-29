import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "https://app.example.test" });
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const scanner = await import("@/lib/anonymize/anonymize-chat-worker-client");
const { act } = await import("react");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ChatApprovalContext } =
  await import("@/components/chat/chat-approval-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ChatMattersContext } =
  await import("@/components/chat/chat-matters-context");
// Resolve the lazy Markdown renderer before timing the first answer interaction.
await import("@/components/ai-elements/message-response");
const { ChatThreadMessages } =
  await import("@/components/chat/chat-thread-messages");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { skillsOptions } = await import("@/lib/knowledge/queries");
const { FormattingProvider } = await import("@/i18n/formatting-context");

const queryClients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const queryClient of queryClients) {
      queryClient.clear();
    }
    queryClients.length = 0;
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ANSWER = "The lease ends on 31 March.";

const answerMessage = {
  id: "00000000-0000-4000-8000-000000000001",
  role: "assistant",
  metadata: { turnTiming: { status: "finished", durationMs: 14_000 } },
  parts: [{ type: "text", content: ANSWER }],
} satisfies ChatUIMessage;

const threadWith = (
  queryClient: InstanceType<typeof QueryClient>,
  message: ChatUIMessage | ChatUIMessage[],
  isGenerating = false,
) => (
  <ChatThreadTestRouter>
    <QueryClientProvider client={queryClient}>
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
                  messages={Array.isArray(message) ? message : [message]}
                  onAskUserSubmit={() => {}}
                  onCreateDocumentResolve={() => {}}
                  onOpenCreatedDocument={() => {}}
                  onResend={() => {}}
                  streamdownComponents={{
                    a: ({ children, ...props }) => <a {...props}>{children}</a>,
                  }}
                  threadRef={{
                    scope: "global",
                    threadId: toSafeId<"chatThread">(
                      "00000000-0000-4000-8000-000000000002",
                    ),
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

const newQueryClient = () => {
  const queryClient = new QueryClient();
  queryClients.push(queryClient);
  return queryClient;
};

const renderAnswer = () => render(threadWith(newQueryClient(), answerMessage));

/** The items of the open popup with this slot, by their visible text. */
const popupItems = (slot: string) => {
  const popup = document.querySelector(`[data-slot="${slot}"]`);
  return popup === null
    ? []
    : Array.from(popup.querySelectorAll('[role="menuitem"]'), (item) =>
        item.textContent.trim(),
      );
};

test("right-clicking the answer opens what its … button opens, item by item", async () => {
  const view = renderAnswer();
  const body = await waitFor(() => view.getByText(ANSWER));

  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    button: 2,
    cancelable: true,
    clientX: 20,
    clientY: 20,
  });
  act(() => {
    body.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  await waitFor(() => {
    expect(popupItems("entity-actions-context-popup").length).toBeGreaterThan(
      0,
    );
  });
  expect(document.querySelector("[data-chat-turn-duration]")?.textContent).toBe(
    "Processing time: 14s",
  );
  const fromRightClick = popupItems("entity-actions-context-popup");

  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  });
  await waitFor(() => {
    expect(popupItems("entity-actions-context-popup")).toEqual([]);
  });

  const row = view.container.querySelector("[data-chat-answer-actions]");
  if (!(row instanceof HTMLElement)) {
    throw new TypeError("Expected the answer's action row");
  }
  fireEvent.click(
    within(row).getByRole("button", { name: messages.common.actions }),
  );
  await waitFor(() => {
    expect(popupItems("entity-actions-button-popup").length).toBeGreaterThan(0);
  });
  expect(document.querySelector("[data-chat-turn-duration]")?.textContent).toBe(
    "Processing time: 14s",
  );
  const fromButton = popupItems("entity-actions-button-popup");

  expect(fromButton).toEqual([
    messages.chat.forkFromHere,
    messages.chat.forkInSidePanel,
    messages.common.export.title,
  ]);
  expect(fromRightClick).toEqual(fromButton);
});

test("Shift + right-click on the answer keeps the native menu", async () => {
  const view = renderAnswer();
  const body = await waitFor(() => view.getByText(ANSWER));
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    button: 2,
    cancelable: true,
    shiftKey: true,
  });
  act(() => {
    body.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(false);
  await act(async () => {});
  expect(popupItems("entity-actions-context-popup")).toEqual([]);
});

test("right-clicking a gap between the answer's parts opens its actions", async () => {
  const view = renderAnswer();
  await waitFor(() => view.getByText(ANSWER));
  // A right-click in the gap between flex children lands on the answer box:
  // the message's own content box, directly inside the actions boundary.
  const message = view.container.querySelector("[data-chat-message-id]");
  const box = message?.querySelector(
    ':scope > [data-slot="entity-actions"] > div',
  );
  if (!(box instanceof HTMLElement)) {
    throw new TypeError("Expected the answer box directly inside its actions");
  }
  expect(box.children.length).toBeGreaterThan(1);
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    button: 2,
    cancelable: true,
    clientX: 20,
    clientY: 40,
  });
  act(() => {
    box.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
  await waitFor(() => {
    expect(popupItems("entity-actions-context-popup")).toEqual([
      messages.chat.forkFromHere,
      messages.chat.forkInSidePanel,
      messages.common.export.title,
    ]);
  });
});

const QUESTION_INPUT = {
  analysis: "The answer depends on the side the user represents.",
  questions: [{ question: "Which side?", reason: "It decides the draft." }],
};

const questionMessage = {
  id: "00000000-0000-4000-8000-000000000003",
  role: "assistant",
  parts: [
    {
      type: "tool-call",
      name: "ask-user",
      id: "ask",
      state: "input-complete",
      arguments: JSON.stringify(QUESTION_INPUT),
      input: QUESTION_INPUT,
    },
  ],
} satisfies ChatUIMessage;

test("an answer being typed survives the generation ending", async () => {
  const queryClient = newQueryClient();
  const view = render(threadWith(queryClient, questionMessage, true));
  const input = await waitFor(() =>
    view.getByPlaceholderText(messages.chat.askUser.placeholder),
  );
  fireEvent.change(input, { target: { value: "Buyer" } });

  // The answer becomes forkable here, which gives it its actions.
  view.rerender(threadWith(queryClient, questionMessage, false));

  const after = view.getByPlaceholderText(messages.chat.askUser.placeholder);
  expect(after).toBe(input);
  expect(after).toHaveProperty("value", "Buyer");
});

test("the answer keeps its wrapper when its actions arrive", async () => {
  const queryClient = newQueryClient();
  const view = render(threadWith(queryClient, answerMessage, true));
  await waitFor(() => view.getByText(ANSWER));
  const wrapper = view.container.querySelector('[data-slot="entity-actions"]');
  expect(wrapper).not.toBeNull();

  view.rerender(threadWith(queryClient, answerMessage, false));

  expect(
    view.container.querySelector('[data-slot="entity-actions"]') === wrapper,
  ).toBe(true);
});

test("a generating answer leaves right-click to the browser", async () => {
  const view = render(threadWith(newQueryClient(), answerMessage, true));
  const body = await waitFor(() => view.getByText(ANSWER));

  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    button: 2,
    cancelable: true,
  });
  act(() => {
    body.dispatchEvent(event);
  });

  expect(event.defaultPrevented).toBe(false);
});

const renderSkillTurns = (role: "member" | "intern" = "member") => {
  const client = newQueryClient();
  const user = {
    activeOrganizationId: testChatApprovalContextValue.activeOrganizationId,
    email: "member@example.test",
    id: "member",
    image: null,
    name: "Member",
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  };
  const skill = {
    id: "018f0000-0000-7000-8000-0000000000b1",
    name: "Lease review",
    slug: "lease-review",
    enabled: true,
    origin: "authored",
  };
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(
    [...skillsOptions(user.activeOrganizationId, user.id).queryKey],
    {
      pages: [{ builtIn: [], installed: [skill], nextCursor: null }],
      pageParams: [""],
    },
  );
  const view = render(
    <AuthenticatedUserProvider user={user}>
      {threadWith(client, [
        {
          id: "first",
          role: "user",
          parts: [
            {
              type: "text",
              content:
                "[Lease review](#stella-skill-ref=lease-review) When does it end?",
            },
          ],
        },
        answerMessage,
        {
          id: "next",
          role: "user",
          parts: [{ type: "text", content: "Who signed it?" }],
        },
        {
          ...answerMessage,
          id: "second",
          parts: [{ type: "text", content: "The tenant signed it." }],
        },
        {
          id: "last",
          role: "user",
          parts: [
            {
              type: "text",
              content:
                "[Checklist](#stella-skill-ref=unavailable) Check the dates.",
            },
          ],
        },
        {
          ...answerMessage,
          id: "third",
          parts: [{ type: "text", content: "The dates agree." }],
        },
      ])}
    </AuthenticatedUserProvider>,
  );
  return view;
};

test("only the answer in the turn with a visible skill chip offers a proposal", async () => {
  const view = renderSkillTurns();
  const action = await view.findByRole("button", {
    name: "Propose a change to Lease review",
  });
  const rows = view.container.querySelectorAll("[data-chat-answer-actions]");
  expect(rows).toHaveLength(3);
  expect(rows[0]?.contains(action)).toBe(true);
  expect(
    view.getAllByRole("button", { name: /Propose a change/u }),
  ).toHaveLength(1);
});

test("a viewer without proposal permission sees no skill action", async () => {
  const view = renderSkillTurns("intern");
  await view.findByText(ANSWER);
  expect(view.queryByRole("button", { name: /Propose a change/u })).toBeNull();
});

test("sending the checked wording makes one proposal request and no draft edits", async () => {
  const view = renderSkillTurns();
  const action = await view.findByRole("button", {
    name: "Propose a change to Lease review",
  });
  await act(async () => {
    fireEvent.click(action);
  });
  const note = await view.findByRole("textbox", {
    name: messages.skillHistory.summaryLabel,
  });
  const rule = view.getByRole("textbox", {
    name: messages.skillHistory.ruleToAppend,
  });
  const submit = view.getByRole("button", {
    name: messages.skillHistory.sendForReview,
  });
  const scan = spyOn(scanner, "anonymizeChatTextInWorker").mockImplementation(
    async ({ text }) => {
      const pairs = text.includes("Eva Nováková")
        ? [
            {
              original: "Eva Nováková",
              label: "person",
              placeholder: "[PERSON_1]",
            },
          ]
        : [];
      return {
        listed: [],
        pairs,
        redactedText: "",
        entityCount: pairs.length,
        redactionMap: new Map(),
      };
    },
  );
  const requests: unknown[] = [];
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (path.includes("/proposals")) {
          requests.push({
            method: request.method,
            path,
            body: request.body ? await request.json() : null,
          });
        }
        return Response.json({ id: "018f0000-0000-7000-8000-0000000000c1" });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    fireEvent.change(note, { target: { value: "Clarify the notice period" } });
    expect(rule).toHaveProperty("value", "Clarify the notice period");
    fireEvent.change(rule, { target: { value: "Notify Eva Nováková." } });
    await view.findByText(/Names found: Eva Nováková/u);
    fireEvent.change(rule, {
      target: { value: "Count from receipt of notice." },
    });
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    await view.findByText(messages.skillHistory.noNames);
    expect(requests).toEqual([]);
    await act(async () => {
      fireEvent.click(submit);
    });
    await waitFor(() => expect(note.isConnected).toBe(false));
    expect(requests).toEqual([
      {
        method: "POST",
        path: "/v1/skills/018f0000-0000-7000-8000-0000000000b1/proposals",
        body: {
          summary: "Clarify the notice period",
          submitRule: "Count from receipt of notice.",
        },
      },
    ]);
  } finally {
    boundary.mockRestore();
    scan.mockRestore();
  }
});
