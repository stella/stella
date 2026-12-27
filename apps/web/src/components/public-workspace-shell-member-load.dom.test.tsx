import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
// The build defines these.
Object.assign(globalThis, {
  __APP_VERSION__: "test",
  __APP_COMMIT_SHA__: "0000000000000000000000000000000000000000",
});

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/get-session")) {
      // Still being read until the test answers it through the cache.
      return await new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render } = await import("@testing-library/react");
const { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { env } = await import("@/env");
const deployment = createTestState({ file: import.meta.path, config: env });
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { DOCUMENT_OCR_AVAILABILITY } =
  await import("@stll/api-contract/document-ocr-availability");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { professionalUseOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { createPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { PublicWorkspaceShell } =
  await import("@/components/public-workspace-shell");

// Readers hear of an answer in the act that gives it, not on a later timer.
notifyManager.setScheduler((notify) => notify());

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

afterEach(async () => {
  await act(async () => cleanup());
  client.clear();
});

afterAll(async () => {
  notifyManager.setScheduler(defaultScheduler);
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const initialPrefs = {
  ...defaultPresentationPrefs,
  audienceHint: "member",
} as const;

const renderShell = async () => {
  const rootRoute = createRootRoute({
    component: () => (
      <PublicWorkspaceShell content={<main />} topBar={<header />} />
    ),
  });
  // The member's sidebar navigates from this route.
  const protectedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/law/cases"] }),
    routeTree: rootRoute.addChildren([protectedRoute]),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <PresentationPrefsProvider
              initialPrefs={initialPrefs}
              sync={createPresentationPrefsSync({
                initialPrefs,
                read: async () => await Promise.resolve(initialPrefs),
                write: async (patch) =>
                  await Promise.resolve({ ...initialPrefs, ...patch }),
              })}
            >
              <ActionCapabilitiesProvider
                value={resolveActionCapabilities({
                  role: "member",
                  ai: true,
                  deepl: false,
                  ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
                  desktop: "none",
                  settings: undefined,
                })}
              >
                <RouterProvider router={router} />
              </ActionCapabilitiesProvider>
            </PresentationPrefsProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const only = (elements: NodeListOf<Element>) => {
  expect(elements).toHaveLength(1);
  return elements.item(0);
};

const seedMember = () => {
  client.setQueryData(
    professionalUseOptions(MEMBER_SESSION.session.userId).queryKey,
    {
      status: "accepted",
      statementVersion: "2026-10",
      termsVersion: "2026-10",
      acceptedAt: MEMBER_SESSION.session.createdAt.toISOString(),
    },
  );
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
};

// A Suspense boundary that suspends again keeps what it showed in the page,
// hidden, beside its fallback: two sidebars, one of them out of reach.
test("a member's page holds one sidebar while the session answers and the sidebar's code loads", async () => {
  const { container } = await renderShell();
  const waiting = only(
    container.querySelectorAll('[data-audience="member-loading"]'),
  );

  // Synchronous: on a first load the sidebar's code cannot arrive before the
  // assertions, so what they see is its loading view; later the sidebar.
  act(() => {
    seedMember();
  });

  const header = only(
    container.querySelectorAll('[data-slot="sidebar-header"]'),
  );
  // The page did move on to the member, so the check above saw the swap.
  expect(waiting.contains(header)).toBe(false);

  // The real sidebar takes over, and its requests stay within the test.
  await act(async () => {
    await import("@/components/app-sidebar");
    await import("@/components/sidebar-user-menu");
  });
  expect(
    container.querySelectorAll('[data-audience="member-loading"]'),
  ).toHaveLength(0);
  only(container.querySelectorAll('[data-slot="sidebar-header"]'));
});

for (const audience of ["visitor", "member"]) {
  for (const enabled of [false, true]) {
    test(`the ${audience} sidebar follows public law availability (${String(enabled)})`, async () => {
      deployment.setEnv("DEV", "");
      deployment.setConfig("VITE_PUBLIC_LAW_ENABLED", enabled);
      if (audience === "member") {
        seedMember();
      } else {
        client.setQueryData(sessionOptions.queryKey, null);
      }
      const page = await renderShell();
      await page.findByText(messages.common.matters);
      expect(page.queryAllByText(messages.common.legalDatabase)).toHaveLength(
        enabled ? 1 : 0,
      );
    });
  }
}
