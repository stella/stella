import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import en from "@/i18n/langs/en.json";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({ url: "http://localhost:3000/law/coverage" });
const BUILD_CONSTANTS = {
  __APP_VERSION__: "1.2.0",
  __APP_COMMIT_SHA__: "test",
};
for (const [name, value] of Object.entries(BUILD_CONSTANTS)) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

const originalFetch = globalThis.fetch;
const { Profiler } = await import("react");
const { hydrateRoot } = await import("react-dom/client");
const { renderToString } = await import("react-dom/server");
const { act, cleanup, render, waitFor, within } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRoute,
  createRouter,
  notFound,
  RouterProvider,
} = await import("@tanstack/react-router");
const {
  initializeRenderedLocale,
  loadLocaleMessages,
  selectLang,
  useI18nStore,
} = await import("@/i18n/i18n-store");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { initializeBrowserPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/provider");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { createRootCaughtErrorHandler } =
  await import("@/lib/analytics/root-caught-error");
const { createRouteCatchHandler, createRouteErrorLifecycleController } =
  await import("@/lib/analytics/route-error-lifecycle");
const { createAppQueryClient } = await import("@/lib/react-query");
const { RootErrorFloorHost } = await import("@/routes/-root-error-floor");
const { Route: rootRoute } = await import("@/routes/__root");

initializeBrowserPresentationPrefs(
  defaultPresentationPrefs,
  createTestPresentationPrefsSync(),
);

const clients: ReturnType<typeof createAppQueryClient>[] = [];
afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  for (const name of Object.keys(BUILD_CONSTANTS)) {
    Reflect.deleteProperty(globalThis, name);
  }
  await unregisterDomEnvironment();
});

const FIRST_PAGE = "The first page";
const MENDED_PAGE = "The mended page";
const brokenPage = { isBroken: true };
const staticData = { appFrame: APP_FRAME_SCOPE.none };
const pages = [
  createRoute({
    component: () => <main>{FIRST_PAGE}</main>,
    getParentRoute: () => rootRoute,
    path: "/law/coverage",
    staticData,
  }),
  createRoute({
    component: () => {
      if (brokenPage.isBroken) {
        throw new TypeError("This page is broken");
      }
      return <main>{MENDED_PAGE}</main>;
    },
    getParentRoute: () => rootRoute,
    path: "/law/broken",
    staticData,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    loader: () => {
      throw notFound({ routeId: "__root__" });
    },
    path: "/law/missing",
    staticData,
  }),
];

/** An endless round ends here, so that it fails the test and not the run. */
const ROUNDS_LIMIT = 200;

const createFault = () => {
  const fault = {
    rounds: 0,
    fail: () => {
      fault.rounds += 1;
      if (fault.rounds <= ROUNDS_LIMIT) {
        throw new TypeError(`Refused, round ${fault.rounds}`);
      }
    },
  };
  return fault;
};
type Fault = ReturnType<typeof createFault>;

/** One thing a provider of the app's root does, at each time it can fail. */
const FAULTS = [
  {
    when: "while it draws",
    install: ({ fail }: Fault) => {
      const real = window.matchMedia.bind(window);
      spyOn(window, "matchMedia").mockImplementation((query) => {
        if (query === "(prefers-color-scheme: dark)") {
          fail();
        }
        return real(query);
      });
      return noopAnalytics;
    },
  },
  {
    when: "before the page is painted",
    install: ({ fail }: Fault) => {
      const real = window.getComputedStyle.bind(window);
      spyOn(globalThis, "getComputedStyle").mockImplementation((element) => {
        if (element === document.body) {
          fail();
        }
        return real(element);
      });
      return noopAnalytics;
    },
  },
  {
    when: "after the page is painted",
    install: ({ fail }: Fault) => ({ ...noopAnalytics, reset: fail }),
  },
];

const createApp = async (
  path: string,
  analytics: typeof noopAnalytics,
  isServer = false,
) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.origin,
      );
      return await Promise.resolve(
        pathname === "/api/auth/get-session"
          ? Response.json(null)
          : new Response(null, { status: 404 }),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const i18n = useI18nStore.getState();
  await i18n.loadMessages(selectLang(i18n));
  const queryClient = createAppQueryClient();
  clients.push(queryClient);
  const routeErrorLifecycle =
    createRouteErrorLifecycleController(noopAnalytics);
  const router = createRouter({
    context: {
      analyticsValue: { analytics },
      presentationPrefs: defaultPresentationPrefs,
      queryClient,
      routeErrorLifecycle,
    },
    defaultOnCatch: createRouteCatchHandler(routeErrorLifecycle, () => path),
    history: createMemoryHistory({ initialEntries: [path] }),
    isServer,
    routeTree: rootRoute.addChildren(pages),
  });
  await router.load();
  return router;
};

/** The document as it is now; `screen` keeps to the body it first saw. */
const page = () => within(document.documentElement);

/** Whatever would start another round has had its turn. */
const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) {
    await act(
      async () =>
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
    );
  }
};

const spyOnReports = () =>
  spyOn(noopAnalytics, "captureError").mockImplementation(() => undefined);

const reportedMessages = (reports: ReturnType<typeof spyOnReports>) =>
  reports.mock.calls.map(([error]) =>
    error instanceof Error ? error.message : panic("Not an error"),
  );

const caughtErrors = {
  onCaughtError: createRootCaughtErrorHandler(getAnalytics),
};

const expectBarePageOnce = async (fault: Fault) => {
  await waitFor(() => page().getByText(en.common.partReload));
  await settle();
  const { rounds } = fault;
  expect(rounds).toBeLessThan(ROUNDS_LIMIT);
  expect(page().queryAllByText(en.routeError.title)).toHaveLength(1);
  expect(page().queryAllByText(en.common.partReload)).toHaveLength(1);
  expect(page().queryAllByText(en.common.reload)).toHaveLength(1);
  // Today's error page offers this; the bare one does not try again.
  expect(page().queryByRole("button", { name: en.common.tryAgain })).toBeNull();
  await settle();
  expect(fault.rounds).toBe(rounds);
};

for (const path of ["/law/coverage", "/law/missing"]) {
  test.each(FAULTS)(
    `${path}: a provider that always fails $when leaves one page with one way on`,
    async ({ install }) => {
      const fault = createFault();
      const reports = spyOnReports();
      const reload = spyOn(window.location, "reload").mockImplementation(
        () => undefined,
      );
      const router = await createApp(path, install(fault));
      await act(async () => {
        render(<RouterProvider router={router} />, {
          container: document,
          ...caughtErrors,
        });
        await Promise.resolve();
      });

      await expectBarePageOnce(fault);

      const messages = reportedMessages(reports);
      expect(messages.length).toBeGreaterThan(0);
      expect(new Set(messages).size).toBe(messages.length);

      // A step clears the router's own error boundary, not this page.
      const { rounds } = fault;
      await act(async () => {
        await router.navigate({ href: "/law/coverage?step=1" });
      });
      await expectBarePageOnce(fault);
      expect(fault.rounds).toBe(rounds);

      expect(reload).not.toHaveBeenCalled();
      act(() => page().getByText(en.common.reload).click());
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );
}

test("both faults are reported, each once", async () => {
  const fault = createFault();
  const reports = spyOnReports();
  const [whileItDraws = panic("No fault is listed")] = FAULTS;
  const router = await createApp("/law/coverage", whileItDraws.install(fault));
  await act(async () => {
    render(<RouterProvider router={router} />, {
      container: document,
      ...caughtErrors,
    });
    await Promise.resolve();
  });
  await settle();
  expect(reports).toHaveBeenCalledTimes(2);
  expect(new Set(reportedMessages(reports)).size).toBe(2);
});

test("a report that fails too leaves the bare page standing", async () => {
  const fault = createFault();
  spyOn(noopAnalytics, "captureError").mockImplementation(() => {
    throw new TypeError("The report is refused");
  });
  const [whileItDraws = panic("No fault is listed")] = FAULTS;
  const router = await createApp("/law/coverage", whileItDraws.install(fault));
  await act(async () => {
    render(<RouterProvider router={router} />, { container: document });
    await Promise.resolve();
  });
  await expectBarePageOnce(fault);
});

const showServerDrawnPage = async () => {
  const drawn = await createApp("/law/coverage", noopAnalytics, true);
  initializeRenderedLocale({
    locale: "en",
    messages: await loadLocaleMessages("en"),
    prefs: defaultPresentationPrefs,
  });
  const html = renderToString(<RouterProvider router={drawn} />);
  const parsed = new DOMParser().parseFromString(html, "text/html");
  // safe-html: markup this test rendered above from its own route tree.
  document.documentElement.innerHTML = parsed.documentElement.innerHTML;
};

test("on a healthy page the floor adds no markup and no drawing", async () => {
  const drawn = mock(() => undefined);
  const Healthy = () => <main>{FIRST_PAGE}</main>;
  const html = renderToString(<Healthy />);
  const htmlOnFloor = renderToString(
    <RootErrorFloorHost>
      <Healthy />
    </RootErrorFloorHost>,
  );
  expect(htmlOnFloor).toBe(html);

  // A root in an element marks its document as listened to, and a later root in
  // that document itself would then hear no click. So this one has its own.
  const container = document.implementation
    .createHTMLDocument()
    .createElement("div");
  // safe-html: markup this test rendered above from its own component.
  container.innerHTML = htmlOnFloor;
  const main = container.querySelector("main");
  const mismatches: unknown[] = [];
  const root = await act(async () =>
    hydrateRoot(
      container,
      <Profiler id="floor" onRender={drawn}>
        <RootErrorFloorHost>
          <Healthy />
        </RootErrorFloorHost>
      </Profiler>,
      {
        onRecoverableError: (error) => {
          mismatches.push(error);
        },
      },
    ),
  );
  try {
    await settle();
    expect(mismatches).toEqual([]);
    expect(container.querySelector("main")).toBe(main);
    expect(drawn).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

test.each(FAULTS)(
  "a page the server drew gives way to the bare page when its first drawing in the browser fails $when",
  async ({ install }) => {
    await showServerDrawnPage();
    expect(document.body.textContent).toContain(FIRST_PAGE);

    const fault = createFault();
    spyOnReports();
    const router = await createApp("/law/coverage", install(fault));
    const root = await act(async () =>
      hydrateRoot(document, <RouterProvider router={router} />, {
        ...caughtErrors,
        onRecoverableError: () => undefined,
      }),
    );
    try {
      await expectBarePageOnce(fault);
      expect(page().queryByText(FIRST_PAGE)).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

test("an ordinary fault of a page keeps the error page that tries again", async () => {
  spyOnReports();
  const router = await createApp("/law/broken", noopAnalytics);
  await act(async () => {
    render(<RouterProvider router={router} />, {
      container: document,
      ...caughtErrors,
    });
    await Promise.resolve();
  });
  await waitFor(() => page().getByRole("button", { name: en.common.tryAgain }));
  await settle();
  expect(page().queryByText(en.common.reload)).toBeNull();

  brokenPage.isBroken = false;
  try {
    await act(async () => {
      page().getByRole("button", { name: en.common.tryAgain }).click();
      await Promise.resolve();
    });
    await waitFor(() => page().getByText(MENDED_PAGE));
  } finally {
    brokenPage.isBroken = true;
  }
});
