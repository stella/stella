import { useState } from "react";
import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, TaggedError } from "better-result";
import { afterAll, expect, test } from "bun:test";
import fc from "fast-check";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

// Two tabs of one browser, each with the app's session handling, frame host and
// error page, against one server session. People sign in and out, change
// organizations, type and wait in any order; whatever they do, a tab shows only
// what its session's member may see, keeps typed text through an expired
// session, and never ends on a loading picture.

const PAGE = "/settings/organization/general";
GlobalRegistrator.register({ url: `http://localhost:3000${PAGE}` });

const MEMBERS = {
  novak: ["novak-one", "novak-two"],
  svoboda: ["svoboda-one"],
} as const;
type Member = keyof typeof MEMBERS;
type SignedIn = { member: Member; organizationId: string | null };
type Place = "page" | "sign-in" | "organization" | "error" | "loading";
type Note = { text: string; owner: string };

type Server = {
  session: SignedIn | null;
  /** The session that expired; `null` once somebody signed out by choice. */
  expired: SignedIn | null;
  guardFails: boolean;
};
let server: Server = { session: null, expired: null, guardFails: false };

class RefusedReadError extends TaggedError("RefusedReadError")<{
  message: string;
}> {}

const sessionBody = ({ member, organizationId }: SignedIn) => ({
  session: {
    ...MEMBER_SESSION.session,
    id: `session-${member}`,
    userId: member,
    activeOrganizationId: organizationId,
  },
  user: { ...MEMBER_SESSION.user, id: member, name: member },
});

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    await Promise.resolve();
    const { session, guardFails } = server;
    if (pathname === "/api/auth/get-session") {
      return Response.json(session === null ? null : sessionBody(session));
    }
    if (!session?.organizationId) {
      return Response.json(
        { message: "Sign in to continue." },
        { status: 401 },
      );
    }
    switch (pathname) {
      case "/api/auth/organization/get-active-member-role":
        return Response.json({ role: "owner" });
      case "/v1/guard":
        return guardFails
          ? Response.json({ message: "Unavailable" }, { status: 500 })
          : Response.json("admitted");
      case "/v1/page":
      case "/v1/navigation":
        return Response.json(
          `Data of ${session.member} in ${session.organizationId}`,
        );
      default:
        return panic(`Unexpected request: ${pathname}`);
    }
  },
  { preconnect: originalFetch.preconnect },
);

const testing = await import("@testing-library/react");
const {
  CancelledError,
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useSuspenseQuery,
} = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { DefaultErrorComponent } = await import("@/components/route-components");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { installSessionChangeListener } =
  await import("@/lib/account/session-change-listener");
const {
  listenForSessionChange,
  SESSION_CHANGE,
  SESSION_CHANNEL_NAME,
  signalSessionChange,
} = await import("@/lib/account/session-signal");
const { RouteErrorLifecycleProvider } =
  await import("@/lib/analytics/route-error-lifecycle-context");
const { refreshAuthQueries, roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider, useAuthenticatedUser } =
  await import("@/lib/authenticated-user-context");
const { isAuthFlowPathname } = await import("@/lib/redirect");
const { installSessionCacheGuard, requireFreshDocument } =
  await import("@/lib/session-cache-guard");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");

// Reads tell their observers in the same task, so a flush sees all of it.
notifyManager.setScheduler(queueMicrotask);

afterAll(async () => {
  notifyManager.setScheduler(defaultScheduler);
  testing.cleanup();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const read = async (path: string, signal: AbortSignal): Promise<string> => {
  const response = await fetch(`http://localhost:3001${path}`, { signal });
  if (!response.ok) {
    throw new RefusedReadError({ message: String(response.status) });
  }
  const body: unknown = await response.json();
  return String(body);
};
type Owner = Pick<AuthenticatedUser, "id" | "activeOrganizationId">;
const ownedRead = (path: string, { id, activeOrganizationId }: Owner) => ({
  queryKey: [path, activeOrganizationId, id],
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    await read(path, signal),
});

const Page = () => {
  const user = useAuthenticatedUser();
  const { data } = useSuspenseQuery(ownedRead("/v1/page", user));
  const { data: role } = useSuspenseQuery(roleOptions);
  // Held by the page, so every key pressed renders it and its reads again.
  const [note, setNote] = useState("");
  return (
    <main>
      <p>
        {data} {role}
      </p>
      <input
        aria-label="Note"
        data-owner={`${user.id} ${user.activeOrganizationId}`}
        dir="ltr"
        onChange={(event) => setNote(event.target.value)}
        value={note}
      />
    </main>
  );
};

const MemberFrame = ({
  children,
  user,
}: {
  children: ReactElement;
  user: AuthenticatedUser;
}) => {
  const { data } = useQuery(ownedRead("/v1/navigation", user));
  return (
    <AuthenticatedUserProvider user={user}>
      <nav>{data}</nav>
      {children}
    </AuthenticatedUserProvider>
  );
};
const frames = {
  member: MemberFrame,
  public: ({ children }: { children: ReactElement }) => children,
};

const lifecycle = {
  caught: () => undefined,
  routeResolved: () => undefined,
  retryStarted: async () => undefined,
  shown: () => undefined,
  updateInspectorState: () => undefined,
} satisfies RouteErrorLifecycleController;

type DocumentOptions = {
  href: string;
  tabId: string;
  reload: (href: string) => void;
};

/** One loaded document: its cache, its router and what the app installs. */
const createDocument = ({ href, tabId, reload }: DocumentOptions) => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const rootRoute = router.createRootRoute({
    beforeLoad: async ({ location }) => {
      // Named with a fragment, so the page reloads through `reloadDocumentAt`.
      await requireFreshDocument({
        queryClient,
        location: {
          pathname: location.pathname,
          hash: "note",
          publicHref: location.href,
        },
      });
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
      if (session === null) {
        router.redirect({ to: "/auth", throw: true });
        return panic("The redirect did not throw.");
      }
      const { activeOrganizationId } = session.session;
      if (!activeOrganizationId) {
        router.redirect({ to: "/auth/organization", throw: true });
        return panic("The redirect did not throw.");
      }
      const user = {
        id: session.user.id,
        activeOrganizationId,
        email: session.user.email,
        name: session.user.name,
        image: null,
        preferredName: null,
        timezoneId: "UTC",
        wordEditShortcut: null,
      } satisfies AuthenticatedUser;
      await queryClient.query(ownedRead("/v1/guard", user));
      return { user };
    },
  });
  const authPage = (path: "/auth" | "/auth/organization", place: Place) =>
    router.createRoute({
      getParentRoute: () => rootRoute,
      path,
      staticData: { appFrame: APP_FRAME_SCOPE.none },
      component: () => <h1 data-place={place}>{place}</h1>,
    });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [href] }),
    isServer: false,
    defaultErrorComponent: DefaultErrorComponent,
    routeTree: rootRoute.addChildren([
      protectedRoute.addChildren([
        router.createRoute({
          getParentRoute: () => protectedRoute,
          path: PAGE,
          component: Page,
        }),
      ]),
      authPage("/auth", "sign-in"),
      authPage("/auth/organization", "organization"),
    ]),
  });
  const reloadHere = () => reload(appRouter.state.location.href);
  const uninstallGuard = installSessionCacheGuard(queryClient, {
    isAuthFlowPage: () => isAuthFlowPathname(appRouter.state.location.pathname),
    reloadDocument: reloadHere,
    reloadDocumentAt: reload,
  });
  const uninstallListener = installSessionChangeListener(queryClient, {
    listen: (onSignal) => listenForSessionChange(onSignal, tabId),
    onRestore: () => () => undefined,
    isHidden: () => false,
    onVisible: () => () => undefined,
    reloadDocument: reloadHere,
  });
  return {
    appRouter,
    queryClient,
    ui: (
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <RouteErrorLifecycleProvider controller={lifecycle}>
              <router.RouterProvider router={appRouter} />
            </RouteErrorLifecycleProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    ),
    close: () => {
      uninstallListener();
      uninstallGuard();
      queryClient.clear();
    },
  };
};

/** Whose page this is, as the page and its reads name them. */
const ownerOf = ({ member, organizationId }: SignedIn) =>
  `${member} ${String(organizationId)}`;

const createTab = (id: string) => {
  const container = document.createElement("div");
  document.body.append(container);
  let unmount: () => void = () => undefined;
  let current: ReturnType<typeof createDocument> | undefined;
  let note: Note | null = null;
  let reloadedOverPage = false;
  const input = () =>
    container.querySelector<HTMLInputElement>("main input[data-owner]");
  const load = (href: string) => {
    unmount();
    container.replaceChildren();
    current?.close();
    const opened = createDocument({
      href,
      tabId: id,
      reload: (to) => {
        // A page still there would ask the person to confirm the reload.
        if (server.session === null && input() !== null) {
          reloadedOverPage = true;
        }
        queueMicrotask(() => {
          if (current === opened) {
            load(to);
          }
        });
      },
    });
    current = opened;
    const root = document.createElement("div");
    container.append(root);
    unmount = testing.render(opened.ui, { container: root }).unmount;
  };
  const loaded = () => current ?? panic("The tab has no document");
  return {
    id,
    load,
    loaded,
    input,
    /** What the member typed here, while nothing took their page away. */
    note: () => note,
    expectNote: (expected: Note | null) => {
      note = expected;
    },
    retry: () =>
      testing
        .within(container)
        .queryByRole("button", { name: messages.common.tryAgain }),
    text: () => container.textContent,
    reloadedOverPage: () => reloadedOverPage,
    place(): Place {
      if (input() !== null) {
        return "page";
      }
      const place =
        container.querySelector<HTMLElement>("[data-place]")?.dataset["place"];
      if (place === "sign-in" || place === "organization") {
        return place;
      }
      return this.retry() === null ? "loading" : "error";
    },
    remove: () => {
      unmount();
      current?.close();
      container.remove();
    },
  };
};
type Tab = ReturnType<typeof createTab>;

const TAB_INDEXES = [0, 1] as const;
type TabIndex = (typeof TAB_INDEXES)[number];
type Step =
  | { type: "expire" }
  | {
      type: "read" | "open" | "sign-out" | "switch" | "delete" | "retry";
      tab: TabIndex;
    }
  | { type: "sign-in"; tab: TabIndex; member: Member }
  | { type: "guard"; fails: boolean }
  /** A tab running another version of the app; nobody here can read its note. */
  | { type: "other-version"; signsOut: boolean }
  | { type: "write"; tab: TabIndex; text: string };
type ScheduledStep = { step: Step; settles: boolean };

const FLUSHED_TASKS = 8;

/** What a tab posts whose version of the app this one does not know. */
const postUnreadableNote = () => {
  const channel = new BroadcastChannel(SESSION_CHANNEL_NAME);
  const post = channel.postMessage.bind(channel);
  post({ type: "session-changed", sender: "tab-of-another-version" });
  channel.close();
};

const createBrowser = () => {
  const tabs = [createTab("tab-0"), createTab("tab-1")] as const;
  /** Documents with work under way; one that is gone takes its work along. */
  const working: ReturnType<Tab["loaded"]>[] = [];

  const atRest = () =>
    tabs.every((tab) => {
      const loaded = tab.loaded();
      return (
        !working.includes(loaded) &&
        loaded.queryClient.isFetching() === 0 &&
        loaded.appRouter.state.status === "idle" &&
        tab.place() !== "loading"
      );
    });
  // Only inside act() does React finish what came in, so each look at the tabs
  // follows a flush of its own.
  const settle = async (): Promise<void> => {
    await testing.waitFor(
      async () => {
        await testing.act(async () => {
          for (let task = 0; task < FLUSHED_TASKS; task += 1) {
            await nextMacrotask();
          }
        });
        expect(atRest()).toBe(true);
      },
      { interval: 1 },
    );
  };

  /** What a person sets off; the tabs go on with it while others act. */
  const start = (tab: Tab, work: () => Promise<void>) => {
    const loaded = tab.loaded();
    working.push(loaded);
    void (async () => {
      try {
        await work();
      } catch (error) {
        // A person's own read or change that another one overtook.
        if (!(error instanceof CancelledError)) {
          throw error;
        }
      } finally {
        working.splice(working.indexOf(loaded), 1);
      }
    })();
  };
  /** A page that is no longer its owner's takes what they typed with it. */
  const keepNotesOf = (owner: string | null) => {
    for (const tab of tabs) {
      if (tab.note()?.owner !== owner) {
        tab.expectNote(null);
      }
    }
  };
  const sessionWritten = (tab: Tab, goOn: () => Promise<void>) => {
    start(tab, async () => {
      const opened = tab.loaded();
      // Tells the other tabs itself. Here the note comes from neither tab, so
      // the one that wrote the session hears it too.
      await refreshAuthQueries(opened.queryClient);
      if (tab.loaded() === opened) {
        await goOn();
      }
    });
  };

  const act = (step: Exclude<Step, { type: "expire" | "write" }>) => {
    if (step.type === "guard") {
      server.guardFails = step.fails;
      return;
    }
    if (step.type === "other-version") {
      if (step.signsOut) {
        server.session = null;
        server.expired = null;
      }
      if (server.session === null) {
        keepNotesOf(null);
      }
      postUnreadableNote();
      return;
    }
    const tab = tabs[step.tab];
    const { appRouter, queryClient } = tab.loaded();
    switch (step.type) {
      case "read":
        start(tab, async () => {
          await queryClient.query({ ...sessionOptions, staleTime: 0 });
        });
        return;
      case "open":
        tab.expectNote(null);
        start(tab, async () => {
          await appRouter.navigate({ to: PAGE });
        });
        return;
      case "sign-out":
        server.session = null;
        server.expired = null;
        keepNotesOf(null);
        tab.load("/auth");
        signalSessionChange(SESSION_CHANGE.signedOut, tab.id);
        return;
      case "sign-in": {
        const session = {
          member: step.member,
          organizationId: MEMBERS[step.member][0],
        };
        server.session = session;
        server.expired = null;
        tab.expectNote(null);
        keepNotesOf(ownerOf(session));
        start(tab, async () => {
          await appRouter.navigate({ to: "/auth" });
          if (tab.loaded().appRouter !== appRouter) {
            return;
          }
          sessionWritten(tab, async () => {
            await appRouter.navigate({ to: PAGE });
          });
        });
        return;
      }
      case "switch":
      case "delete": {
        const { session } = server;
        if (session === null || tab.place() !== "page") {
          return;
        }
        const organizations = MEMBERS[session.member];
        server.session = {
          member: session.member,
          organizationId:
            step.type === "delete"
              ? null
              : (organizations.find((id) => id !== session.organizationId) ??
                session.organizationId),
        };
        keepNotesOf(ownerOf(server.session));
        sessionWritten(tab, async () => {
          await appRouter.invalidate();
        });
        return;
      }
      case "retry": {
        const retry = tab.retry();
        if (retry !== null) {
          testing.fireEvent.click(retry);
        }
        return;
      }
      default:
        step satisfies never;
        panic("Unhandled step");
    }
  };

  const perform = async ({ step, settles }: ScheduledStep) => {
    switch (step.type) {
      // Time passes before a session expires and while a person writes.
      case "expire":
        await settle();
        server.expired = server.session ?? server.expired;
        server.session = null;
        return;
      case "write": {
        await settle();
        const tab = tabs[step.tab];
        const input = tab.input();
        if (input !== null) {
          testing.fireEvent.change(input, { target: { value: step.text } });
          tab.expectNote({
            text: step.text,
            owner: input.dataset["owner"] ?? panic("The page names no owner"),
          });
        }
        return;
      }
      case "delete":
      case "guard":
      case "open":
      case "other-version":
      case "read":
      case "retry":
      case "sign-in":
      case "sign-out":
      case "switch":
        testing.act(() => {
          act(step);
        });
        if (settles) {
          await settle();
        }
        return;
      default:
        step satisfies never;
        panic("Unhandled step");
    }
  };
  return { tabs, settle, perform };
};
type Browser = ReturnType<typeof createBrowser>;

const DATA = /Data of (?<member>[a-z]+) in (?<organizationId>[a-z-]+)/gu;
const ownersIn = (text: string) =>
  new Set(
    [...text.matchAll(DATA)].map(
      ({ groups }) =>
        `${String(groups?.["member"])} ${String(groups?.["organizationId"])}`,
    ),
  );

/** What each tab does that it must not, in words a failure can print. */
const violations = ({ tabs }: Browser): string[] => {
  const visible = server.session ?? server.expired;
  const allowed = visible === null ? null : ownerOf(visible);
  return tabs.flatMap((tab, index) => {
    const found: string[] = [];
    const cached = JSON.stringify(
      tab
        .loaded()
        .queryClient.getQueryCache()
        .getAll()
        .map(({ state }) => state.data),
    );
    for (const owner of ownersIn(tab.text())) {
      if (owner !== allowed) {
        found.push(`tab ${index} shows ${owner}`);
      }
    }
    for (const owner of ownersIn(cached)) {
      if (owner !== allowed) {
        found.push(`tab ${index} holds ${owner}`);
      }
    }
    if (tab.reloadedOverPage()) {
      found.push(`tab ${index} reloaded over a signed-out member's page`);
    }
    if (tab.place() === "loading") {
      found.push(`tab ${index} is still loading`);
    }
    const note = tab.note();
    if (note !== null && tab.input()?.value !== note.text) {
      found.push(`tab ${index} lost "${note.text}"`);
    }
    return found;
  });
};

/** Where a tab ends once the server answers and the person opens the page. */
const expectedPlace = (): Place => {
  if (server.session === null) {
    return "sign-in";
  }
  return server.session.organizationId === null ? "organization" : "page";
};

const run = async (steps: readonly ScheduledStep[]) => {
  server = {
    session: { member: "novak", organizationId: MEMBERS.novak[0] },
    expired: null,
    guardFails: false,
  };
  const browser = createBrowser();
  const { tabs, settle, perform } = browser;
  const check = (after: string) => {
    const found = violations(browser);
    if (found.length > 0) {
      panic(`After ${after}: ${found.join("; ")}`);
    }
  };
  try {
    for (const tab of tabs) {
      tab.load(PAGE);
    }
    await settle();
    check("opening both tabs");
    for (const scheduled of steps) {
      await perform(scheduled);
      if (scheduled.settles) {
        check(JSON.stringify(scheduled.step));
      }
    }
    await settle();
    check("the last step");

    server.guardFails = false;
    for (const index of TAB_INDEXES) {
      const tab = tabs[index];
      const { appRouter } = tab.loaded();
      await perform({ step: { type: "read", tab: index }, settles: true });
      const retry = tab.retry();
      if (retry !== null) {
        testing.fireEvent.click(retry);
        await settle();
      }
      if (tab.place() === "error" && server.session !== null) {
        panic("Trying again did not bring the page back");
      }
      check("reading the session once more");
      // From here the person moves on, where the session leads.
      tab.expectNote(null);
      if (tab.loaded().appRouter === appRouter) {
        await perform({ step: { type: "open", tab: index }, settles: true });
      }
      if (tab.place() !== expectedPlace()) {
        panic(`Expected ${expectedPlace()}, the tab shows ${tab.place()}`);
      }
    }
    check("opening the page again");
  } finally {
    for (const tab of tabs) {
      tab.remove();
    }
    document.body.replaceChildren();
  }
};

const tabIndex = fc.constantFrom(...TAB_INDEXES);
const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ type: "expire" }),
  fc.record({
    type: fc.constantFrom(
      "read" as const,
      "open" as const,
      "sign-out" as const,
      "switch" as const,
      "delete" as const,
      "retry" as const,
    ),
    tab: tabIndex,
  }),
  fc.record({
    type: fc.constant("sign-in" as const),
    tab: tabIndex,
    member: fc.constantFrom<Member[]>("novak", "svoboda"),
  }),
  fc.record({ type: fc.constant("guard" as const), fails: fc.boolean() }),
  fc.record({
    type: fc.constant("other-version" as const),
    signsOut: fc.boolean(),
  }),
  fc.record({
    type: fc.constant("write" as const),
    tab: tabIndex,
    text: fc.constantFrom("Call the registry", "Ask for the deed"),
  }),
);

/** The orders each rule was written for; the property mixes them freely. */
const settled = (...steps: Step[]): ScheduledStep[] =>
  steps.map((step) => ({ step, settles: true }));
const EXAMPLES: Record<string, ScheduledStep[]> = {
  "a sign-out in one tab ends the page another kept for its text": settled(
    { type: "write", tab: 0, text: "Call the registry" },
    { type: "expire" },
    { type: "read", tab: 0 },
    { type: "sign-out", tab: 1 },
  ),
  "a sign-out in a tab of another version ends the page here": settled(
    { type: "write", tab: 0, text: "Call the registry" },
    { type: "other-version", signsOut: true },
  ),
  "a sign-in overtaken by a sign-out in a tab of another version keeps nothing":
    [
      {
        step: { type: "sign-in", tab: 0, member: "novak" },
        settles: false,
      },
      { step: { type: "other-version", signsOut: true }, settles: true },
    ],
  "a guard that fails after an organization change shows its error": settled(
    { type: "guard", fails: true },
    { type: "switch", tab: 1 },
    { type: "guard", fails: false },
    { type: "retry", tab: 0 },
  ),
  "typed text stays through an expired session and the same member's sign-in":
    settled(
      { type: "write", tab: 0, text: "Call the registry" },
      { type: "expire" },
      { type: "read", tab: 0 },
      { type: "write", tab: 0, text: "Ask for the deed" },
      { type: "sign-in", tab: 1, member: "novak" },
    ),
  "another member's sign-in in the same tab finds nothing of the one before":
    settled(
      { type: "write", tab: 0, text: "Call the registry" },
      { type: "expire" },
      { type: "read", tab: 0 },
      { type: "sign-in", tab: 0, member: "svoboda" },
    ),
};

test.each(Object.entries(EXAMPLES))("%s", async (_name, steps) => {
  await run(steps);
});

test("two tabs show only what their shared session allows, keep typed text and come to rest", async () => {
  await assertProperty(
    "two tabs show only what their shared session allows, keep typed text and come to rest",
    fc.asyncProperty(
      fc.array(fc.record({ step: stepArbitrary, settles: fc.boolean() }), {
        maxLength: 8,
      }),
      run,
    ),
    { numRuns: 25 },
  );
});
