import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { contactsOptions } from "@/lib/contacts/queries";
import { toSafeId } from "@/lib/safe-id";
import type { Workspace } from "@/lib/workspaces/types";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });
const originalFetch = globalThis.fetch;
let failing = true;
let empty = false;
let heldRead: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
const capturedErrors: unknown[] = [];
const reads: URL[] = [];
type ContactListResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof contactsOptions>["queryFn"]>>
>;
const match = {
  id: toSafeId<"contact">("00000000-0000-4000-8000-000000000001"),
  type: "person",
  displayName: "Eva Novak",
  color: null,
  emails: [],
  phones: [],
  firstName: "Eva",
  lastName: "Novak",
  organizationName: null,
  tags: null,
  createdAt: "2026-10-01T12:00:00.000Z",
  clientMatterCount: 0,
} satisfies ContactListResponse["items"][number];
const workspaceReads: URL[] = [];
const northwind = {
  id: toSafeId<"contact">("00000000-0000-4000-8000-000000000002"),
  displayName: "Northwind Logistics s.r.o.",
  type: "organization",
  responsibleAttorneyName: null,
} satisfies NonNullable<Workspace["client"]>;
const eva = {
  id: match.id,
  displayName: match.displayName,
  type: match.type,
  responsibleAttorneyName: null,
} satisfies NonNullable<Workspace["client"]>;
// Only the fields the picker reads; personal matters (no client) are newest.
const clientMatters = [
  { client: null, lastActivityAt: "2026-10-26T08:00:00.000Z" },
  { client: northwind, lastActivityAt: "2026-10-12T08:00:00.000Z" },
  { client: eva, lastActivityAt: "2026-10-20T08:00:00.000Z" },
  { client: eva, lastActivityAt: "2026-09-02T08:00:00.000Z" },
] satisfies Pick<Workspace, "client" | "lastActivityAt">[];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    if (url.pathname.endsWith("/mcp/connectors")) {
      return Response.json({ nativeTools: [], connectors: [] });
    }
    if (url.pathname.endsWith("/workspaces")) {
      workspaceReads.push(url);
      return Response.json({ workspaces: clientMatters });
    }
    if (
      !url.pathname.endsWith("/contacts") &&
      !url.pathname.endsWith("/contacts/search")
    ) {
      throw new TypeError(`Unexpected contact test request: ${url.pathname}`);
    }
    reads.push(url);
    if (heldRead) {
      return await heldRead.promise;
    }
    return failing
      ? Response.json({ message: "Unavailable" }, { status: 503 })
      : Response.json({ items: empty ? [] : [match], nextCursor: null });
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { CONTACT_PICKER_SUGGESTIONS, ContactPicker } =
  await import("@/components/contact-picker");
const { Route } = await import("@/routes/_protected.contacts/index");
const ContactsPage = () => {
  const Component = Route.options.component;
  if (!Component) {
    throw new TypeError("Contacts route must declare a component");
  }
  return <Component />;
};
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { rootKeys } = await import("@/lib/auth-query-options");
const { contactsKeys } = await import("@/lib/contacts/queries");
const { contactPickerKeys } =
  await import("@/components/contact-picker-queries");
const ORGANIZATION = "contact-search-org";
const clients: InstanceType<typeof QueryClient>[] = [];
const user = {
  activeOrganizationId: ORGANIZATION,
  id: "reader",
  email: "reader@example.test",
  image: null,
  name: undefined,
  preferredName: null,
  timezoneId: "Europe/Prague",
  wordEditShortcut: null,
};

afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  reads.length = 0;
  workspaceReads.length = 0;
  failing = true;
  empty = false;
  heldRead = undefined;
  capturedErrors.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** `false` mounts the contacts page; props mount a bare picker. */
type MountTarget =
  | false
  | Partial<
      Pick<
        ComponentProps<typeof ContactPicker>,
        "aria-label" | "choice" | "onSelect" | "suggestions"
      >
    >;

const mount = async (
  picker: MountTarget = false,
  locale: "en" | "ar" = "en",
) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: 1, retryDelay: 0, staleTime: Infinity },
    },
  });
  clients.push(client);
  client.setQueryData(rootKeys.role, "owner");
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/contacts",
    component: picker
      ? () => (
          <ContactPicker
            onCreate={() => undefined}
            onSelect={() => undefined}
            {...picker}
          />
        )
      : ContactsPage,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: ["/contacts"] }),
    isServer: false,
  });
  await appRouter.load();
  const catalog =
    locale === "en" ? messages : (await import("@/i18n/langs/ar.json")).default;
  testing.render(
    <AnalyticsContext
      value={{
        ...noopAnalytics,
        captureError: (error) => {
          capturedErrors.push(error);
        },
      }}
    >
      <QueryClientProvider client={client}>
        <IntlProvider
          locale={locale}
          messages={catalog}
          timeZone="Europe/Prague"
        >
          <FormattingProvider locale={locale} timeZone="Europe/Prague">
            <AuthenticatedUserProvider user={user}>
              <router.RouterProvider router={appRouter} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  return client;
};

// What a search for `query` that matched nothing says.
const searchMissLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

const expectReadError = async () => {
  await testing.waitFor(() =>
    expect(testing.screen.getByRole("alert")).toBeTruthy(),
  );
  expect(
    testing.screen.queryByText(messages.contacts.noContactsFound),
  ).toBeNull();
  expect(testing.screen.queryByText(searchMissLine("Eva"))).toBeNull();
  expect(testing.screen.queryByText(messages.contacts.emptyTitle)).toBeNull();
  expect(capturedErrors.length).toBeGreaterThan(0);
};

const typeSearch = async (input: HTMLElement) => {
  jest.useFakeTimers();
  testing.fireEvent.input(input, {
    target: { value: "Eva" },
    inputType: "insertText",
  });
  await testing.act(async () => {
    jest.advanceTimersByTime(301);
  });
  await testing.act(async () => {
    restoreRealTimers();
  });
};

test("contacts filtered search offers recovery and authoritative empty results", async () => {
  const client = await mount();
  expect(
    testing.screen
      .getByPlaceholderText(messages.contacts.search)
      .getAttribute("maxlength"),
  ).toBe(String(SEARCH_QUERY_MAX_LENGTH));
  await typeSearch(
    testing.screen.getByPlaceholderText(messages.contacts.search),
  );
  testing.fireEvent.click(
    testing.screen.getByRole("button", {
      name: messages.contacts.filterPersons,
    }),
  );
  await testing.waitFor(() =>
    expect(
      reads.some(
        (url) =>
          url.searchParams.get("q") === "Eva" &&
          url.searchParams.get("type") === "person",
      ),
    ).toBe(true),
  );
  await expectReadError();
  failing = false;
  testing.fireEvent.click(
    testing.screen.getByRole("button", { name: messages.common.retry }),
  );
  await testing.waitFor(() =>
    expect(testing.screen.getByText(match.displayName)).toBeTruthy(),
  );
  empty = true;
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: contactsKeys.lists(ORGANIZATION),
    });
  });
  // A search that matched nothing names the query, not the first-use copy.
  await testing.waitFor(() =>
    expect(testing.screen.getByText(searchMissLine("Eva"))).toBeTruthy(),
  );
  expect(
    testing.screen.queryByText(messages.contacts.noContactsFound),
  ).toBeNull();
});

test("contacts failed refresh retains authoritative rows with recovery", async () => {
  failing = false;
  const client = await mount();
  await testing.waitFor(() =>
    expect(testing.screen.getByText(match.displayName)).toBeTruthy(),
  );
  failing = true;
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: contactsKeys.lists(ORGANIZATION),
    });
  });
  await expectReadError();
  expect(testing.screen.getByText(match.displayName)).toBeTruthy();
});

test("picker failed search hides creation and recovers matches while retaining failed refresh data", async () => {
  const client = await mount({});
  const input = testing.screen.getByRole("combobox");
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected contact search input");
  }
  expect(input.maxLength).toBe(SEARCH_QUERY_MAX_LENGTH);
  testing.act(() => input.focus());
  await typeSearch(input);
  expect(input.value).toBe("Eva");
  await testing.waitFor(() =>
    expect(
      reads.some(
        (url) =>
          url.pathname.endsWith("/contacts/search") &&
          url.searchParams.get("q") === "Eva",
      ),
    ).toBe(true),
  );
  await expectReadError();
  expect(testing.screen.queryAllByRole("option")).toHaveLength(0);
  failing = false;
  testing.fireEvent.click(
    testing.screen.getByRole("button", { name: messages.common.retry }),
  );
  await testing.waitFor(() =>
    expect(testing.screen.getByText(match.displayName)).toBeTruthy(),
  );
  failing = true;
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: contactPickerKeys.byOrganization({
        organizationId: ORGANIZATION,
      }),
    });
  });
  await expectReadError();
  expect(testing.screen.getByText(match.displayName)).toBeTruthy();
  expect(testing.screen.getAllByRole("option")).toHaveLength(1);
});

test("contacts initial failed read offers retry rather than first use", async () => {
  await mount();
  await expectReadError();
  expect(
    testing.screen.getByRole("button", { name: messages.common.retry }),
  ).toBeTruthy();
});

test("picker pending read hides creation and only successful absence is empty", async () => {
  const pending = Promise.withResolvers<Response>();
  heldRead = pending;
  await mount({});
  const input = testing.screen.getByRole("combobox");
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected contact search input");
  }
  testing.act(() => input.focus());
  jest.useFakeTimers();
  testing.fireEvent.input(input, {
    target: { value: "Eva" },
    inputType: "insertText",
  });
  expect(testing.screen.queryAllByRole("option")).toHaveLength(0);
  await testing.act(async () => {
    jest.advanceTimersByTime(201);
  });
  // Keep the deliberately pending read pending: draining the fake clock also
  // fires the API fetcher's total request deadline. One second covers the
  // component library's short cleanup timers without reaching that deadline.
  restoreRealTimers({ advanceMs: 1000 });
  await testing.waitFor(() =>
    expect(reads.some((url) => url.searchParams.get("q") === "Eva")).toBe(true),
  );
  expect(testing.screen.queryAllByRole("option")).toHaveLength(0);
  expect(
    testing.screen.queryByText(messages.contacts.noContactsFound),
  ).toBeNull();
  await testing.act(async () =>
    pending.resolve(Response.json({ items: [], nextCursor: null })),
  );
  await testing.waitFor(() =>
    expect(testing.screen.getAllByRole("option").length).toBe(2),
  );
});

test("contact recovery uses the Arabic catalog", async () => {
  const { default: arabic } = await import("@/i18n/langs/ar.json");
  await mount(false, "ar");
  await testing.waitFor(() =>
    expect(testing.screen.getByRole("alert")).toBeTruthy(),
  );
  expect(
    testing.screen.getByRole("button", { name: arabic.common.retry }),
  ).toBeTruthy();
  expect(testing.screen.getByText(arabic.errors.actionFailed)).toBeTruthy();
  expect(
    testing.screen.queryByText(arabic.contacts.noContactsFound),
  ).toBeNull();
});

test("successful empty contact reads retain recovery after a failed refresh", async () => {
  failing = false;
  empty = true;
  const client = await mount();
  await testing.waitFor(() =>
    expect(testing.screen.getByText(messages.contacts.emptyTitle)).toBeTruthy(),
  );
  failing = true;
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: contactsKeys.lists(ORGANIZATION),
    });
  });
  await expectReadError();
});

test("picker successful empty search hides creation after failed refresh", async () => {
  failing = false;
  empty = true;
  const client = await mount({});
  const input = testing.screen.getByRole("combobox");
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected contact search input");
  }
  testing.act(() => input.focus());
  await typeSearch(input);
  await testing.waitFor(() =>
    expect(testing.screen.getAllByRole("option").length).toBe(2),
  );
  failing = true;
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: contactPickerKeys.byOrganization({
        organizationId: ORGANIZATION,
      }),
    });
  });
  await expectReadError();
  expect(testing.screen.queryAllByRole("option")).toHaveLength(0);
  // Without opting in, the picker never reads the matter list.
  expect(workspaceReads).toHaveLength(0);
});

test("one closed control names the choice and offers the option that is no contact beside the search", async () => {
  failing = false;
  const chosen: string[] = [];
  await mount({
    "aria-label": "Guideline files",
    choice: {
      chosen: "Firm guidelines",
      standing: {
        label: "Firm guidelines",
        onSelect: () => {
          chosen.push("firm");
        },
      },
    },
    onSelect: ({ id }) => {
      chosen.push(id);
    },
  });
  const openChoice = async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("combobox", {
        name: "Guideline files: Firm guidelines",
      }),
    );
    const search = await testing.screen.findByRole("combobox", {
      name: messages.workspaces.parties.searchContacts,
    });
    if (!(search instanceof HTMLInputElement)) {
      throw new TypeError("Expected contact search input");
    }
    return search;
  };

  await openChoice();
  testing.fireEvent.click(
    await testing.screen.findByRole("option", { name: "Firm guidelines" }),
  );
  await testing.waitFor(() => expect(chosen).toEqual(["firm"]));
  expect(reads).toHaveLength(0);

  await typeSearch(await openChoice());
  testing.fireEvent.click(
    await testing.screen.findByRole("option", { name: match.displayName }),
  );
  await testing.waitFor(() => expect(chosen).toEqual(["firm", match.id]));
});

test("client picker lists recent clients before typing and searches once typed", async () => {
  failing = false;
  const selected: string[] = [];
  await mount({
    onSelect: (contact) => {
      selected.push(contact.id);
    },
    suggestions: CONTACT_PICKER_SUGGESTIONS.recentClients,
  });
  const input = testing.screen.getByRole("combobox");
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected contact search input");
  }
  testing.act(() => input.focus());
  testing.fireEvent.keyDown(input, { key: "ArrowDown" });
  await testing.waitFor(() =>
    expect(testing.screen.getAllByRole("option").length).toBe(2),
  );
  expect(
    testing.screen.getByText(messages.workspaces.parties.recentClients),
  ).toBeTruthy();
  const [first, second] = testing.screen.getAllByRole("option");
  if (first === undefined || second === undefined) {
    throw new TypeError("Expected two suggested clients");
  }
  expect(testing.within(first).getByText(eva.displayName)).toBeTruthy();
  expect(testing.within(first).getByText("2 matters")).toBeTruthy();
  expect(testing.within(second).getByText(northwind.displayName)).toBeTruthy();
  expect(testing.within(second).getByText("1 matter")).toBeTruthy();
  expect(workspaceReads).toHaveLength(1);
  expect(reads).toHaveLength(0);

  testing.fireEvent.click(second);
  await testing.waitFor(() => expect(selected).toEqual([northwind.id]));

  await typeSearch(input);
  await testing.waitFor(() =>
    expect(testing.screen.getByText(match.displayName)).toBeTruthy(),
  );
  expect(
    testing.screen.queryByText(messages.workspaces.parties.recentClients),
  ).toBeNull();
  expect(
    reads.some(
      (url) =>
        url.pathname.endsWith("/contacts/search") &&
        url.searchParams.get("q") === "Eva",
    ),
  ).toBe(true);
});
