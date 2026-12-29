import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act } = await import("react");
const { cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useIsFetching } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ChatThreadRecap } =
  await import("@/routes/_protected.chat/-components/chat-thread-recap");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");

const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const LOADING = messages.chat.recapLoading;
const queryClient = new QueryClient();

/** Shows, in the same render as the recap, whether a request is running. */
const RequestsRunning = () => <output>{`running: ${useIsFetching()}`}</output>;

beforeEach(() => {
  spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
});
afterEach(async () => {
  mock.restore();
  await act(async () => {
    cleanup();
    queryClient.clear();
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a recap refused at first shows as loading once, and appears when the second ask is answered", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const answers = [first.promise, second.promise];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => await (answers.shift() ?? Response.error()), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ChatThreadRecap
          activeOrganizationId="org-1"
          isGenerating={false}
          lastActivityAt="2020-01-01T00:00:00.000Z"
          lastMessageId="message-1"
          lastMessageRole="assistant"
          messageCount={2}
          threadRef={{ scope: "global", threadId: toChatThreadId(THREAD_ID) }}
        />
        <RequestsRunning />
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(LOADING)).toBeTruthy();

  first.resolve(
    Response.json(
      {
        code: "action_concurrency_busy",
        message: "Too many actions are running.",
        hint: "Wait for an action to finish.",
        retryable: true,
        retryAfterMs: 100,
      },
      { status: 429 },
    ),
  );
  await screen.findByText("running: 0");
  expect(screen.queryByText(LOADING)).toBeNull();
  await screen.findByText("running: 1");
  expect(screen.queryByText(LOADING)).toBeNull();

  second.resolve(Response.json({ recap: "Where we left off" }));
  expect(await screen.findByText("Where we left off")).toBeTruthy();
});
