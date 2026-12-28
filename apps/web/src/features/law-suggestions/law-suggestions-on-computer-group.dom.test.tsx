import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json" with { type: "json" };

import {
  lawSuggestionsApi,
  MEMBER,
  PAUSED_UNTIL,
} from "./law-suggestions-api.test-fixtures";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/connections",
});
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
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { aiConfigOptions } =
  await import("@/lib/organization/ai-config-queries");
const { organizationResourceQueryActions } =
  await import("@/lib/workspace-realtime");
const { LawSuggestionsOnComputerGroup } =
  await import("./law-suggestions-on-computer-group");

const text = messages.lawSuggestionsOnComputer;
const ORGANIZATION_OFF = messages.settings.connections.organizationLock;
const AGENTS_OFF = messages.settings.account.betaRequiresFeatures.replace(
  "{features}",
  () => messages.settings.account.betaLocalAgents,
);

afterEach(() => {
  cleanup();
  globalThis.fetch = idleFetch;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = (options: Parameters<typeof lawSuggestionsApi>[0] = {}) => {
  const api = lawSuggestionsApi(options);
  globalThis.fetch = api.fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: MEMBER.id },
    session: {
      ...MEMBER_SESSION.session,
      userId: MEMBER.id,
      activeOrganizationId: MEMBER.activeOrganizationId,
    },
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={MEMBER}>
          <LawSuggestionsOnComputerGroup />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...api, client };
};

const readSwitch = () => screen.getByRole("switch", { name: text.title });
const isOn = () => readSwitch().getAttribute("aria-checked") === "true";
const press = async () => await pressWhenEnabled(readSwitch);

test("a member who was never asked agrees, turns it off, and agrees again", async () => {
  const { server } = mount();
  await waitFor(() => expect(isDisabledControl(readSwitch())).toBe(false));
  expect(isOn()).toBe(false);
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: text.title }),
  );
  await screen.findByText(text.description);

  await press();
  await waitFor(() => expect(isOn()).toBe(true));
  expect(server.state.answer).toBe("agreed");

  await press();
  await waitFor(() => expect(isOn()).toBe(false));
  const { revision } = server.state;

  await press();
  await waitFor(() => expect(isOn()).toBe(true));
  expect(server.writes).toEqual([
    { type: "agree", revision: null },
    { type: "decline" },
    { type: "agree", revision },
  ]);
});

test("a running suggestion is stopped until tomorrow and stays agreed", async () => {
  const { server } = mount({
    state: { answer: "agreed", running: "running", revision: "stored" },
  });
  await screen.findByText(text.running);

  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.chat.stopResponse }),
  );
  await screen.findByText(text.stopped);
  expect(screen.queryByText(text.running)).toBeNull();
  expect(isOn()).toBe(true);
  expect(server.writes).toEqual([{ type: "stop" }]);
});

test("after Stop the keyboard is on the switch", async () => {
  mount({
    state: { answer: "agreed", running: "running", revision: "stored" },
  });
  const findStop = () =>
    screen.getByRole("button", { name: messages.chat.stopResponse });
  await screen.findByText(text.running);
  findStop().focus();

  await pressWhenEnabled(findStop);
  await waitFor(() =>
    expect(document.activeElement === readSwitch()).toBe(true),
  );
});

test("a suggestion that ends by itself after a failed Stop leaves the keyboard alone", async () => {
  const { client, fetch, server } = mount({
    state: { answer: "agreed", running: "running", revision: "stored" },
  });
  const findStop = () =>
    screen.getByRole("button", { name: messages.chat.stopResponse });
  await screen.findByText(text.running);
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      new Request(input, init).method === "POST"
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : await fetch(input, init),
    { preconnect: () => undefined },
  );
  await pressWhenEnabled(findStop);
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
    expect(isDisabledControl(findStop())).toBe(false);
  });

  server.state = { ...server.state, running: "idle" };
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() =>
    expect(screen.queryByText(text.running) === null).toBe(true),
  );
  expect(document.activeElement === readSwitch()).toBe(false);
});

test("a pause whose time has passed is not shown", async () => {
  mount({
    state: {
      answer: "agreed",
      pausedUntil: "2026-11-04T00:00:00.000Z",
      revision: "stored",
    },
  });
  await waitFor(() => expect(isOn()).toBe(true));
  await waitFor(() =>
    expect(screen.queryByText(text.stopped) === null).toBe(true),
  );
});

test("a suggestion that begins as the member agrees is shown", async () => {
  const { client, fetch, server } = mount();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const answer = await fetch(request);
      if (request.method === "POST") {
        server.state = { ...server.state, running: "running" };
      }
      return answer;
    },
    { preconnect: () => undefined },
  );

  await press();
  await screen.findByText(text.running);
  // Nothing older lands on top of it.
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
  expect(screen.queryByText(text.running) === null).toBe(false);
});

test("turning it off while a suggestion runs ends the suggestion", async () => {
  const { server } = mount({
    state: { answer: "agreed", running: "running", revision: "stored" },
  });
  await screen.findByText(text.running);

  await press();
  await waitFor(() =>
    expect(screen.queryByText(text.running) === null).toBe(true),
  );
  expect(isOn()).toBe(false);
  expect(server.state).toMatchObject({ answer: "declined", running: "idle" });
});

test.each([
  {
    name: "the organization turned suggestions off",
    options: { state: { organization: "off" as const } },
    reason: ORGANIZATION_OFF,
  },
  {
    name: "the organization keeps AI off members' computers",
    options: { state: { agentsOnComputer: "organization_off" as const } },
    reason: ORGANIZATION_OFF,
  },
  {
    name: "agents on the computer are off",
    options: { state: { agentsOnComputer: "off" as const } },
    reason: AGENTS_OFF,
  },
])("while $name it can be turned off, not on", async ({ options, reason }) => {
  mount({ ...options, state: { ...options.state, answer: "declined" } });
  await screen.findByText(reason);
  if (reason === ORGANIZATION_OFF) {
    expect(screen.queryByRole("switch", { name: text.title })).toBeNull();
  } else {
    expect(isDisabledControl(readSwitch())).toBe(true);
  }
  cleanup();

  const { server } = mount({
    ...options,
    state: { ...options.state, answer: "agreed", revision: "stored" },
  });
  await screen.findByText(reason);
  expect(isOn()).toBe(true);
  await press();
  await waitFor(() => expect(server.state.answer).toBe("declined"));
});

test("an answer changed elsewhere is shown instead of overwritten", async () => {
  const { server } = mount();
  await waitFor(() => expect(isDisabledControl(readSwitch())).toBe(false));
  // The phone agreed and stopped meanwhile.
  server.state = {
    ...server.state,
    answer: "agreed",
    pausedUntil: PAUSED_UNTIL,
    revision: "from-the-phone",
  };

  await press();
  await screen.findByText(text.stopped);
  expect(isOn()).toBe(true);
  expect(server.state.revision).toBe("from-the-phone");
});

test("the organization's switch reaches a page that is already open", async () => {
  const { client, server } = mount();
  await waitFor(() => expect(isDisabledControl(readSwitch())).toBe(false));
  server.state = { ...server.state, organization: "off" };

  await act(async () => {
    const actions = organizationResourceQueryActions({
      queryClient: client,
      organizationId: MEMBER.activeOrganizationId,
      resources: [RESOURCE_TYPE.ORGANIZATION],
      owner: captureSessionQueryOwner(client),
    });
    await Promise.all(
      actions.map(async (filters) => await client.invalidateQueries(filters)),
    );
  });
  await screen.findByText(ORGANIZATION_OFF);
});

test("the organization's settings read earlier are read again after an answer", async () => {
  const { client, server } = mount();
  const settings = aiConfigOptions({
    organizationId: MEMBER.activeOrganizationId,
  });
  await client.query(settings);
  expect(client.getQueryState(settings.queryKey)?.isInvalidated).toBe(false);

  await press();
  await waitFor(() => expect(server.state.answer).toBe("agreed"));
  await waitFor(() =>
    expect(client.getQueryState(settings.queryKey)?.isInvalidated).toBe(true),
  );
});

test("an API without the routes shows nothing, and no error", async () => {
  const { server } = mount({ reads: "missing" });
  await waitFor(() => expect(server.answerReads).toBe(1));
  await waitFor(() =>
    expect(screen.queryByText(text.title) === null).toBe(true),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed read says so and can be tried again", async () => {
  const { server } = mount({ reads: "broken" });
  await screen.findByText(messages.common.loadFailed);
  expect(screen.queryByRole("switch")).toBeNull();

  server.reads = "answered";
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() => expect(isOn()).toBe(false));
});
