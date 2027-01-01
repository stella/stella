import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { findPageNotice } from "@/__fixtures__/page-notice";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import type { WebApiRoutes } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";

// Wide enough that the toolbar shows its labels.
GlobalRegistrator.register({
  url: "http://localhost:3000/contacts",
  width: 1280,
});
// A hung test fails instead of holding the run. Assertions compare strings
// and booleans, never DOM nodes: a failing match on a node makes the runner
// print the whole document graph.

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { onlineManager, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { createAppQueryClient } = await import("@/lib/react-query");
const router = await import("@tanstack/react-router");
const { DialogTranslations } = await import("@/i18n/provider");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { activeMemberOptions, roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { installPageDocument, claimPageForSession } =
  await import("@/lib/account/page-document-install");
const { installPageHeldNotice } =
  await import("@/lib/errors/page-held-install");
const { PageNoticeSlot } = await import("@/features/session/page-notice-slot");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { claimPage, readSessionForPage, setPageHost } =
  await import("@/lib/account/page-document");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { ContactsPage } = await import("./-contacts.page");

type ContactsListPage = WebApiRoutes["contacts"]["get"]["response"][200];
type ContactItem = ContactsListPage["items"][number];

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const contact = (
  id: string,
  type: ContactItem["type"],
  displayName: string,
): ContactItem => ({
  clientMatterCount: 0,
  color: null,
  createdAt: "2026-10-01T09:00:00.000Z",
  displayName,
  emails: null,
  firstName: null,
  id: toSafeId<"contact">(id),
  lastName: null,
  organizationName: type === "organization" ? displayName : null,
  phones: null,
  tags: null,
  type,
});

const KROUPA = contact(
  "00000000-0000-7000-8000-0000000000a1",
  "organization",
  "Kroupa a Hejl",
);
const DVORAK = contact(
  "00000000-0000-7000-8000-0000000000a2",
  "person",
  "Tomas Dvorak",
);
const BOTH = [KROUPA, DVORAK];

const listRequests: URL[] = [];
const exportsRequested: unknown[] = [];
const availabilityRequests: URL[] = [];
const connectorRequests: URL[] = [];
const unexpected: string[] = [];
const clients: ReturnType<typeof createAppQueryClient>[] = [];

type ContactRequests = {
  auth?: (path: string) => Response;
  create?: (
    body: unknown,
    organization: string | null,
    key: string | null,
  ) => Promise<Response>;
  lookup?: (ico: string | null) => Promise<Response>;
  refresh?: () => Promise<void>;
};
const serve = (
  contacts: readonly ContactItem[],
  requests: ContactRequests = {},
) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (requests.auth && url.pathname.startsWith("/api/auth/")) {
        return requests.auth(url.pathname);
      }
      if (url.pathname.endsWith("/contacts") && request.method === "GET") {
        listRequests.push(url);
        await requests.refresh?.();
        const term = url.searchParams.get("q")?.toLowerCase() ?? "";
        const type = url.searchParams.get("type");
        const items = contacts
          .filter((item) => item.displayName.toLowerCase().includes(term))
          .filter((item) => type === null || item.type === type);
        return Response.json({ items, nextCursor: null });
      }
      if (
        url.pathname.endsWith("/contacts/selection/export") &&
        request.method === "POST"
      ) {
        exportsRequested.push(await request.json());
        return Response.json({ csv: "displayName\nSample" });
      }
      if (
        requests.create &&
        url.pathname.endsWith("/contacts") &&
        request.method === "PUT"
      ) {
        return await requests.create(
          await request.json(),
          request.headers.get(PAGE_ORGANIZATION_HEADER),
          request.headers.get("Idempotency-Key"),
        );
      }
      if (
        requests.lookup &&
        url.pathname.endsWith("/contacts/business-registries")
      ) {
        return await requests.lookup(url.searchParams.get("q"));
      }
      // The new-contact dialog reads the connector catalog for its registry
      // lookup.
      if (url.pathname.endsWith("/mcp/connectors")) {
        connectorRequests.push(url);
        return Response.json({
          canManageCustomConnectors: false,
          connectors: [],
          nativeTools: requests.lookup ? [{ slug: "ares", enabled: true }] : [],
        });
      }
      if (url.pathname.endsWith("/search/hits") && request.method === "POST") {
        return Response.json({ hits: [], nextCursor: null });
      }
      // Only the open dialog offers to read a power of attorney; the page
      // itself never asks whether AI is available.
      if (
        url.pathname.endsWith("/organization-settings/ai-availability") &&
        document.querySelector('[role="dialog"]') !== null
      ) {
        availabilityRequests.push(url);
        return Response.json(aiAvailableResponse());
      }
      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json(
        { message: `Unexpected contacts test request: ${url.pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
};

const withFakeTimers = async (run: () => Promise<void>) => {
  jest.useFakeTimers();
  try {
    await run();
  } finally {
    restoreRealTimers();
  }
};

afterEach(() => {
  restoreRealTimers();
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = previousFetch;
  listRequests.length = 0;
  exportsRequested.length = 0;
  availabilityRequests.length = 0;
  connectorRequests.length = 0;
  unexpected.length = 0;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const createClient = () => {
  const client = createAppQueryClient();
  client.setDefaultOptions({
    ...client.getDefaultOptions(),
    queries: { retry: false, staleTime: Infinity },
  });
  clients.push(client);
  // The owner may create contacts, so the empty list offers its first-use
  // screen rather than one line.
  client.setQueryData(roleOptions.queryKey, "owner");
  return client;
};

/** The page as its route mounts it, under the member layout. */
const openContacts = async (client = createClient()) => {
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const routes = [
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts",
      component: ContactsPage,
    }),
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts/import",
      component: () => null,
    }),
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts/$contactId",
      component: () => null,
    }),
  ];
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren(routes)]),
    history: router.createMemoryHistory({ initialEntries: ["/contacts"] }),
    isServer: false,
  });
  await appRouter.load();
  return testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <DialogTranslations>
                <router.RouterProvider router={appRouter} />
              </DialogTranslations>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
};

type Ui = Awaited<ReturnType<typeof openContacts>>;

/** The names the table lists, in its order. */
const contactNames = (ui: Ui) =>
  ui
    .queryAllByRole("link")
    .filter((link) =>
      /^\/contacts\/[0-9a-f-]{36}$/u.test(link.getAttribute("href") ?? ""),
    )
    .map((link) => link.textContent);

const searchBox = (ui: Ui) =>
  ui.getByRole("searchbox", { name: messages.contacts.search });

/** A text field's value; an element that is not one reads as null. */
const inputValue = (element: Element) =>
  element instanceof HTMLInputElement ? element.value : null;

const type = async (ui: Ui, value: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(searchBox(ui), { target: { value } });
  });
};

/** Types `value` and lets the search's 300 ms debounce run out. */
const typeAndSettle = async (ui: Ui, value: string) => {
  await withFakeTimers(async () => {
    await type(ui, value);
    await testing.act(async () => {
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
    });
  });
};

/** The miss line up to its query: "No results found for". */
const MISS_PREFIX = messages.search.noResults.split("{query}")[0] ?? "";

const missLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

/** Which empty state shows (`no-matches`, `filtered`), or null for none. */
const emptyStateKind = (ui: Ui) =>
  ui.container.querySelector<HTMLElement>("[data-collection-empty]")?.dataset[
    "collectionEmpty"
  ] ?? null;

const hasText = (ui: Ui, text: string) => ui.queryByText(text) !== null;

const sentQueries = () => listRequests.map((url) => url.searchParams.get("q"));

describe("contacts page empty states", () => {
  test("loads connector availability only while the create dialog is open", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() => expect(contactNames(ui).length).toBe(2));
    expect(connectorRequests.length).toBe(0);

    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.contacts.newContact }),
      );
    });
    await testing.waitFor(() => expect(connectorRequests.length).toBe(1));
    await testing.waitFor(() => expect(availabilityRequests.length).toBe(1));
    expect(unexpected).toEqual([]);
  });

  test("a search that matches nothing names the query, not the first-use screen", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );

    await typeAndSettle(ui, "  arbitration  ");

    await testing.waitFor(() =>
      expect(hasText(ui, missLine("arbitration"))).toBe(true),
    );
    expect(emptyStateKind(ui)).toBe("no-matches");
    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(false);
    expect(contactNames(ui)).toEqual([]);
    // The request carries the query as it ran: trimmed.
    expect(sentQueries()).toEqual([null, "arbitration"]);
    expect(unexpected).toEqual([]);
  });

  test("the empty state's clear search brings the contacts back and empties the field", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );
    await typeAndSettle(ui, "arbitration");
    await testing.waitFor(() =>
      expect(hasText(ui, missLine("arbitration"))).toBe(true),
    );

    // The search field's own clear shares the label; take the empty state's.
    const emptyState = ui.container.querySelector("[data-collection-empty]");
    expect(emptyState === null).toBe(false);
    const clear = testing
      .within(emptyState instanceof HTMLElement ? emptyState : ui.container)
      .getByRole("button", { name: messages.common.clearSearch });
    await testing.act(async () => {
      testing.fireEvent.click(clear);
    });

    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );
    expect(inputValue(searchBox(ui))).toBe("");
    // Focus is back in the field for the next query.
    expect(document.activeElement === searchBox(ui)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(hasText(ui, missLine("arbitration"))).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("CSV actions export only the selection and leave it checked", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await ui.findAllByRole("checkbox");
    const downloads: string[] = [];
    const capture = (event: MouseEvent) => {
      if (event.target instanceof HTMLAnchorElement && event.target.download) {
        event.preventDefault();
        downloads.push(event.target.download);
      }
    };
    document.addEventListener("click", capture);
    try {
      for (const [index, item] of BOTH.entries()) {
        const box = ui.getByRole("checkbox", {
          name: messages.contacts.selectContact.replace(
            "{name}",
            () => item.displayName,
          ),
        });
        await testing.act(async () => {
          testing.fireEvent.click(box);
        });
        const buttons = ui.getAllByRole("button", {
          name: messages.workspaces.views.exportCsv,
        });
        expect(buttons).toHaveLength(2);
        await testing.act(async () => {
          const button = buttons.at(index);
          if (!button) {
            return;
          }
          testing.fireEvent.click(button);
        });
        await testing.waitFor(() => expect(downloads).toHaveLength(index + 1));
        expect(ui.queryAllByRole("checkbox", { checked: true })).toHaveLength(
          index + 1,
        );
      }
    } finally {
      document.removeEventListener("click", capture);
    }
    expect(downloads).toEqual([
      "contacts-selected.csv",
      "contacts-selected.csv",
    ]);
    expect(exportsRequested).toEqual([
      { contactIds: [KROUPA.id] },
      { contactIds: [KROUPA.id, DVORAK.id] },
    ]);
    expect(unexpected).toEqual([]);
  });

  test("selection offers Open only for a single contact and clears as a group", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(ui.queryAllByRole("checkbox").length).toBe(BOTH.length),
    );
    const selection = () =>
      ui.container.querySelector('[data-slot="floating-selection-bar"]');
    expect(selection() === null).toBe(true);
    for (const [index, item] of BOTH.entries()) {
      const box = ui.getByRole("checkbox", {
        name: messages.contacts.selectContact.replace(
          "{name}",
          () => item.displayName,
        ),
      });
      await testing.act(async () => {
        testing.fireEvent.click(box);
      });
      expect(selection()?.querySelector("a")?.getAttribute("href")).toBe(
        index === 0 ? `/contacts/${KROUPA.id}` : undefined,
      );
    }
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.common.clearSelection }),
      );
    });
    expect(selection() === null).toBe(true);
    expect(ui.queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
  });

  test("a blank search sends no query and keeps the contacts listed", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );

    await typeAndSettle(ui, "   ");

    expect(inputValue(searchBox(ui))).toBe("   ");
    expect(contactNames(ui)).toEqual([KROUPA.displayName, DVORAK.displayName]);
    expect(sentQueries()).toEqual([null]);
    expect(emptyStateKind(ui)).toBeNull();
    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("a blank search over no contacts shows the first-use screen, not a miss", async () => {
    serve([]);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(hasText(ui, messages.contacts.emptyTitle)).toBe(true),
    );

    await typeAndSettle(ui, "   ");

    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(ui.container.textContent.includes(MISS_PREFIX)).toBe(false);
    expect(sentQueries().every((query) => query === null)).toBe(true);
    expect(sentQueries().length > 0).toBe(true);
    expect(unexpected).toEqual([]);
  });
});

const clickButton = async (label: string) => {
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: label }),
    );
  });
};
const editField = async (input: HTMLElement, value: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(input, { target: { value } });
  });
};
const openCreation = async (requests: ContactRequests) => {
  serve(BOTH, requests);
  const ui = await openContacts();
  await testing.waitFor(() => expect(contactNames(ui).length).toBe(2));
  await clickButton(messages.contacts.newContact);
};
const submitWith = (field: HTMLElement) => {
  const form = field.closest("form");
  if (!form) {
    throw new TypeError("Contact form missing");
  }
  testing.fireEvent.submit(form);
};
const textField = (name: string) =>
  testing.screen.getByRole("textbox", { name });
const company = () => textField(messages.common.organizationName);
const display = () => textField(messages.common.displayName);
const registration = () =>
  testing.screen.getByPlaceholderText(messages.contacts.create.icoPlaceholder);
const startLookup = async () => {
  await clickButton(messages.contacts.type.organization);
  await testing.screen.findByPlaceholderText(
    messages.contacts.create.icoPlaceholder,
  );
  await editField(registration(), "12345678");
  await clickButton(messages.contacts.create.aresLookup);
};
const hit = (name: string, id: string) =>
  Response.json({
    type: "lookup",
    hit: { id, name, address: { line1: `${name} Avenue` } },
  });

const MembershipStatus = () => {
  const role = useQuery(roleOptions);
  const member = useQuery(activeMemberOptions);
  return (
    <output>
      {role.status}/{member.status}
    </output>
  );
};

test.each([412, 500])(
  "an open contact keeps typed words across a %i membership refresh",
  async (status) => {
    const client = createClient();
    const sessionIn = (activeOrganizationId: string) => ({
      user: { ...MEMBER_SESSION.user, id: user.id },
      session: {
        ...MEMBER_SESSION.session,
        userId: user.id,
        activeOrganizationId,
      },
    });
    const original = user.activeOrganizationId;
    const office = "Novak Legal";
    client.setQueryData(sessionOptions.queryKey, sessionIn(original));
    let failing = false;
    const writes: unknown[] = [];
    const refused = (read: boolean) =>
      status === 412
        ? Response.json(
            { code: PAGE_MEMBER_CHANGED_CODE, message: "Refused" },
            {
              status,
              headers: {
                [SESSION_REFUSED_HEADER]: read
                  ? SESSION_REFUSED_FOR_PAGE_READ
                  : SESSION_REFUSED_FOR_PAGE,
              },
            },
          )
        : Response.json({ message: "Unavailable" }, { status });
    const failures: string[] = [];
    let attempts = 0;
    serve(BOTH, {
      auth: (path) => {
        if (path.endsWith("/get-session")) {
          return Response.json(
            sessionIn(failing && status === 412 ? "other" : original),
          );
        }
        if (path === "/api/auth/organization/list") {
          return Response.json([
            {
              id: original,
              name: office,
              slug: "novak",
              createdAt: MEMBER_SESSION.user.createdAt,
            },
            {
              id: "other",
              name: "Other Office",
              slug: "other",
              createdAt: MEMBER_SESSION.user.createdAt,
            },
          ]);
        }
        if (failing) {
          failures.push(path);
          return refused(true);
        }
        return Response.json(
          path.endsWith("/get-active-member-role")
            ? { role: "owner" }
            : {
                id: "member",
                userId: user.id,
                organizationId: original,
                role: "owner",
                billingAccess: false,
                createdAt: MEMBER_SESSION.user.createdAt,
                user,
              },
        );
      },
      create: async (body) => {
        attempts++;
        if (failing) {
          return refused(false);
        }
        writes.push(body);
        return Response.json(DVORAK);
      },
    });
    const stop = installPageDocument(client, testPageHost());
    const hide = installPageHeldNotice(client);
    claimPageForSession(client);
    try {
      testing.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <QueryClientProvider client={client}>
            <MembershipStatus />
          </QueryClientProvider>
          <PageNoticeSlot />
          <ToastProvider closeLabel="Close notification" />
        </IntlProvider>,
      );
      const ui = await openContacts(client);
      await testing.waitFor(() => expect(contactNames(ui).length).toBe(2));
      await testing.screen.findByText("success/success");
      await clickButton(messages.contacts.newContact);
      const field = textField(messages.contacts.fields.firstName);
      await editField(field, "Nina");
      const refresh = async () =>
        await Promise.all([
          client.refetchQueries({ queryKey: roleOptions.queryKey }),
          client.refetchQueries({ queryKey: activeMemberOptions.queryKey }),
        ]);
      failing = true;
      await testing.act(async () => {
        await refresh();
      });
      await testing.screen.findByText("error/error");
      const contactDialog = () =>
        testing.within(
          testing.screen.getByRole("dialog", {
            name: messages.contacts.newContact,
          }),
        );
      const notice = messages.session.otherOrganization;
      if (status === 412) {
        await findPageNotice(
          contactDialog(),
          notice.stillShown.replace("{organization}", () => office),
        );
      }
      expect(failures.toSorted()).toEqual([
        "/api/auth/organization/get-active-member",
        "/api/auth/organization/get-active-member-role",
      ]);
      expect(field.isConnected).toBe(true);
      expect(inputValue(field)).toBe("Nina");
      await testing.act(async () => submitWith(field));
      await testing.waitFor(() => expect(attempts).toBe(1));
      if (status === 412) {
        await findPageNotice(
          contactDialog(),
          notice.unsavedUntilSwitchBack.replace("{organization}", () => office),
        );
        expect(contactDialog().getByText(notice.title)).toBeDefined();
      }
      await testing.waitFor(() =>
        expect(field.closest("fieldset")?.disabled).toBe(false),
      );
      expect(writes).toEqual([]);
      expect(inputValue(field)).toBe("Nina");
      failing = false;
      await testing.act(async () => {
        await client.query({ ...sessionOptions, staleTime: 0 });
        await refresh();
      });
      await testing.screen.findByText("success/success");
      await testing.act(async () => submitWith(field));
      await testing.waitFor(() => expect(field.isConnected).toBe(false));
      expect(attempts).toBe(2);
      expect(writes).toEqual([
        { type: "person", firstName: "Nina", displayName: "Nina" },
      ]);
    } finally {
      hide();
      stop();
      await testing.act(async () => stellaToast.dismiss());
    }
  },
);

test("a lower role takes away contact creation immediately", async () => {
  const client = createClient();
  serve(BOTH);
  await openContacts(client);
  await clickButton(messages.contacts.newContact);
  const field = textField(messages.contacts.fields.firstName);
  await editField(field, "Nina");
  testing.act(() => {
    client.setQueryData(roleOptions.queryKey, "external");
  });
  await testing.waitFor(() => expect(field.isConnected).toBe(false));
  expect(
    testing.screen.queryByRole("button", {
      name: messages.contacts.newContact,
    }),
  ).toBeNull();
});

test("a new contact stays with its organization through sign-in and selection", async () => {
  const stored = new Map<string | null, unknown>();
  await openCreation({
    create: async (body, organization) => {
      stored.set(organization, body);
      return Response.json(DVORAK);
    },
  });
  const firstName = () => textField(messages.contacts.fields.firstName);
  const original = user.activeOrganizationId;
  const shown = { user, session: { activeOrganizationId: original } };
  setPageHost(testPageHost({ isTypedTextHeld }));
  try {
    claimPage({ userId: user.id, organizationId: original });
    expect(isTypedTextHeld()).toBe(false);
    await editField(firstName(), "Nina");
    for (const activeOrganizationId of [null, "other", original]) {
      const current = await readSessionForPage({
        read: async () => ({ user, session: { activeOrganizationId } }),
        shown: () => shown,
      });
      expect(current?.session.activeOrganizationId).toBe(original);
      expect(inputValue(firstName())).toBe("Nina");
    }
    await testing.act(async () => submitWith(firstName()));
    await testing.waitFor(() =>
      expect(stored.get(original)).toMatchObject({ firstName: "Nina" }),
    );
    expect(stored.size).toBe(1);
    await testing.waitFor(() =>
      expect(testing.screen.queryByRole("dialog") === null).toBe(true),
    );
    expect(isTypedTextHeld()).toBe(false);
  } finally {
    setPageHost(null);
  }
});

test("creating a contact holds the draft and portaled choices through refusal, corrected retry and list refresh", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const refresh = Promise.withResolvers<undefined>();
  const sent: unknown[] = [];
  let refreshing = false;
  let reads = 0;
  await openCreation({
    create: async (body) => {
      sent.push(body);
      return await (sent.length === 1 ? first.promise : second.promise);
    },
    refresh: async () => {
      if (refreshing) {
        reads++;
        await refresh.promise;
      }
    },
  });
  const firstName = textField(messages.contacts.fields.firstName);
  await editField(firstName, "Nina");
  const picker = testing.screen.getByRole("combobox", {
    name: messages.contacts.fields.nationalities,
  });
  await testing.act(async () => {
    picker.focus();
  });
  expect(testing.screen.queryByRole("listbox") !== null).toBe(true);
  await testing.act(async () => {
    submitWith(firstName);
    submitWith(firstName);
  });
  await testing.waitFor(() =>
    expect(sent).toEqual([
      { type: "person", firstName: "Nina", displayName: "Nina" },
    ]),
  );
  expect(firstName.closest("fieldset")?.disabled).toBe(true);
  expect(firstName.closest("fieldset")?.hasAttribute("inert")).toBe(true);
  expect(picker.getAttribute("aria-expanded")).toBe("false");
  await editField(firstName, "Later");
  expect(inputValue(firstName)).toBe("Nina");
  await clickButton(messages.common.cancel);
  await clickButton(messages.common.cancel);
  expect(firstName.isConnected).toBe(true);
  first.resolve(Response.json({ message: "Refused" }, { status: 400 }));
  await testing.waitFor(() =>
    expect(firstName.closest("fieldset")?.disabled).toBe(false),
  );
  expect(inputValue(firstName)).toBe("Nina");
  expect(picker.getAttribute("aria-expanded")).toBe("false");
  await editField(firstName, "Marta");
  await testing.act(async () => {
    submitWith(firstName);
  });
  await testing.waitFor(() =>
    expect(sent.at(1)).toEqual({
      type: "person",
      firstName: "Marta",
      displayName: "Marta",
    }),
  );
  refreshing = true;
  second.resolve(Response.json(DVORAK));
  await testing.waitFor(() => expect(reads).toBeGreaterThan(0));
  expect(firstName.closest("fieldset")?.disabled).toBe(true);
  await editField(firstName, "Another");
  expect(inputValue(firstName)).toBe("Marta");
  refresh.resolve(undefined);
  await testing.waitFor(() => expect(firstName.isConnected).toBe(false));
  expect(sent).toHaveLength(2);
  expect(unexpected).toEqual([]);
});

test("a new contact saved without a connection keeps its form open to people and goes out only when saved again", async () => {
  let isConnected = false;
  let refused = 0;
  let created = 0;
  await openCreation({
    create: async () => {
      if (!isConnected) {
        refused += 1;
        return await Promise.reject<Response>(new TypeError("Failed to fetch"));
      }
      created += 1;
      return Response.json(DVORAK);
    },
  });
  const firstName = textField(messages.contacts.fields.firstName);
  await editField(firstName, "Nina");
  try {
    onlineManager.setOnline(false);
    await testing.act(async () => submitWith(firstName));
    await testing.waitFor(() => {
      expect(refused).toBe(1);
      expect(firstName.closest("fieldset")?.disabled).toBe(false);
    });
    expect(inputValue(firstName)).toBe("Nina");
    isConnected = true;
    await testing.act(async () => onlineManager.setOnline(true));
    expect(created).toBe(0);
    await testing.act(async () => submitWith(firstName));
    await testing.waitFor(() => expect(firstName.isConnected).toBe(false));
    expect(created).toBe(1);
  } finally {
    onlineManager.setOnline(true);
  }
});

describe("a new contact whose page is left while it saves", () => {
  /** A server that keeps one contact per request key and answers when told. */
  const leaveWhileSaving = async () => {
    const answers: PromiseWithResolvers<Response>[] = [];
    const stored = new Set<string | null>();
    serve(BOTH, {
      create: async (_body, _organization, key) => {
        stored.add(key);
        const answer = Promise.withResolvers<Response>();
        answers.push(answer);
        return await answer.promise;
      },
    });
    const client = createClient();
    testing.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ToastProvider closeLabel="Close notification" />
      </IntlProvider>,
    );
    const firstName = () => textField(messages.contacts.fields.firstName);
    const open = async () => {
      const ui = await openContacts(client);
      await testing.waitFor(() => expect(contactNames(ui).length).toBe(2));
      await clickButton(messages.contacts.newContact);
      return ui;
    };
    const save = async () => {
      await editField(firstName(), "Nina");
      await testing.act(async () => submitWith(firstName()));
    };
    const first = await open();
    await save();
    await testing.waitFor(() => expect(answers.length).toBe(1));
    first.unmount();
    return { answers, firstName, open, save, stored };
  };
  const isFormDisabled = (field: HTMLElement) =>
    field.closest("fieldset")?.disabled;

  afterEach(async () => {
    await testing.act(async () => stellaToast.dismiss());
  });

  test("is not saved a second time from the form opened again, and says when it is saved", async () => {
    const { answers, firstName, open, save, stored } = await leaveWhileSaving();
    await open();
    await save();
    expect(isFormDisabled(firstName())).toBe(true);
    expect(answers.length).toBe(1);
    await testing.act(async () =>
      answers.at(0)?.resolve(Response.json(KROUPA)),
    );
    await testing.screen.findByText(messages.success.contactCreated);
    await testing.waitFor(() =>
      expect(isFormDisabled(firstName())).toBe(false),
    );
    expect(stored.size).toBe(1);
  });

  test("is one contact when its answer was lost and it is saved again", async () => {
    const { answers, firstName, open, save, stored } = await leaveWhileSaving();
    await testing.act(async () =>
      answers.at(0)?.reject(new TypeError("Failed to fetch")),
    );
    await testing.screen.findByText(messages.common.networkError);
    await open();
    await testing.waitFor(() =>
      expect(isFormDisabled(firstName())).toBe(false),
    );
    await save();
    const field = firstName();
    await testing.waitFor(() => expect(answers.length).toBe(2));
    expect(stored.size).toBe(1);
    await testing.act(async () =>
      answers.at(1)?.resolve(Response.json(KROUPA)),
    );
    await testing.waitFor(() => expect(field.isConnected).toBe(false));
  });
});

test("an empty new contact asks for a name where one is typed, and makes the display name itself", async () => {
  const sent: unknown[] = [];
  await openCreation({
    create: async (body) => {
      sent.push(body);
      return Response.json(KROUPA);
    },
  });
  const invalid = (input: HTMLElement) =>
    input.getAttribute("aria-invalid") === "true";
  const firstName = textField(messages.contacts.fields.firstName);
  await testing.act(async () => {
    submitWith(firstName);
  });
  await testing.screen.findByText(messages.contacts.create.personNameRequired);
  expect(invalid(firstName)).toBe(true);
  expect(invalid(display())).toBe(false);

  await editField(textField(messages.contacts.fields.lastName), "Nováková");
  await editField(display(), "");
  await testing.act(async () => {
    submitWith(firstName);
  });
  await testing.waitFor(() =>
    expect(sent).toEqual([
      { type: "person", lastName: "Nováková", displayName: "Nováková" },
    ]),
  );
  expect(unexpected).toEqual([]);
});

test("an older registry lookup cannot replace edited company fields or attach a stale billing address", async () => {
  const pending = Promise.withResolvers<Response>();
  const sent: unknown[] = [];
  const requests: (string | null)[] = [];
  await openCreation({
    lookup: async (ico) => {
      requests.push(ico);
      return await pending.promise;
    },
    create: async (body) => {
      sent.push(body);
      return Response.json(KROUPA);
    },
  });
  await startLookup();
  await testing.waitFor(() => expect(requests).toEqual(["12345678"]));
  await editField(company(), "Firm");
  await editField(display(), "Firm alias");
  await testing.act(async () => {
    pending.resolve(hit("Old firm", "12345678"));
    await pending.promise;
  });
  expect(inputValue(company())).toBe("Firm");
  expect(inputValue(display())).toBe("Firm alias");
  await testing.act(async () => {
    submitWith(company());
  });
  await testing.waitFor(() =>
    expect(sent).toEqual([
      {
        type: "organization",
        organizationName: "Firm",
        displayName: "Firm alias",
        registrationNumber: "12345678",
      },
    ]),
  );
  expect(unexpected).toEqual([]);
});

test("discarding a registry lookup allows the same registration in a new draft and only the new result applies", async () => {
  const old = Promise.withResolvers<Response>();
  const fresh = Promise.withResolvers<Response>();
  let calls = 0;
  const sent: unknown[] = [];
  await openCreation({
    lookup: async () => await (++calls === 1 ? old.promise : fresh.promise),
    create: async (body) => {
      sent.push(body);
      return Response.json(KROUPA);
    },
  });
  await startLookup();
  await testing.waitFor(() => expect(calls).toBe(1));
  const previous = registration();
  await clickButton(messages.common.cancel);
  await clickButton(messages.common.cancel);
  await testing.waitFor(() => expect(previous.isConnected).toBe(false));
  await clickButton(messages.contacts.newContact);
  await startLookup();
  await testing.waitFor(() => expect(calls).toBe(2));
  fresh.resolve(hit("Fresh firm", "12345678"));
  await testing.waitFor(() => expect(inputValue(company())).toBe("Fresh firm"));
  await testing.act(async () => {
    old.resolve(hit("Old firm", "12345678"));
    await old.promise;
  });
  expect(inputValue(company())).toBe("Fresh firm");
  await testing.act(async () => {
    submitWith(company());
  });
  await testing.waitFor(() =>
    expect(sent).toEqual([
      {
        type: "organization",
        organizationName: "Fresh firm",
        displayName: "Fresh firm",
        registrationNumber: "12345678",
        billingAddress: { line1: "Fresh firm Avenue" },
      },
    ]),
  );
  expect(unexpected).toEqual([]);
});

test("returning to a registration and starting a save retires both pending lookups", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const saved = Promise.withResolvers<Response>();
  const sent: unknown[] = [];
  let calls = 0;
  await openCreation({
    lookup: async () => await (++calls === 1 ? first.promise : second.promise),
    create: async (body) => {
      sent.push(body);
      return await saved.promise;
    },
  });
  await startLookup();
  await testing.waitFor(() => expect(calls).toBe(1));
  await editField(registration(), "12345679");
  await editField(registration(), "12345678");
  await testing.act(async () => {
    first.resolve(hit("Earlier firm", "12345678"));
    await first.promise;
  });
  expect(inputValue(company())).toBe("");
  await editField(company(), "Manual firm");
  await clickButton(messages.contacts.create.aresLookup);
  await testing.waitFor(() => expect(calls).toBe(2));
  await testing.act(async () => {
    submitWith(company());
  });
  await testing.waitFor(() => expect(sent).toHaveLength(1));
  await testing.act(async () => {
    second.resolve(hit("Late firm", "12345678"));
    await second.promise;
  });
  expect(inputValue(company())).toBe("Manual firm");
  expect(inputValue(display())).toBe("Manual firm");
  saved.resolve(Response.json(KROUPA));
  await testing.waitFor(() =>
    expect(testing.screen.queryByRole("dialog") === null).toBe(true),
  );
  expect(unexpected).toEqual([]);
});
