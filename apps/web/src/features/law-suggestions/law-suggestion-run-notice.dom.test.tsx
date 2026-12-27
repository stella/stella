import { Suspense } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  expect,
  jest,
  setSystemTime,
  test,
} from "bun:test";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import { walkEagerGraph } from "@/eager-route-graph.logic";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import { lawSuggestionsApi, MEMBER } from "./law-suggestions-api.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
const idleFetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
// Auth initializes during imports; each test owns the network after that.
globalThis.fetch = idleFetch;

const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { lawSuggestionComputerRefresh } =
  await import("./law-suggestion-computer-query");
const { LawSuggestionRunNotice } = await import("./law-suggestion-run-notice");

const { running } = messages.lawSuggestionsOnComputer;
const { acceptFailed } = messages.chat.answerEdit;
const CALLER = {
  userId: MEMBER.id,
  organizationId: MEMBER.activeOrganizationId,
};

afterEach(() => {
  restoreRealTimers();
  setSystemTime();
  cleanup();
  globalThis.fetch = idleFetch;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const OPENED = new Date("2026-06-01T10:00:00Z");
const LATER = new Date("2026-06-01T10:00:01Z");
/** On the page while a part of the notice still loads. */
const WAITING = "waiting";

const mount = (options: Parameters<typeof lawSuggestionsApi>[0]) => {
  setSystemTime(OPENED);
  const api = lawSuggestionsApi(options);
  globalThis.fetch = api.fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const availability = aiAvailabilityOptions(CALLER);
  /** Opens a page over what the tab has read so far. */
  const openPage = () =>
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AuthenticatedUserProvider user={MEMBER}>
            <ToastProvider closeLabel={messages.common.close}>
              <Suspense fallback={WAITING}>
                <LawSuggestionRunNotice />
              </Suspense>
            </ToastProvider>
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  const page = openPage();
  /** What the user stream does once it says that the state changed. */
  const announce = async () => {
    await act(async () => {
      lawSuggestionComputerRefresh({
        queryClient: client,
        ...CALLER,
      }).prepare();
      await Promise.resolve();
    });
  };
  /** The page has read what every page reads, and nothing is on its way. */
  const settled = async () =>
    await waitFor(() => {
      expect(client.getQueryData(availability.queryKey)).toBeDefined();
      expect(client.isFetching()).toBe(0);
    });
  /** Reads it again, later than all that was read before. */
  const readAvailability = async () => {
    setSystemTime(LATER);
    await act(async () => {
      await client.query({ ...availability, staleTime: 0 });
    });
    await settled();
  };
  return {
    ...api,
    announce,
    client,
    openPage,
    page,
    readAvailability,
    settled,
  };
};

const AGREED = { answer: "agreed", revision: "stored" } as const;
const RUNNING = { ...AGREED, running: "running" } as const;
const stop = async () =>
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.chat.stopResponse }),
  );
const noticeGone = async () =>
  await waitFor(() => expect(screen.queryByText(running) === null).toBe(true));

test.each([
  {
    name: "whose organization has suggestions off",
    state: { ...AGREED, organization: "off" as const },
  },
  {
    name: "without agents on their computer",
    state: { ...AGREED, agentsOnComputer: "off" as const },
  },
  {
    name: "whose organization keeps AI off computers",
    state: { ...AGREED, agentsOnComputer: "organization_off" as const },
  },
  { name: "who was never asked", state: {} },
  { name: "whose computer writes nothing now", state: AGREED },
])("a page asks for nothing more for a member $name", async ({ state }) => {
  const { server, settled } = mount({ state });
  await settled();
  expect(server.answerReads).toBe(0);
});

// React holds the inspector's first requests back for 300 ms after a part that
// loads on its own appeared, so the shell brings the notice with it.
test("the shell of a member whose computer writes nothing waits for no part of the notice", async () => {
  const root = nodePath.resolve(import.meta.dir, "../..");
  const { visited } = walkEagerGraph({
    root,
    entry: "routes/-protected-app.tsx",
    forbidden: [],
  });
  expect([...visited].map((file) => repoRelativePath(root, file))).toContain(
    "features/law-suggestions/law-suggestion-run-notice.tsx",
  );

  const { settled } = mount({ state: AGREED });
  expect(screen.queryByText(WAITING)).toBeNull();
  await settled();
  expect(screen.queryByText(WAITING)).toBeNull();
});

test("the notice comes with a suggestion and goes when it ends", async () => {
  const { announce, server, settled } = mount({ state: AGREED });
  await settled();

  server.state = { ...server.state, running: "running" };
  await announce();
  await screen.findByText(running);

  server.state = { ...server.state, running: "idle" };
  await announce();
  await noticeGone();
  expect(server.answerReads).toBe(2);
});

test("a page opened while a suggestion runs shows it, after one read", async () => {
  const { server, settled } = mount({ state: RUNNING });
  await screen.findByText(running);
  await settled();
  expect(server.answerReads).toBe(1);
});

test("an API that does not say what runs shows it from the next event", async () => {
  const { announce, server, settled } = mount({
    availabilityRun: "missing",
    state: RUNNING,
  });
  await settled();
  expect(server.answerReads).toBe(0);
  expect(screen.queryByText(running)).toBeNull();

  await announce();
  await screen.findByText(running);
});

test("what was read of AI while it ran brings no ended suggestion back", async () => {
  const { announce, client, openPage, page, server, settled } = mount({
    state: RUNNING,
  });
  await screen.findByText(running);
  server.state = { ...server.state, running: "idle" };
  await announce();
  await noticeGone();
  const { answerReads } = server;

  page.unmount();
  openPage();
  await settled();
  // The older answer is still what the page knows of AI.
  expect(
    client.getQueryData(aiAvailabilityOptions(CALLER).queryKey)
      ?.lawSuggestionRun,
  ).toBe("running");
  expect(screen.queryByText(running)).toBeNull();
  expect(server.answerReads).toBe(answerReads);
});

test("a suggestion whose event was lost is shown once AI availability says it", async () => {
  const { announce, readAvailability, server, settled } = mount({
    state: AGREED,
  });
  await settled();
  await announce();
  await settled();
  expect(server.answerReads).toBe(1);

  server.state = { ...server.state, running: "running" };
  await readAvailability();
  await screen.findByText(running);
});

test("the notice of a suggestion whose end was lost goes once AI availability says none runs", async () => {
  const { readAvailability, server } = mount({ state: RUNNING });
  await screen.findByText(running);
  server.state = { ...server.state, running: "idle" };
  await readAvailability();
  await noticeGone();
  expect(server.answerReads).toBe(2);
});

test("AI availability that says what the notice shows causes no other read", async () => {
  const { readAvailability, server } = mount({ state: RUNNING });
  await screen.findByText(running);
  await readAvailability();
  expect(screen.queryByText(running)).not.toBeNull();
  expect(server.answerReads).toBe(1);
});

test("a suggestion that runs while the computer stops taking work is followed to its end", async () => {
  const { announce, readAvailability, server } = mount({ state: RUNNING });
  await screen.findByText(running);
  server.state = { ...server.state, agentsOnComputer: "organization_off" };
  await readAvailability();
  expect(screen.queryByText(running)).not.toBeNull();

  server.state = { ...server.state, running: "idle" };
  await announce();
  await noticeGone();
});

test("Stop ends the suggestion and the notice, and the agreement stays", async () => {
  const { server } = mount({ state: RUNNING });
  await screen.findByText(running);
  await stop();
  await noticeGone();
  expect(server.writes).toEqual([{ type: "stop" }]);
  expect(server.state).toMatchObject({ answer: "agreed", running: "idle" });
});

test("a stop that failed can be tried again", async () => {
  const { fetch, server } = mount({ state: RUNNING });
  await screen.findByText(running);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      new Request(input, init).method === "POST"
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : await fetch(input, init),
    { preconnect: () => undefined },
  );
  await stop();
  await screen.findByText(acceptFailed);

  globalThis.fetch = fetch;
  await stop();
  await waitFor(() => expect(server.writes).toEqual([{ type: "stop" }]));
  await noticeGone();
});

test("a stop whose answer was lost, but which the server stored, is no failure", async () => {
  const { client, fetch, server } = mount({ state: RUNNING });
  await screen.findByText(running);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const answer = await fetch(request);
      return request.method === "POST"
        ? await Promise.reject(new TypeError("Failed to fetch"))
        : answer;
    },
    { preconnect: () => undefined },
  );

  await stop();
  await noticeGone();
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(server.writes).toEqual([{ type: "stop" }]);
  expect(screen.queryByText(acceptFailed) === null).toBe(true);
});

/** Moves the fake clock, then lets what waited for it go on. */
const advanceClock = async (milliseconds: number) => {
  await act(async () => {
    jest.advanceTimersByTime(milliseconds);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
};

test("a failed stop says so while the read after it hangs, until that shows it stored", async () => {
  jest.useFakeTimers();
  const { fetch, server } = mount({ state: RUNNING });
  // AI availability, then the member's state, then the notice.
  await advanceClock(1);
  await advanceClock(1);
  await advanceClock(1);
  expect(screen.queryByText(running)).not.toBeNull();
  const hanging = Promise.withResolvers<null>();
  const reading = Promise.withResolvers<null>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        await fetch(request);
        return Response.json({ message: "Unavailable" }, { status: 500 });
      }
      reading.resolve(null);
      await hanging.promise;
      return await fetch(request);
    },
    { preconnect: () => undefined },
  );

  const button = screen.getByRole("button", {
    name: messages.chat.stopResponse,
  });
  await act(async () => {
    button.click();
    await reading.promise;
  });
  // The message gives the read three seconds before it shows.
  await advanceClock(2000);
  expect(screen.queryByText(acceptFailed)).toBeNull();
  await advanceClock(1000);
  expect(screen.queryByText(acceptFailed)).not.toBeNull();
  expect(server.writes).toEqual([{ type: "stop" }]);

  hanging.resolve(null);
  // The answer arrives, then the page draws it and puts the message away.
  await advanceClock(1);
  await advanceClock(1000);
  await advanceClock(1000);
  expect(screen.queryByText(acceptFailed)).toBeNull();
});
