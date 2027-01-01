import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

const DECISION_PATH = "/law/cze/cases/fixture-court/fixture";

GlobalRegistrator.register({ url: `http://localhost:3000${DECISION_PATH}` });
// A deployment whose public law pages are open to search engines.
Object.assign(import.meta.env, {
  VITE_PUBLIC_LAW_ENABLED: "true",
  VITE_PUBLIC_LAW_INDEXING_ENABLED: "true",
  VITE_SEO_INDEXABLE: "true",
});
// The build turns a `?worker&url` import into the emitted worker's URL.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const { publicDecisionFixture } =
  await import("@/__fixtures__/route-shell/route-shell-public-fixtures");

// What the API answers of the decision's text; each test sets its own.
let servedState: Record<string, unknown> = {};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/decisions/by-slug/fixture")) {
      return Response.json({
        ...publicDecisionFixture,
        fulltext: null,
        hasDocument: false,
        ...servedState,
      });
    }
    if (path.endsWith("/get-session")) {
      return Response.json(null);
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { DOCUMENT_OCR_AVAILABILITY } =
  await import("@stll/api-contract/document-ocr-availability");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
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
const { createPublicCaseLawDecisionHead, loadPublicCaseLawDecisionRoute } =
  await import("@/routes/law/-case-detail.logic");
const { PublicDecisionPage } = await import("@/routes/law/-case-detail.page");

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    await client.cancelQueries();
    client.clear();
  }
  clients.length = 0;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const PARAMS = { country: "cze", court: "fixture-court", slug: "fixture" };

/** The API's answer, through the route's loader and head, on the real page. */
const openDecision = async (state: Record<string, unknown>) => {
  servedState = state;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(queryClient);
  const loaderData = await loadPublicCaseLawDecisionRoute({
    hash: "",
    params: PARAMS,
    queryClient,
    search: {},
    warmSecondaryReads: false,
  });
  const head = await createPublicCaseLawDecisionHead({
    decision: loaderData.decision,
    params: PARAMS,
  });
  const root = createRootRoute();
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [DECISION_PATH] }),
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: "/law/$country/cases/$court/$slug",
        loader: () => loaderData,
        component: PublicDecisionPage,
        errorComponent: () => <output data-testid="page-failed" />,
      }),
    ]),
  });
  await router.load();
  const initialPrefs = defaultPresentationPrefs;
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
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
                <WebReaderPresentationProvider>
                  <PresentationPrefsProvider
                    initialPrefs={initialPrefs}
                    sync={createPresentationPrefsSync({
                      initialPrefs,
                      read: async () => await Promise.resolve(initialPrefs),
                      write: async (patch) =>
                        await Promise.resolve({ ...initialPrefs, ...patch }),
                    })}
                  >
                    <RouterProvider router={router} />
                  </PresentationPrefsProvider>
                </WebReaderPresentationProvider>
              </ActionCapabilitiesProvider>
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  return { head, loaderData };
};

test.each([
  [
    "the stored text could not be read",
    { bodyUnavailableReason: "readFailed" },
  ],
  [
    "the check that releases the text failed",
    {
      bodyUnavailableReason: "readFailed",
      documentUnavailable: true,
      textIncompleteReason: "gate_failed",
    },
  ],
  [
    "the API states a reason this build does not know",
    { bodyUnavailableReason: "a_later_reason", documentUnavailable: true },
  ],
])(
  "when %s, the page names the decision and says its text cannot be read",
  async (_case, state) => {
    const { head, loaderData } = await openDecision(state);

    expect(loaderData.documentAnswer).toBe("degraded");
    expect(screen.queryByTestId("page-failed")).toBeNull();
    expect(
      await screen.findByText(messages.caseLaw.viewer.textReadFailed),
    ).toBeDefined();
    expect(
      screen.getAllByText(publicDecisionFixture.caseNumber).length,
    ).toBeGreaterThan(0);

    // The head (title, description, canonical address, facts, indexing) is the
    // one the decision has while its text can be read.
    expect(head).toEqual(
      await createPublicCaseLawDecisionHead({
        decision: publicDecisionFixture,
        params: PARAMS,
      }),
    );
    const written = JSON.stringify(head);
    expect(written).toContain("SYN 1/2026, Fixture court, CZE");
    expect(written).toContain(DECISION_PATH);
    expect(written).not.toContain("noindex");
  },
);
