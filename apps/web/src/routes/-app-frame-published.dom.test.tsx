import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({ url: "http://localhost:3000/published" });
Object.assign(import.meta.env, { VITE_PUBLIC_KNOWLEDGE_ENABLED: "true" });

const ACCEPTED_USE = {
  status: "accepted",
  statementVersion: "fixture",
  termsVersion: "fixture",
  acceptedAt: "2026-01-01T00:00:00.000Z",
} as const;

type Session = typeof MEMBER_SESSION | null;
let sessionAnswer = Promise.withResolvers<Session>();
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (pathname.endsWith("/get-session")) {
      return Response.json(await sessionAnswer.promise);
    }
    if (pathname.endsWith("/professional-use")) {
      return Response.json(ACCEPTED_USE);
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { renderToString } = await import("react-dom/server");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { professionalUseOptions } = await import("@/lib/auth-queries");
const { useClientAuthStatus } = await import("@/hooks/use-client-auth-status");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");

afterEach(() => {
  cleanup();
  sessionAnswer = Promise.withResolvers();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const PUBLISHED = "Published list";
const NEXT_PUBLISHED = "Published entry";
const MEMBER_ONLY = "The organization's skills";

const frames = {
  member: ({
    children,
    user,
  }: {
    children: ReactElement;
    user: AuthenticatedUser;
  }) => (
    <section aria-label={user.activeOrganizationId ?? undefined} dir="ltr">
      {children}
    </section>
  ),
  public: ({ children }: { children: ReactElement }) => (
    <section aria-label={messages.navigation.knowledge}>{children}</section>
  ),
};

/** Who the frame knows is visiting. */
const Visitor = () => <output>{useClientAuthStatus().status}</output>;

const createPages = async (path: string) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(
    professionalUseOptions(MEMBER_SESSION.session.userId).queryKey,
    ACCEPTED_USE,
  );
  const rootRoute = router.createRootRoute({
    component: () => (
      <>
        <Visitor />
        <AppFrameHost frames={frames}>
          <router.Outlet />
        </AppFrameHost>
      </>
    ),
  });
  const knowledgeRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "knowledge",
    staticData: { appFrame: APP_FRAME_SCOPE.knowledge },
  });
  const publishedRoute = router.createRoute({
    getParentRoute: () => knowledgeRoute,
    path: "/published",
    staticData: { appFrame: APP_FRAME_SCOPE.published },
    component: () => (
      <>
        <h1>{PUBLISHED}</h1>
        <input aria-label={messages.common.search} dir="ltr" />
      </>
    ),
  });
  const nextRoute = router.createRoute({
    getParentRoute: () => knowledgeRoute,
    path: "/published/next",
    staticData: { appFrame: APP_FRAME_SCOPE.published },
    component: () => <h1>{NEXT_PUBLISHED}</h1>,
  });
  const memberOnlyRoute = router.createRoute({
    getParentRoute: () => knowledgeRoute,
    path: "/member",
    component: () => <h1>{MEMBER_ONLY}</h1>,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      knowledgeRoute.addChildren([publishedRoute, nextRoute, memberOnlyRoute]),
    ]),
  });
  await appRouter.load();
  return {
    appRouter,
    queryClient,
    page: (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <router.RouterProvider router={appRouter} />
        </QueryClientProvider>
      </IntlProvider>
    ),
  };
};

const visitorIs = async (session: Session) => {
  await waitFor(() => {
    expect(screen.getByRole("status").textContent).toBe(
      session === null ? "anonymous" : "authenticated",
    );
  });
};

const answerSession = async (session: Session) => {
  expect(screen.getByRole("status").textContent).toBe("checking");
  await act(async () => {
    sessionAnswer.resolve(session);
    await sessionAnswer.promise;
  });
  await visitorIs(session);
};

test("the server sends a published page in full and a member's as its loading view", async () => {
  const published = await createPages("/published");
  expect(renderToString(published.page)).toContain(PUBLISHED);
  const memberOnly = await createPages("/member");
  const html = renderToString(memberOnly.page);
  expect(html).toContain('data-slot="pending-sidebar"');
  expect(html).not.toContain(MEMBER_ONLY);
  expect(html).not.toContain(`aria-label="${messages.navigation.knowledge}"`);
});

test.each([
  { visitor: "a member", session: MEMBER_SESSION },
  { visitor: "a visitor without an account", session: null },
])("$visitor keeps the published page they opened", async ({ session }) => {
  const { page } = await createPages("/published");
  render(page);
  const search = screen.getByRole("textbox");
  fireEvent.change(search, { target: { value: "lease" } });

  await answerSession(session);

  // The same field, not a new one that happens to look like it.
  await screen.findByDisplayValue("lease");
  expect(screen.getByRole("textbox")).toBe(search);
});

test("a member's next page is in their own frame", async () => {
  const { appRouter, page } = await createPages("/published");
  render(page);
  await answerSession(MEMBER_SESSION);
  await act(async () => {
    await appRouter.navigate({ href: "/published/next" });
  });

  const heading = await screen.findByRole("heading", { name: NEXT_PUBLISHED });
  expect(heading.closest("section")?.getAttribute("aria-label")).toBe(
    MEMBER_SESSION.session.activeOrganizationId,
  );
});

test("a visitor who signs in on the page gets it in their own frame", async () => {
  const { page, queryClient } = await createPages("/published");
  render(page);
  await answerSession(null);
  await screen.findByLabelText(messages.navigation.knowledge);

  sessionAnswer = Promise.withResolvers();
  sessionAnswer.resolve(MEMBER_SESSION);
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: sessionOptions.queryKey });
  });

  await screen.findByLabelText(MEMBER_SESSION.session.activeOrganizationId);
  expect(screen.queryByLabelText(messages.navigation.knowledge)).toBeNull();
  expect(screen.getByRole("heading", { name: PUBLISHED })).toBeTruthy();
});

test("a member's page never shows in the visitors' frame", async () => {
  const { page } = await createPages("/member");
  render(page);
  expect(screen.queryByText(MEMBER_ONLY)).toBeNull();
  expect(screen.queryByLabelText(messages.navigation.knowledge)).toBeNull();

  await answerSession(MEMBER_SESSION);

  const heading = await screen.findByRole("heading", { name: MEMBER_ONLY });
  expect(heading.closest("section")?.getAttribute("aria-label")).toBe(
    MEMBER_SESSION.session.activeOrganizationId,
  );
});
