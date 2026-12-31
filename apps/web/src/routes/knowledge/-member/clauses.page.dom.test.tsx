import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { PROFESSIONAL_USE_STATUS } from "@stll/api-contract/professional-use";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/clauses" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ClausesPage } = await import("./clauses.page");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const CLAUSES = ["Lease term", "Late payment", "Governing law"].map(
  (title, index) => ({
    id: `${String(index)}1111111-1111-4111-8111-111111111111`,
    title,
    preview: `Opening words for ${title}`,
    categoryId: null,
    currentVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  }),
);

/** The clause library over a server that answers a search once released. */
const mountPage = (stored: typeof CLAUSES = CLAUSES) => {
  const answer = deferred<undefined>();
  const searches: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname.endsWith("/get-active-member-role")) {
        return Response.json({ role: "owner" });
      }
      if (url.pathname === "/v1/me/professional-use") {
        return Response.json({
          acceptedAt: "2026-10-01T00:00:00.000Z",
          statementVersion: "2026-10",
          termsVersion: "2026-10",
          status: PROFESSIONAL_USE_STATUS.accepted,
        });
      }
      if (url.pathname.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (url.pathname === "/v1/clause-categories") {
        return Response.json({ categories: [] });
      }
      const q = url.searchParams.get("q");
      if (q !== null) {
        searches.push(q);
        await answer.promise;
      }
      return Response.json({
        items: stored.filter(({ title }) =>
          title.toLowerCase().includes(q ?? ""),
        ),
        nextCursor: null,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const { session, user } = MEMBER_SESSION;
  const root = createRootRoute({
    component: () => (
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: session.activeOrganizationId,
          email: user.email,
          id: session.userId,
          image: undefined,
          name: user.name,
          preferredName: undefined,
          timezoneId: user.timezoneId,
          wordEditShortcut: undefined,
        }}
      >
        <Outlet />
      </AuthenticatedUserProvider>
    ),
  });
  const knowledge = createRoute({
    getParentRoute: () => root,
    path: "/knowledge",
  });
  const clauses = createRoute({
    component: ClausesPage,
    getParentRoute: () => knowledge,
    path: "/clauses",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/knowledge/clauses"] }),
    routeTree: root.addChildren([knowledge.addChildren([clauses])]),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <PendingTextIntlScope formattingLocale="en">
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
              <RouterProvider router={router} />
            </TooltipProvider>
          </FormattingProvider>
        </PendingTextIntlScope>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { release: () => answer.resolve(undefined), searches };
};

const field = () => screen.getByRole("searchbox");

test("a search keeps the page, its field and the typed text while it is read", async () => {
  const { release, searches } = mountPage();
  await waitFor(() => screen.getByText("Lease term"));
  expect(screen.getByText("Opening words for Lease term")).toBeTruthy();
  expect(screen.queryByText("Version 1")).toBeNull();
  const typed = field();
  fireEvent.change(typed, { target: { value: "late" } });
  await waitFor(() => expect(searches).toEqual(["late"]));

  // The very same field: a page swapped for its loading view would lose both
  // the caret and the text.
  expect(field()).toBe(typed);
  expect(field()).toHaveProperty("value", "late");
  expect(screen.queryByText("Lease term")).not.toBeNull();

  await act(async () => {
    release();
    await Promise.resolve();
  });
  await waitFor(() =>
    expect(screen.queryByText("Lease term") === null).toBe(true),
  );
  expect(screen.queryByText("Late payment")).not.toBeNull();
  expect(field()).toBe(typed);
});

test("a search with no match offers the way back to every clause", async () => {
  const { release } = mountPage();
  release();
  await waitFor(() => screen.getByText("Lease term"));
  fireEvent.change(field(), { target: { value: "arbitration" } });
  await waitFor(() =>
    expect(screen.queryByText("Lease term") === null).toBe(true),
  );
  // Not the screen of an organization that has no clause yet.
  expect(screen.queryByText(messages.clauses.emptyDescription)).toBeNull();

  const clears = screen.getAllByRole("button", { name: "Clear search" });
  fireEvent.click(clears.at(-1) ?? document.body);
  await waitFor(() => screen.getByText("Lease term"));
  expect(field()).toHaveProperty("value", "");
});

test("before the first clause there is nothing to search, sort or create twice", async () => {
  mountPage([]);
  await waitFor(() => screen.getByText(messages.clauses.emptyDescription));

  expect(screen.queryAllByRole("searchbox").length).toBe(0);
  expect(screen.queryAllByText(messages.clauses.allCategories).length).toBe(0);
  // One way to write a clause, not a second one in a bar above it.
  expect(
    screen.queryAllByRole("button", { name: messages.clauses.createClause })
      .length,
  ).toBe(1);
});
