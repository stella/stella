import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { PAGE_ORGANIZATION_HEADER } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

const PAGE = "/settings/organization/general";
GlobalRegistrator.register({ url: `http://localhost:3000${PAGE}` });

const ORGANIZATION_NAME = "Novak Legal";
const MEMBER_READ = "/v1/workspaces/navigation";
const ARCHIVE_READ = "/v1/organizations/audit-export";
const NOTE_WRITE = "/v1/notes";
const OTHER_PAGE = "/settings/organization/members";

const sessionIn = (activeOrganizationId: string | null) => ({
  ...MEMBER_SESSION,
  session: { ...MEMBER_SESSION.session, activeOrganizationId },
});

/** What the server holds; the member's reads need an active organization. */
let stored: ReturnType<typeof sessionIn> | null = sessionIn("org_1");
let requests: string[] = [];
/** Lets the server answer a note it has saved. */
let answerNote: Promise<unknown> = Promise.resolve();
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    switch (pathname) {
      case "/api/auth/organization/delete":
        stored = sessionIn(null);
        return Response.json({ id: "org_1" });
      case "/api/auth/get-session":
        return Response.json(stored);
      case MEMBER_READ:
      case ARCHIVE_READ:
        return typeof stored?.session.activeOrganizationId === "string"
          ? Response.json({ latest: null })
          : Response.json({ message: "Sign in to continue." }, { status: 401 });
      case NOTE_WRITE:
        if (
          request.headers.get(PAGE_ORGANIZATION_HEADER) !==
          stored?.session.activeOrganizationId
        ) {
          return Response.json(
            {},
            {
              status: 412,
              headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
            },
          );
        }
        await answerNote;
        return Response.json({});
      default:
        throw new TypeError(`Unexpected request: ${pathname}`);
    }
  },
  { preconnect: originalFetch.preconnect },
);

const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useMutation, useQuery } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { finishPageMove } = await import("@/lib/account/page-hold");
const { endPageHoldOnNavigation, installPageHold } =
  await import("@/lib/account/page-hold-install");
const { setPageMember } = await import("@/lib/account/page-member");
const { sessionFetch } = await import("@/lib/account/session-fetch");
const { refreshAuthQueries, sessionOptions } =
  await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");
const { installSessionCacheGuard } = await import("@/lib/session-cache-guard");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");
const { OrganizationDangerZone } =
  await import("@/routes/_protected.settings/organization/-components/organization-danger-zone");

beforeEach(() => {
  stored = sessionIn("org_1");
  requests = [];
  answerNote = Promise.resolve();
});
afterEach(() => {
  stellaToast.dismiss();
  cleanup();
  setPageMember(null);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** A sidebar in small: it follows the address and reads the member's data. */
const MemberFrame = ({
  children,
  user,
}: {
  children: ReactElement;
  user: AuthenticatedUser;
}) => {
  const href = router.useRouterState({
    select: ({ location }) => location.href,
  });
  const { status } = useQuery({
    queryKey: ["navigation", user.activeOrganizationId, user.id],
    queryFn: async ({ signal }) => {
      const response = await fetch(`http://localhost:3001${MEMBER_READ}`, {
        signal,
      });
      return response.status;
    },
  });
  return (
    <AuthenticatedUserProvider user={user}>
      <nav aria-label={user.activeOrganizationId}>
        {href} {status}
      </nav>
      {children}
    </AuthenticatedUserProvider>
  );
};
const frames = {
  member: MemberFrame,
  public: ({ children }: { children: ReactElement }) => children,
};

/** A form in small: what is typed lives in it until it is saved. */
const NoteForm = () => {
  const { mutate } = useMutation({
    mutationFn: async () => {
      const { ok } = await sessionFetch(`http://localhost:3001${NOTE_WRITE}`, {
        method: "POST",
        timeout: { type: "total", ms: 5000 },
      });
      return ok;
    },
    onSuccess: (saved) => {
      stellaToast.add({ title: saved ? "Note saved" : "Note refused" });
    },
  });
  return (
    <>
      <input aria-label="Note" dir="ltr" />
      <button type="button" onClick={() => mutate()}>
        {messages.common.save}
      </button>
    </>
  );
};

const mount = async () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(sessionOptions.queryKey, sessionIn("org_1"));
  const installed = [
    installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    }),
    installSessionExpiredNotice(queryClient),
    installPageHold(queryClient, { isAuthFlowPage: () => false }),
  ];
  const uninstallGuard = () => {
    for (const uninstall of installed) {
      uninstall();
    }
  };
  const rootRoute = router.createRootRoute({
    beforeLoad: finishPageMove,
    component: () => (
      <AppFrameHost frames={frames}>
        <router.Outlet />
      </AppFrameHost>
    ),
  });
  const protectedRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
    staticData: { appFrame: APP_FRAME_SCOPE.member },
    beforeLoad: async () => {
      const session = await queryClient.query(sessionOptions);
      if (!session?.session.activeOrganizationId) {
        router.redirect({ to: "/auth/organization", throw: true });
        return panic("The redirect did not throw.");
      }
      return {
        user: {
          id: session.user.id,
          activeOrganizationId: session.session.activeOrganizationId,
          email: session.user.email,
          name: session.user.name,
          image: null,
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        } satisfies AuthenticatedUser,
      };
    },
  });
  const generalRoute = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: PAGE,
    component: () => (
      <>
        <NoteForm />
        <OrganizationDangerZone
          isOwner
          organizationId="org_1"
          organizationName={ORGANIZATION_NAME}
          onSuccess={async () => {
            await refreshAuthQueries(queryClient);
            await appRouter.navigate({ to: "/" });
          }}
        />
      </>
    ),
  });
  const otherRoute = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: OTHER_PAGE,
    component: () => <h1>{messages.common.members}</h1>,
  });
  const homeRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    staticData: { appFrame: APP_FRAME_SCOPE.none },
    component: () => <router.Navigate to="/auth/organization" replace />,
  });
  const organizationRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/auth/organization",
    staticData: { appFrame: APP_FRAME_SCOPE.none },
    component: () => <h1>{messages.onboarding.orgTitle}</h1>,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [PAGE] }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      protectedRoute.addChildren([generalRoute, otherRoute]),
      homeRoute,
      organizationRoute,
    ]),
  });
  installed.push(endPageHoldOnNavigation(appRouter));
  await appRouter.load();
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ToastProvider closeLabel="Close notification">
            <router.RouterProvider router={appRouter} />
          </ToastProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => {
    expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
    expect(queryClient.isFetching()).toBe(0);
    expect(appRouter.state.status).toBe("idle");
  });
  return { appRouter, queryClient, uninstallGuard };
};

const nameYourTeam = async () =>
  await screen.findByRole("heading", {
    name: messages.onboarding.orgTitle,
  });

test("deleting the organization asks nothing more on its behalf", async () => {
  const { uninstallGuard } = await mount();
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.deleteOrganization }),
  );
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: ORGANIZATION_NAME },
  });
  requests = [];
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.admin.deleteOrganization,
    }),
  );

  await nameYourTeam();
  expect(screen.getByText(messages.admin.organizationDeleted)).toBeDefined();
  expect(requests).toEqual([
    "/api/auth/organization/delete",
    "/api/auth/get-session",
  ]);
  uninstallGuard();
});

type Mounted = Awaited<ReturnType<typeof mount>>;

test.each([
  {
    how: "found by a read",
    change: async ({ queryClient }: Mounted) => {
      await queryClient.query({ ...sessionOptions, staleTime: 0 });
    },
  },
  {
    how: "chosen on this page",
    change: async ({ appRouter, queryClient }: Mounted) => {
      await refreshAuthQueries(queryClient);
      await appRouter.invalidate();
    },
  },
])("another organization $how brings its own frame", async ({ change }) => {
  const mounted = await mount();
  stored = sessionIn("org_2");
  requests = [];
  await change(mounted);

  await screen.findByRole("navigation", { name: "org_2" });
  expect(screen.queryByRole("navigation", { name: "org_1" })).toBeNull();
  expect(requests.filter((path) => path === MEMBER_READ)).toHaveLength(1);
  mounted.uninstallGuard();
});

test("a session found without an organization leads to naming one", async () => {
  const { queryClient, uninstallGuard } = await mount();
  stored = sessionIn(null);
  requests = [];
  await queryClient.query({ ...sessionOptions, staleTime: 0 });

  await nameYourTeam();
  expect(requests).toEqual(["/api/auth/get-session"]);
  uninstallGuard();
});

test("an expired session leaves the page and what was typed on it", async () => {
  const { queryClient, uninstallGuard } = await mount();
  fireEvent.change(screen.getByLabelText("Note"), {
    target: { value: "Call the registry" },
  });
  stored = null;
  await queryClient.query({ ...sessionOptions, staleTime: 0 });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
  uninstallGuard();
});

const typeNote = () => {
  fireEvent.change(screen.getByLabelText("Note"), {
    target: { value: "Call the registry" },
  });
};
const saveNote = () => {
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
};
const noteWrites = () => requests.filter((path) => path === NOTE_WRITE).length;
const rereadSession = async ({ queryClient }: Mounted) => {
  await queryClient.query({ ...sessionOptions, staleTime: 0 });
};

test("an open form goes with the organization it was opened in", async () => {
  const mounted = await mount();
  typeNote();
  stored = sessionIn("org_2");
  await rereadSession(mounted);

  await screen.findByRole("navigation", { name: "org_2" });
  expect(screen.getByLabelText("Note")).toHaveProperty("value", "");
  mounted.uninstallGuard();
});

test("a refused save leaves the page, what was typed on it and nothing on its way", async () => {
  const mounted = await mount();
  typeNote();
  stored = sessionIn("org_2");
  saveNote();
  await screen.findByText("Note refused");
  expect(noteWrites()).toBe(1);

  await rereadSession(mounted);
  saveNote();
  await waitFor(() => expect(mounted.queryClient.isMutating()).toBe(0));
  expect(noteWrites()).toBe(1);
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();

  // Opened again, its organization takes the same text.
  stored = sessionIn("org_1");
  await rereadSession(mounted);
  saveNote();
  await screen.findByText("Note saved");
  expect(noteWrites()).toBe(2);
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
  mounted.uninstallGuard();
});

test("the page after a refused save shows the organization that is open", async () => {
  const mounted = await mount();
  stored = sessionIn("org_2");
  saveNote();
  await screen.findByText("Note refused");
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();

  await mounted.appRouter.navigate({ to: OTHER_PAGE });
  await screen.findByRole("heading", { name: messages.common.members });
  await screen.findByRole("navigation", { name: "org_2" });
  expect(screen.queryByRole("navigation", { name: "org_1" })).toBeNull();
  mounted.uninstallGuard();
});

test("a save that ran is shown as done before the page follows the browser", async () => {
  const mounted = await mount();
  const answer = Promise.withResolvers<undefined>();
  answerNote = answer.promise;
  saveNote();
  await waitFor(() => expect(noteWrites()).toBe(1));
  stored = sessionIn("org_2");
  const reading = rereadSession(mounted);
  await waitFor(() => expect(requests).toContain("/api/auth/get-session"));
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();

  answer.resolve(undefined);
  await reading;
  await screen.findByText("Note saved");
  await screen.findByRole("navigation", { name: "org_2" });
  mounted.uninstallGuard();
});
