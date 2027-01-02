import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import {
  GENERATED_VISUAL_MIME_TYPE,
  GENERATED_VISUAL_URI_PREFIX,
  generatedVisualPageSchema,
  generatedVisualPartSchema,
} from "@stll/api-contract/generated-visual";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { VISUAL_PREVIEW_TOOL_NAME } from "@stll/api-contract/visual-preview";
import { VISUAL_SHELL_NONCE_PARAMETER } from "@stll/api-contract/visual-sandbox";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import {
  type PersistedChatMessage,
  projectCanonicalChatUIMessages,
} from "@/components/chat/chat-ui-tools";

Object.assign(import.meta.env, {
  VITE_API_URL: "https://api.example.test",
});
GlobalRegistrator.register({
  url: "https://app.example.test/chat/thread",
  settings: {
    navigation: {
      disableChildFrameNavigation: true,
      disableFallbackToSetURL: true,
    },
  },
});

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    return await Promise.resolve(
      Response.json(
        url.includes("/visual")
          ? v.parse(generatedVisualPageSchema, {
              title: "View",
              html: "<p>View</p>",
              data: {},
              links: [],
              literalLinks: [],
            })
          : null,
      ),
    );
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, waitFor } =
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

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type Part = PersistedChatMessage["parts"][number];

const view = (index: number): Part =>
  v.parse(generatedVisualPartSchema, {
    type: "ui-resource",
    resource: {
      uri: `${GENERATED_VISUAL_URI_PREFIX}019a0000-0000-7000-8000-00000000000${index}`,
      mimeType: GENERATED_VISUAL_MIME_TYPE,
      text: "View",
    },
    toolCallId: `call-view-${index}`,
    toolName: VISUAL_PREVIEW_TOOL_NAME,
  });

const call = (id: string) =>
  ({
    arguments: JSON.stringify({ query: "court fees" }),
    id,
    input: { query: "court fees" },
    name: "web_search",
    type: "tool-call",
  }) as const;
const asked = (id: string): Part => ({
  ...call(id),
  approval: { id: engineApprovalId(id), needsApproval: true },
  state: "approval-requested",
});
const answered = (id: string): Part => ({
  ...call(id),
  approval: { approved: true, id: engineApprovalId(id), needsApproval: true },
  state: "approval-responded",
});

type Shown = { parts: Part[]; turn?: "running" | "ended" };

/** A thread whose one answer holds `views` views and the parts each step
 *  shows after them. */
const openThread = async (views: number, first: Shown) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const thread = ({ parts, turn = "ended" }: Shown) => (
    <ChatThreadTestRouter>
      <QueryClientProvider client={client}>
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
                    isGenerating={turn === "running"}
                    messages={projectCanonicalChatUIMessages([
                      {
                        id: "answer",
                        role: "assistant",
                        parts: [
                          ...Array.from({ length: views }, (_, index) =>
                            view(index + 1),
                          ),
                          ...parts,
                        ],
                      },
                    ])}
                    onAskUserSubmit={() => {}}
                    onCreateDocumentResolve={() => {}}
                    onOpenCreatedDocument={() => {}}
                    streamdownComponents={{
                      a: ({ children, ...props }) => (
                        <a {...props}>{children}</a>
                      ),
                    }}
                    threadRef={testChatApprovalContextValue.threadRef}
                  />
                </ChatEditorProvider>
              </ChatApprovalContext>
            </ChatMattersContext>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ChatThreadTestRouter>
  );
  const { container, rerender } = render(thread(first));
  const frames = () => [...container.querySelectorAll("iframe")];
  await waitFor(() => expect(frames().length).toBe(views));
  const post = (frame: HTMLIFrameElement, data: unknown) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin: "null",
        source: frame.contentWindow,
      }),
    );
  };
  for (const frame of frames()) {
    // No child frame loads here, so each gets the window its messages name.
    Object.defineProperty(frame, "contentWindow", {
      value: { postMessage: () => undefined },
    });
    const nonce = new URLSearchParams(new URL(frame.src).hash.slice(1)).get(
      VISUAL_SHELL_NONCE_PARAMETER,
    );
    act(() => post(frame, { kind: "shell-ready", nonce }));
  }
  const ask = (height: number, index = 0) => {
    const frame = frames()[index];
    if (frame === undefined) {
      throw new Error("No such view");
    }
    post(frame, { kind: "resize", height });
  };
  return {
    ask: (height: number, index?: number) => act(() => ask(height, index)),
    /** A height and a new state of the thread that reach the page together. */
    askWith: (height: number, next: Shown) =>
      act(() => {
        ask(height);
        rerender(thread(next));
      }),
    heights: () => frames().map((frame) => frame.style.height),
    show: (next: Shown) => act(() => rerender(thread(next))),
  };
};

test("a view's frame follows its height down while nothing waits", async () => {
  const thread = await openThread(1, { parts: [] });
  thread.ask(900);
  expect(thread.heights()).toEqual(["900px"]);
  thread.ask(400);
  expect(thread.heights()).toEqual(["400px"]);
});

test("a frame keeps its height while the chat waits for an answer", async () => {
  const thread = await openThread(1, { parts: [asked("one")] });
  thread.ask(900);
  thread.ask(400);
  expect(thread.heights()).toEqual(["900px"]);
  thread.ask(1100);
  expect(thread.heights()).toEqual(["1100px"]);
  thread.ask(500);
  expect(thread.heights()).toEqual(["1100px"]);
  thread.show({ parts: [] });
  expect(thread.heights()).toEqual(["500px"]);
});

test("a frame keeps its height from one question to the next", async () => {
  const thread = await openThread(1, { parts: [asked("one")] });
  thread.ask(900);
  thread.ask(400);
  const steps: Shown[] = [
    { parts: [answered("one")] },
    { parts: [answered("one")], turn: "running" },
    { parts: [], turn: "running" },
    { parts: [asked("two")], turn: "running" },
    { parts: [asked("two")] },
    { parts: [answered("two")] },
  ];
  for (const step of steps) {
    thread.show(step);
    expect(thread.heights()).toEqual(["900px"]);
  }
  thread.show({ parts: [] });
  expect(thread.heights()).toEqual(["400px"]);
});

test("every view of the thread keeps its own height", async () => {
  const thread = await openThread(2, { parts: [asked("one")] });
  thread.ask(900, 0);
  thread.ask(700, 1);
  thread.ask(400, 0);
  thread.ask(500, 1);
  expect(thread.heights()).toEqual(["900px", "700px"]);
  thread.show({ parts: [] });
  expect(thread.heights()).toEqual(["400px", "500px"]);
});

test("a question that comes with a smaller height finds the frame as it was", async () => {
  const thread = await openThread(1, { parts: [] });
  thread.ask(900);
  thread.askWith(400, { parts: [asked("one")] });
  expect(thread.heights()).toEqual(["900px"]);
  thread.show({ parts: [] });
  expect(thread.heights()).toEqual(["400px"]);
});
