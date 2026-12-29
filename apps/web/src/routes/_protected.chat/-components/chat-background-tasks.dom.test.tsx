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

import type { ChatBackgroundStopStatus } from "@stll/api-contract/chat-background-tasks";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ChatBackgroundTasks } =
  await import("@/routes/_protected.chat/-components/chat-background-tasks");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");

const THREAD_ID = "00000000-0000-4000-8000-000000000002";
const COUNT_PATH = `/v1/chat/threads/${THREAD_ID}/background-tasks`;

const STOP_PATH = `${COUNT_PATH}/stop`;

/** What the server answers for the chat's count, and what it was asked. */
const server: {
  count: number;
  stop: ChatBackgroundStopStatus;
  reads: number;
  stops: number;
} = { count: 0, stop: "available", reads: 0, stops: 0 };

const clients: InstanceType<typeof QueryClient>[] = [];
beforeEach(() => {
  server.count = 0;
  server.stop = "available";
  server.reads = 0;
  server.stops = 0;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const url = new URL(
          input instanceof Request ? input.url : input.toString(),
        );
        const answer = { count: server.count, stop: server.stop };
        switch (url.pathname) {
          case COUNT_PATH:
            server.reads += 1;
            return Response.json(answer);
          case STOP_PATH:
            server.stops += 1;
            server.stop = "stopping";
            return Response.json({ ...answer, stop: server.stop });
          default:
            return Response.json({});
        }
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
});
afterEach(async () => {
  mock.restore();
  await act(async () => {
    cleanup();
    for (const client of clients) {
      client.clear();
    }
    clients.length = 0;
  });
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** The chat's count line as the page renders it, between turns or not. */
const renderCount = (generationActive: boolean, stored = true) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(queryClient);
  const page = (isStored: boolean) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "org-1",
            email: "member@example.test",
            id: "user-1",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <ChatBackgroundTasks
            generationActive={generationActive}
            stored={isStored}
            threadId={THREAD_ID}
          />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(page(stored));
  return { ...view, markStored: () => view.rerender(page(true)) };
};

test("the count is read once the server stores the chat", async () => {
  server.count = 2;
  const view = renderCount(false, false);
  await act(async () => {
    await Promise.resolve();
  });
  expect(server.reads).toBe(0);

  view.markStored();
  expect(await screen.findByText("2 background tasks running")).toBeTruthy();
  expect(server.reads).toBe(1);
});

test("a chat shows what its agent left running on a computer, whatever the chat runs on now", async () => {
  server.count = 2;
  renderCount(false);
  expect(await screen.findByText("2 background tasks running")).toBeTruthy();
});

test("a running turn holds the work: nothing shows while it runs", async () => {
  server.count = 1;
  const view = renderCount(true);
  await waitFor(() => {
    expect(server.reads).toBe(1);
  });
  expect(view.queryByRole("status")).toBeNull();
});

test("a chat with nothing in the background shows nothing", async () => {
  const view = renderCount(false);
  await waitFor(() => {
    expect(server.reads).toBe(1);
  });
  expect(view.queryByRole("status")).toBeNull();
});

test("Stop asks once, and the count stays until the computer says the work ended", async () => {
  server.count = 2;
  renderCount(false);
  const button = await screen.findByRole("button", { name: "Stop" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText("Stopping 2 background tasks…")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  await waitFor(() => {
    expect(server.reads).toBe(2);
  });
  expect(server.stops).toBe(1);
  expect(screen.getByText("Stopping 2 background tasks…")).toBeTruthy();
});

test.each([
  {
    stop: "unavailable",
    text: "2 background tasks running",
    button: null,
  },
  {
    stop: "failed",
    text: "Couldn't stop 2 background tasks",
    button: "Try again",
  },
  {
    stop: "undelivered",
    text: "Your computer went offline before it confirmed the stop. 2 background tasks may still be running there.",
    button: null,
  },
] as const)(
  "a stop that is $stop says so, and offers only what can reach the computer",
  async ({ stop, text, button }) => {
    server.count = 2;
    server.stop = stop;
    renderCount(false);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button")?.textContent ?? null).toBe(button);
  },
);
