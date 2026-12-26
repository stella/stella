import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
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
const { lawSuggestionComputerOptions } =
  await import("./law-suggestion-computer-query");
const { LawSuggestionRunNotice } = await import("./law-suggestion-run-notice");

const { running } = messages.lawSuggestionsOnComputer;

afterEach(() => {
  cleanup();
  globalThis.fetch = idleFetch;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = (options: Parameters<typeof lawSuggestionsApi>[0]) => {
  const api = lawSuggestionsApi(options);
  globalThis.fetch = api.fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={MEMBER}>
          <ToastProvider closeLabel={messages.common.close}>
            <LawSuggestionRunNotice />
          </ToastProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** What the user stream does once it says the state changed. */
  const announce = async () =>
    await act(async () => {
      await client.invalidateQueries({
        queryKey: lawSuggestionComputerOptions({
          userId: MEMBER.id,
          organizationId: MEMBER.activeOrganizationId,
        }).queryKey,
      });
    });
  return { ...api, announce, client };
};

const AGREED = { answer: "agreed", revision: "stored" } as const;
const stop = async () =>
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.chat.stopResponse }),
  );

test("the notice comes with a suggestion and goes when it ends", async () => {
  const { announce, server } = mount({ state: AGREED });
  await waitFor(() => expect(server.answerReads).toBe(1));
  expect(screen.queryByText(running)).toBeNull();

  server.state = { ...server.state, running: "running" };
  await announce();
  await screen.findByText(running);

  server.state = { ...server.state, running: "idle" };
  await announce();
  await waitFor(() => expect(screen.queryByText(running) === null).toBe(true));
});

test("Stop ends the suggestion and the notice, and the agreement stays", async () => {
  const { server } = mount({ state: { ...AGREED, running: "running" } });
  await screen.findByText(running);
  await stop();
  await waitFor(() => expect(screen.queryByText(running) === null).toBe(true));
  expect(server.writes).toEqual([{ type: "stop" }]);
  expect(server.state).toMatchObject({ answer: "agreed", running: "idle" });
});

test("a stop that failed can be tried again", async () => {
  const { fetch, server } = mount({ state: { ...AGREED, running: "running" } });
  await screen.findByText(running);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      new Request(input, init).method === "POST"
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : await fetch(input, init),
    { preconnect: () => undefined },
  );
  await stop();
  await screen.findByText(messages.chat.answerEdit.acceptFailed);

  globalThis.fetch = fetch;
  await stop();
  await waitFor(() => expect(server.writes).toEqual([{ type: "stop" }]));
  await waitFor(() => expect(screen.queryByText(running) === null).toBe(true));
});

test("nothing is asked for a member whose computer takes no work", async () => {
  const { client, server } = mount({ computer: { status: "feature_off" } });
  await waitFor(() => {
    expect(client.isFetching()).toBe(0);
    expect(client.getQueryCache().getAll()).toHaveLength(2);
  });
  expect(server.answerReads).toBe(0);
});
