import { type ReactElement, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { PAGE_ORGANIZATION_HEADER } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { WEB_ROOT_SIGNED_IN_PATH } from "@stll/api-contract/web-root";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import {
  MEMBER_SESSION,
  memberSessionFor,
} from "@/lib/account/auth-session.test-fixtures";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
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
/** The server cannot say who is signed in. */
let isSessionDown = false;
let requests: string[] = [];
/** The documents the page asked for. */
let opened: string[] = [];

const installed: (() => void)[] = [];
/** Lets the server answer a note it has saved. */
let noteSaves = 0;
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
      case "/api/auth/sign-out":
        stored = null;
        return Response.json({ success: true });
      case "/api/auth/get-session":
        return isSessionDown
          ? Response.json({}, { status: 503 })
          : Response.json(stored);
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
        noteSaves += 1;
        await answerNote;
        return Response.json({});
      default:
        throw new TypeError(`Unexpected request: ${pathname}`);
    }
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useMutation, useQuery } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { DialogTranslations } = await import("@/i18n/provider");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { leaveOpenWork } = await import("@/hooks/settle-open-work");
const { detached } = await import("@/lib/detached");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { claimPageForSession, endPageHoldOnNavigation, installPageDocument } =
  await import("@/lib/account/page-document-install");
const { leaveOrganizationPage } = await import("@/lib/account/session-change");
const { useSignOut } = await import("@/hooks/use-sign-out");
const { Dialog } = await import("@stll/ui/dialog");
const { Form } = await import("@stll/ui/form");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { sendPageMove } = await import("@/lib/account/page-document");
const { holdStepUntilAnswered } = await import("@/lib/account/held-step");
const { offerNoticePlace, pageNotices } =
  await import("@/lib/account/page-notices");
const { installSessionChangeListener } =
  await import("@/lib/account/session-change-listener");
const { SESSION_CHANGE } = await import("@/lib/account/session-signal");
const { endSessionPage } = await import("@/lib/account/session-document");
const { sessionFetch } = await import("@/lib/account/session-fetch");
const { refreshAuthQueries } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");
const { isAuthFlowPathname } = await import("@/lib/redirect");
const { showNoticeOfPreviousDocument } =
  await import("@/lib/account/next-document-notice");
const { installSessionCacheGuard, requireFreshDocument } =
  await import("@/lib/session-cache-guard");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");
const { OrganizationDangerZone } =
  await import("@/routes/_protected.settings/organization/-components/organization-danger-zone");

beforeEach(() => {
  stored = sessionIn("org_1");
  isSessionDown = false;
  requests = [];
  opened = [];

  noteSaves = 0;
  answerNote = Promise.resolve();
});
afterEach(async () => {
  document.documentElement.hidden = false;
  stellaToast.dismiss();
  cleanup();
  for (const uninstall of installed.splice(0)) {
    uninstall();
  }
  // A page that opened the next document is still leaving, which a browser
  // forgets together with the page. The next test starts with nothing left.
  await leaveOpenWork(async () => await Promise.resolve());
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

const PasswordDialog = () => {
  const { mutate } = useSignOut();
  const [value, setValue] = useState("");
  return (
    <DialogTranslations>
      <Dialog open>
        <Form dirty={value !== ""}>
          <input
            aria-label="Password"
            type="password"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <button type="button" onClick={() => mutate()}>
            {messages.common.signOut}
          </button>
        </Form>
      </Dialog>
    </DialogTranslations>
  );
};

const mount = async (extra?: ReactElement) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(sessionOptions.queryKey, sessionIn("org_1"));
  const openDocument = (href: string) => {
    opened.push(href);
  };
  installed.push(
    installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => openDocument(PAGE),
      reloadDocumentAt: openDocument,
    }),
    installSessionExpiredNotice(queryClient),
    installPageDocument(
      queryClient,
      testPageHost({
        openDocument: async (href) => {
          openDocument(href);
          await new Promise<never>(() => {
            // As in the browser, the page left behind never hears back.
          });
        },
        isTypedTextHeld,
      }),
    ),
  );
  const rootRoute = router.createRootRoute({
    beforeLoad: async ({ abortController, location }) => {
      await requireFreshDocument({
        queryClient,
        location,
      });
      if (!isAuthFlowPathname(location.pathname)) {
        await holdStepUntilAnswered(
          async () => await queryClient.query(sessionOptions),
          abortController.signal,
        );
        claimPageForSession(queryClient);
      }
    },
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
        {extra}
        <OrganizationDangerZone
          isOwner
          organizationId="org_1"
          organizationName={ORGANIZATION_NAME}
          onSuccess={leaveOrganizationPage}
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
    path: WEB_ROOT_SIGNED_IN_PATH,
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
  const { unmount } = render(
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
  return { appRouter, queryClient, unmount };
};

test("deleting the organization asks nothing more on its behalf", async () => {
  await mount();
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

  await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
  expect(requests).toEqual(["/api/auth/organization/delete"]);
  // The document it opened confirms it, once.
  showNoticeOfPreviousDocument();
  await screen.findByText(messages.admin.organizationDeleted);
  stellaToast.dismiss();
  await waitFor(() =>
    expect(
      screen.queryByText(messages.admin.organizationDeleted) === null,
    ).toBe(true),
  );
  showNoticeOfPreviousDocument();
  expect(screen.queryByText(messages.admin.organizationDeleted)).toBeNull();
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
    how: "told of by another tab",
    change: async ({ appRouter, queryClient }: Mounted) => {
      await refreshAuthQueries(queryClient);
      await appRouter.invalidate();
    },
  },
])(
  "another organization $how leaves the page and what was typed on it",
  async ({ change }) => {
    const mounted = await mount();
    typeNote();
    stored = sessionIn("org_2");
    await change(mounted);

    expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
    expect(screen.queryByRole("navigation", { name: "org_2" })).toBeNull();
    expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
    expect(opened).toEqual([]);
  },
);

test("a session found without an organization leads to naming one", async () => {
  const { queryClient } = await mount();
  stored = sessionIn(null);
  requests = [];
  await queryClient.query({ ...sessionOptions, staleTime: 0 });

  // The new document leads there; nothing is asked for on the way.
  await waitFor(() => expect(opened.length).toBeGreaterThan(0));
  expect(requests).toEqual(["/api/auth/get-session"]);
});

const hearSignOutElsewhere = (queryClient: Mounted["queryClient"]) =>
  installSessionChangeListener(queryClient, {
    listen: (signal) => {
      signal(SESSION_CHANGE.signedOut);
      return () => undefined;
    },
    onRestore: () => () => undefined,
    isHidden: () => true,
    onVisible: () => () => undefined,
    endPage: endSessionPage,
    reloadDocument: () => {
      opened.push(PAGE);
    },
  });

const fillPassword = () => {
  expect(isTypedTextHeld()).toBe(false);
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "draft" },
  });
  expect(isTypedTextHeld()).toBe(true);
};

test.each([
  "another person",
  "another organization",
  "sign-out here",
  "sign-out elsewhere",
])("a dirty password field ends with its visitor after %s", async (change) => {
  const mounted = await mount(<PasswordDialog />);
  const { queryClient } = mounted;
  fillPassword();
  if (change === "sign-out here") {
    const navigate = spyOn(mounted.appRouter, "navigate").mockImplementation(
      async () => {
        expect(document.documentElement.hidden).toBe(true);
      },
    );
    try {
      fireEvent.click(screen.getByText(messages.common.signOut));
      await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
      const destination = navigate.mock.calls.at(0)?.[0];
      expect(destination?.to).toBe("/auth");
      expect(destination?.reloadDocument).toBe(true);
      expect(
        requests.filter((path) => path === "/api/auth/sign-out"),
      ).toHaveLength(1);
      // A full document navigation disposes the old React root.
      mounted.unmount();
    } finally {
      navigate.mockRestore();
    }
  } else {
    await act(async () => {
      if (change === "sign-out elsewhere") {
        stored = null;
        installed.push(hearSignOutElsewhere(queryClient));
      } else {
        if (change === "another person") {
          stored = memberSessionFor({
            userId: "user_2",
            locale: "en",
            sessionId: "session_2",
          });
        } else {
          await sendPageMove(async () => Response.json({ id: "org_2" }));
          stored = sessionIn("org_2");
        }
        await rereadSession(mounted);
      }
    });
  }
  if (change.startsWith("sign-out")) {
    expect(document.documentElement.hidden).toBe(true);
  }
  expect(document.querySelector('input[type="password"]') === null).toBe(true);
  expect(isTypedTextHeld()).toBe(false);
});

test("a session without an organization leaves the page with typed text on it", async () => {
  const mounted = await mount(<PasswordDialog />);
  typeNote();
  fillPassword();
  stored = sessionIn(null);
  await act(async () => {
    await rereadSession(mounted);
    await mounted.appRouter.invalidate();
  });

  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
  expect(screen.getByDisplayValue("draft")).toBeDefined();
  expect(opened).toEqual([]);
});

test("an expired session leaves the page and what was typed on it", async () => {
  const { queryClient } = await mount();
  fireEvent.change(screen.getByLabelText("Note"), {
    target: { value: "Call the registry" },
  });
  stored = null;
  await queryClient.query({ ...sessionOptions, staleTime: 0 });
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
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

test("a refused save leaves the page and what was typed on it", async () => {
  const mounted = await mount();
  typeNote();
  stored = sessionIn("org_2");
  saveNote();
  await screen.findByText("Note refused");
  expect(noteWrites()).toBe(1);

  await rereadSession(mounted);
  saveNote();
  await waitFor(() => expect(noteWrites()).toBe(2));
  await waitFor(() => expect(mounted.queryClient.isMutating()).toBe(0));
  expect(noteSaves).toBe(0);
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();

  // Opened again, its organization takes the same text.
  stored = sessionIn("org_1");
  await rereadSession(mounted);
  saveNote();
  await screen.findByText("Note saved");
  expect(noteSaves).toBe(1);
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();
});

test("the page after a refused save is a new document", async () => {
  const mounted = await mount();
  stored = sessionIn("org_2");
  saveNote();
  await screen.findByText("Note refused");
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();

  detached(mounted.appRouter.navigate({ to: OTHER_PAGE }), "test.navigate");
  await waitFor(() => expect(opened).toEqual([OTHER_PAGE]));
  expect(screen.queryByRole("navigation", { name: "org_2" })).toBeNull();
});

test("a save that ran is shown as done on the page that sent it", async () => {
  const mounted = await mount();
  const answer = Promise.withResolvers<undefined>();
  answerNote = answer.promise;
  saveNote();
  await waitFor(() => expect(noteWrites()).toBe(1));
  stored = sessionIn("org_2");
  await rereadSession(mounted);
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();

  answer.resolve(undefined);
  await screen.findByText("Note saved");
  expect(screen.getByRole("navigation", { name: "org_1" })).toBeDefined();
});

test("a sign-out in another tab covers the page of a step that waits, and a late answer opens nothing", async () => {
  const { appRouter, queryClient } = await mount();
  installed.push(offerNoticePlace());
  typeNote();
  isSessionDown = true;
  await queryClient.invalidateQueries({
    queryKey: sessionOptions.queryKey,
    refetchType: "none",
  });
  const step = appRouter.navigate({ href: OTHER_PAGE });
  await waitFor(() =>
    expect(pageNotices.getState().step?.action !== undefined).toBe(true),
  );
  const tryAgain = pageNotices.getState().step?.action?.onClick;
  expect(screen.getByDisplayValue("Call the registry")).toBeDefined();

  stored = null;
  await act(async () => {
    installed.push(hearSignOutElsewhere(queryClient));
    await Promise.resolve();
  });
  expect(document.documentElement.hidden).toBe(true);
  await waitFor(() =>
    expect(screen.queryByDisplayValue("Call the registry") === null).toBe(true),
  );
  expect(pageNotices.getState().step).toBeNull();

  isSessionDown = false;
  stored = sessionIn("org_1");
  await act(async () => {
    tryAgain?.();
    await step;
  });
  expect(
    screen.queryByRole("heading", { name: messages.common.members }),
  ).toBeNull();
});
