import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  CorrespondenceHandlingState,
  CorrespondenceListResponse,
} from "@stll/api-contract/correspondence";

import en from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { APIError } = await import("@/lib/errors/api");
const {
  CORRESPONDENCE_PAGE_SIZE,
  correspondenceAddressOptions,
  correspondenceInfiniteOptions,
} = await import("@/lib/workspaces/queries/correspondence");
const { CorrespondenceView } = await import("./correspondence-view");

const MATTER_ID = "synthetic-matter";
const ADDRESS = "synthetic@inbound.example";
const LIST_KEY = correspondenceInfiniteOptions(
  MATTER_ID,
  CORRESPONDENCE_PAGE_SIZE,
).queryKey;

type Listed = CorrespondenceListResponse["items"][number];

const message = (
  id: string,
  handlingState: CorrespondenceHandlingState,
): Listed => ({
  id: toSafeId<"correspondence">(id),
  subject: `Subject ${id}`,
  from: { address: `${id}@client.example`, name: null },
  to: [{ address: ADDRESS, name: null }],
  cc: [],
  receivedAt: "2026-11-02T09:00:00.000Z",
  sentAt: null,
  handlingState,
  assigneeId: null,
  coverings: { total: 0, items: [] },
  channel: "email",
  dataBox: null,
  certifiedEmail: null,
  source: "delivery",
  intake: "direct",
  originalSignature: null,
  authenticatedSender: {
    address: `${id}@client.example`,
    spf: "pass",
    dkim: "pass",
    dmarc: "pass",
    alignedIdentifier: null,
  },
});

const newClient = () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, gcTime: Infinity },
    },
  });
  client.setQueryData(correspondenceAddressOptions(MATTER_ID).queryKey, {
    address: ADDRESS,
    setupHint: null,
  });
  return client;
};

const show = async (client: InstanceType<typeof QueryClient>) => {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <CorrespondenceView workspaceId={MATTER_ID} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <RouterProvider router={router} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const showList = async (items: Listed[], nextCursor: string | null) => {
  const client = newClient();
  client.setQueryData(LIST_KEY, {
    pages: [{ items, nextCursor, limit: CORRESPONDENCE_PAGE_SIZE }],
    pageParams: [undefined],
  });
  await show(client);
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

const READ_FAILED = new APIError({
  code: "unclassified",
  status: 500,
  message: "Synthetic response detail",
  rawMessage: "Synthetic response detail",
});

/** Leaves what was read before in place, as a failed refresh does. */
const failRefresh = (
  client: InstanceType<typeof QueryClient>,
  queryKey: readonly unknown[],
) => {
  client
    .getQueryCache()
    .find({ queryKey, exact: true })
    ?.setState({ status: "error", fetchStatus: "idle", error: READ_FAILED });
};

test("the page leads with how many messages are new", async () => {
  await showList([message("a", "handled"), message("b", "new")], null);
  expect(screen.getByRole("heading", { name: "1 new message" })).toBeDefined();
  expect(screen.getAllByRole("link")).toHaveLength(2);
});

test("a message names once each person who sent something with it", async () => {
  const sentBy = (id: string, address: string, name: string) => ({
    id: toSafeId<"correspondence">(id),
    from: { address, name },
    receivedAt: "2026-11-02T10:00:00.000Z",
    excerpt: "",
    attachmentCount: 1,
  });
  await showList(
    [
      {
        ...message("a", "handled"),
        coverings: {
          total: 3,
          items: [
            sentBy("b", "jana@firm.example", "Jana Weber"),
            sentBy("c", "paul@firm.example", "Paul Lindner"),
            sentBy("d", "Jana@firm.example", "Jana Weber"),
          ],
        },
      },
      message("e", "handled"),
    ],
    null,
  );
  const [covered, alone] = screen
    .getAllByRole("link")
    .map((row) => row.textContent);
  expect(covered).toContain(
    "Forwarded by \u2068Jana Weber\u2069 and \u2068Paul Lindner\u2069",
  );
  expect(alone).not.toContain("Forwarded by");
});

test("a count of the first page says that there may be more", async () => {
  await showList([message("a", "new"), message("b", "new")], "next");
  expect(
    screen.getByRole("heading", { name: "2+ new messages" }),
  ).toBeDefined();
});

test("the page has only its name to say when every message is handled", async () => {
  await showList([message("a", "handled")], null);
  expect(
    screen.getAllByRole("heading", { name: en.correspondence.title }),
  ).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: /new message/u })).toBeNull();
});

test("a matter without messages offers its address", async () => {
  await showList([], null);
  expect(
    screen.getByRole("heading", { name: en.correspondence.emptyDescription }),
  ).toBeDefined();
  expect(
    screen.getByRole("button", { name: en.correspondence.copyAddress }),
  ).toBeDefined();
});

test("opened rejected deliveries stay open when the first message arrives", async () => {
  const client = newClient();
  const hold = (items: Listed[]) =>
    client.setQueryData(LIST_KEY, {
      pages: [{ items, nextCursor: null, limit: CORRESPONDENCE_PAGE_SIZE }],
      pageParams: [undefined],
    });
  hold([]);
  await show(client);
  const rejected = () =>
    screen.getByRole("button", {
      name: en.notifications.preferences.kinds.inboundEmailRefused.title,
    });
  fireEvent.click(rejected());
  expect(rejected().getAttribute("aria-expanded")).toBe("true");

  act(() => {
    hold([message("a", "new")]);
  });

  expect(
    await screen.findByRole("heading", { name: "1 new message" }),
  ).toBeDefined();
  expect(rejected().getAttribute("aria-expanded")).toBe("true");
});

test("the whole address stands behind its own button, to select", async () => {
  await showList([message("a", "handled")], null);
  expect(screen.queryByText(ADDRESS)).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: en.correspondence.addressTitle }),
  );
  expect(await screen.findByText(ADDRESS)).toBeDefined();
});

test("a list that cannot be read says so beside the address", async () => {
  const client = newClient();
  client.getQueryCache().build(client, { queryKey: LIST_KEY }).setState({
    status: "error",
    fetchStatus: "idle",
    error: READ_FAILED,
  });
  await show(client);
  expect(screen.getByRole("alert").textContent).toContain(
    en.common.somethingWentWrong,
  );
  expect(screen.getByRole("button", { name: en.common.retry })).toBeDefined();
  expect(
    screen.getByRole("button", { name: en.correspondence.copyAddress }),
  ).toBeDefined();
});

test("an empty list that could not be read again is not called empty", async () => {
  const client = newClient();
  client.setQueryData(LIST_KEY, {
    pages: [{ items: [], nextCursor: null, limit: CORRESPONDENCE_PAGE_SIZE }],
    pageParams: [undefined],
  });
  failRefresh(client, LIST_KEY);
  await show(client);
  expect(
    screen.queryByRole("heading", { name: en.correspondence.emptyDescription }),
  ).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    en.common.somethingWentWrong,
  );
});

test("a sender that is only stated, or failed the checks, is not listed as established", async () => {
  const delivered = message("a", "handled");
  if (delivered.source !== "delivery" || delivered.channel !== "email") {
    throw new TypeError("The fixture is a delivered email");
  }
  const { intake: _intake, authenticatedSender, ...common } = delivered;
  await showList(
    [
      delivered,
      {
        ...delivered,
        id: toSafeId<"correspondence">("b"),
        intake: "forwarded_inline",
        originalSignature: { status: "unverified" },
      },
      {
        ...delivered,
        id: toSafeId<"correspondence">("c"),
        authenticatedSender: { ...authenticatedSender, dmarc: "fail" },
      },
      {
        ...common,
        id: toSafeId<"correspondence">("d"),
        source: "upload",
        sourceEntityId: toSafeId<"entity">("uploaded-file"),
        originalSignature: { status: "unverified" },
      },
    ],
    null,
  );
  const [direct, forwarded, failed, uploaded] = screen
    .getAllByRole("link")
    .map((row) => row.textContent);
  const stated = en.correspondence.senderNotVerified;
  expect(direct).not.toContain(stated);
  expect(direct).not.toContain("may not really come from");
  expect(forwarded).toContain(stated);
  expect(failed).toContain(
    `may not really come from ${authenticatedSender.address}`,
  );
  expect(uploaded).toContain(stated);
});

test("an address that could not be read again is neither handed out nor changed", async () => {
  const client = newClient();
  client.setQueryData(roleOptions.queryKey, "owner");
  const { queryKey } = correspondenceAddressOptions(MATTER_ID);
  client.setQueryData(LIST_KEY, {
    pages: [
      {
        items: [message("a", "handled")],
        nextCursor: null,
        limit: CORRESPONDENCE_PAGE_SIZE,
      },
    ],
    pageParams: [undefined],
  });
  await show(client);
  const ask = async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.correspondence.addressTitle }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: en.correspondence.rotateAddress,
      }),
    );
    await screen.findByRole("alertdialog");
  };
  const closed = async () =>
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog") === null).toBe(true),
    );

  // Someone else replaced the address the question names.
  await ask();
  await act(async () => {
    client.setQueryData(queryKey, {
      address: "other@inbound.example",
      setupHint: null,
    });
  });
  await closed();

  await ask();
  await act(async () => failRefresh(client, queryKey));
  await closed();
  expect(
    screen.queryByRole("button", { name: en.correspondence.copyAddress }),
  ).toBeNull();
  expect(screen.getByRole("button", { name: en.common.retry })).toBeDefined();
});

test("an address that could not be read again is not created anew", async () => {
  const client = newClient();
  client.setQueryData(roleOptions.queryKey, "owner");
  const { queryKey } = correspondenceAddressOptions(MATTER_ID);
  client.setQueryData(queryKey, { address: null, setupHint: null });
  client.setQueryData(LIST_KEY, {
    pages: [
      {
        items: [message("a", "handled")],
        nextCursor: null,
        limit: CORRESPONDENCE_PAGE_SIZE,
      },
    ],
    pageParams: [undefined],
  });
  await show(client);
  const create = { name: en.correspondence.createAddress };
  expect(screen.getByRole("button", create)).toBeDefined();
  await act(async () => failRefresh(client, queryKey));
  expect(
    await screen.findByRole("button", { name: en.common.retry }),
  ).toBeDefined();
  expect(screen.queryByRole("button", create)).toBeNull();
});

test("creating an address that cannot be read back is not offered twice", async () => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { method } = new Request(input, init);
      requests.push(method);
      return method === "POST"
        ? Response.json({ address: ADDRESS })
        : Response.json({ message: "Unavailable" }, { status: 500 });
    },
    { preconnect: () => undefined },
  );
  const client = newClient();
  client.setQueryData(roleOptions.queryKey, "owner");
  const { queryKey } = correspondenceAddressOptions(MATTER_ID);
  client.setQueryData(queryKey, { address: null, setupHint: null });
  client.setQueryDefaults(queryKey, { enabled: true, staleTime: Infinity });
  client.setQueryData(LIST_KEY, {
    pages: [{ items: [], nextCursor: null, limit: CORRESPONDENCE_PAGE_SIZE }],
    pageParams: [undefined],
  });
  await show(client);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.correspondence.createAddress }),
    );
  });
  await waitFor(() => expect(requests).toEqual(["POST", "GET"]));
  expect(
    await screen.findByRole("button", { name: en.common.retry }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", { name: en.correspondence.createAddress }),
  ).toBeNull();
});
