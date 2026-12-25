import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { PROFESSIONAL_USE_STATUS } from "@stll/api-contract/professional-use";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge/library" });
const originalFetch = globalThis.fetch;
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { roleOptions } = await import("@/lib/auth-queries");
const { LibraryPage } = await import("./library.page");

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const user = {
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: MEMBER_SESSION.user.email,
  id: MEMBER_SESSION.user.id,
  image: null,
  name: MEMBER_SESSION.user.name,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const COLLECTION_A = "019a0000-0000-7000-8000-00000000000a";
const COLLECTION_B = "019a0000-0000-7000-8000-00000000000b";

const bookOf = (title: string, id: string) => ({
  id,
  organizationId: user.activeOrganizationId,
  title,
  authors: [],
  workKind: "commentary",
  language: null,
  jurisdiction: null,
  primaryActEli: null,
  createdByUserId: null,
  createdAt: "2026-03-16T08:30:00.000Z",
  updatedAt: "2026-03-16T08:30:00.000Z",
  collectionIds: [],
  editions: [],
});

const collectionOf = (name: string, id: string) => ({
  id,
  organizationId: user.activeOrganizationId,
  name,
  parentId: null,
  createdAt: "2026-03-16T08:30:00.000Z",
  updatedAt: "2026-03-16T08:30:00.000Z",
});

type MountOptions = {
  /** Answers the collection list; two shelves otherwise. */
  collections?: () => Response | Promise<Response>;
  counted: number;
  /** Answers the book list; everything else is an empty library. */
  works: (query: URLSearchParams) => Response | Promise<Response>;
};

const twoShelves = () =>
  Response.json({
    items: [
      collectionOf("Shelf A", COLLECTION_A),
      collectionOf("Shelf B", COLLECTION_B),
    ],
    truncated: false,
  });

const mountPage = async ({
  collections = twoShelves,
  counted,
  works,
}: MountOptions) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (url.pathname.endsWith("/professional-use")) {
        return Response.json({ status: PROFESSIONAL_USE_STATUS.accepted });
      }
      switch (url.pathname) {
        case "/v1/library/works":
          return await works(url.searchParams);
        case "/v1/library/counts":
          return Response.json({
            all: counted,
            commentaries: counted,
            references: 0,
            processing: 0,
            unfiled: counted,
            jurisdictions: [],
            collections: [],
          });
        case "/v1/library/collections":
          return await collections();
        default:
          return Response.json({ items: [], nextCursor: null });
      }
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  const app = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/knowledge/library"],
    }),
    isServer: false,
    routeTree: router.createRootRoute({ component: LibraryPage }),
  });
  await app.load();
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
              <router.RouterProvider router={app} />
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
};

const FIRST = bookOf("First book", "019a0000-0000-7000-8000-000000000001");
const SECOND = bookOf("Second book", "019a0000-0000-7000-8000-000000000002");

test("the books of one collection never stand under another", async () => {
  const answerB = Promise.withResolvers<Response>();
  await mountPage({
    counted: 2,
    works: async (query) =>
      query.get("collection") === COLLECTION_B
        ? await answerB.promise
        : Response.json({ items: [FIRST], nextCursor: null }),
  });
  fireEvent.click(await screen.findByText("Shelf A"));
  await screen.findByText("First book");
  fireEvent.click(screen.getByText("Shelf B"));
  await waitFor(() =>
    expect(screen.queryByText("First book") === null).toBe(true),
  );
  answerB.resolve(Response.json({ items: [SECOND], nextCursor: null }));
  await screen.findByText("Second book");
});

test("a next page that fails says so and can be asked for again", async () => {
  let failures = 1;
  await mountPage({
    counted: 2,
    works: (query) => {
      if (query.get("cursor") === null) {
        return Response.json({ items: [FIRST], nextCursor: "next" });
      }
      if (failures > 0) {
        failures -= 1;
        return Response.json(
          { code: "internal", message: "Unavailable" },
          { status: 500 },
        );
      }
      return Response.json({ items: [SECOND], nextCursor: null });
    },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.loadMore }),
  );
  await screen.findByText(messages.common.loadFailed);
  expect(screen.getByText("First book")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: messages.common.retry }));
  await screen.findByText("Second book");
  expect(screen.queryByText(messages.common.loadFailed)).toBeNull();
});

test("a count of zero hides no book that arrived", async () => {
  await mountPage({
    counted: 0,
    works: () => Response.json({ items: [FIRST], nextCursor: null }),
  });
  await screen.findByText("First book");
  expect(
    screen.queryByText(messages.internalLibrary.dropEmptyTitle),
  ).toBeNull();
});

test("collections still loading are not shown as a library without any", async () => {
  const answer = Promise.withResolvers<Response>();
  await mountPage({
    collections: async () => await answer.promise,
    counted: 1,
    works: () => Response.json({ items: [FIRST], nextCursor: null }),
  });
  await screen.findByText("First book");
  const rail = within(
    screen.getByRole("complementary", {
      name: messages.internalLibrary.collectionsHeading,
    }),
  );
  expect(rail.getByRole("status").textContent).toBe(messages.common.loading);
  expect(
    rail.queryByText(messages.internalLibrary.collectionsEmptyHint),
  ).toBeNull();

  answer.resolve(Response.json({ items: [], truncated: false }));
  await rail.findByText(messages.internalLibrary.collectionsEmptyHint);
  expect(rail.queryByRole("status")).toBeNull();
});

test("collections that failed to load say so and can be asked for again", async () => {
  let failures = 1;
  await mountPage({
    collections: () => {
      if (failures > 0) {
        failures -= 1;
        return Response.json(
          { code: "internal", message: "Unavailable" },
          { status: 500 },
        );
      }
      return twoShelves();
    },
    counted: 1,
    works: () => Response.json({ items: [FIRST], nextCursor: null }),
  });
  const failed = within(await screen.findByRole("alert"));
  expect(
    screen.queryByText(messages.internalLibrary.collectionsEmptyHint),
  ).toBeNull();
  fireEvent.click(failed.getByRole("button", { name: messages.common.retry }));
  await screen.findByText("Shelf A");
  expect(screen.queryByRole("alert")).toBeNull();
});
