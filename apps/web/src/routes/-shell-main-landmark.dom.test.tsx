import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RouteComponent } from "@tanstack/react-router";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
// The build defines these.
Object.assign(globalThis, {
  __APP_VERSION__: "test",
  __APP_COMMIT_SHA__: "0000000000000000000000000000000000000000",
});

// The session stays unread, so each shell shows what every visitor sees.
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return await new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render } = await import("@testing-library/react");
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
const { WorkspaceShell } = await import("@stll/ui/workspace-shell");
const { DOCUMENT_OCR_AVAILABILITY } =
  await import("@stll/api-contract/document-ocr-availability");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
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
const { KnowledgePublicFrame } =
  await import("@/routes/-knowledge-public-frame");
const { ContactImportPending } =
  await import("@/routes/_protected.contacts/-contact-import.pending");
const { FirstListShell, ListsPending } =
  await import("@/routes/_protected.workspaces/$workspaceId/-lists.pending");
const { ReportExportRecoveryPending } =
  await import("@/routes/_protected.workspaces/$workspaceId/reports/-report-export.pending");
const { ToolEntryPending } =
  await import("@/routes/knowledge/-public/tool-entry.pending");
const { PublicStatutesIndexPending } =
  await import("@/routes/law/$country/statutes/-index.pending");
const { DecisionReaderPending } =
  await import("@/routes/law/-case-detail.pending");
const { PublicLawHubScroll } =
  await import("@/routes/law/-components/public-law-hub");
const { PublicLawHubPending } =
  await import("@/routes/law/-components/public-law-hub.pending");
const { PublicLawShell } =
  await import("@/routes/law/-components/public-law-shell");
const { CaseLawCoveragePending } =
  await import("@/routes/law/-law-coverage/coverage.pending");
const { LawHomePending } =
  await import("@/routes/law/-law-home/law-home.pending");
const { StatuteReaderPending } =
  await import("@/routes/law/-statute-detail.pending");
const { PublicCaseLawIndexPending } =
  await import("@/routes/law/cases/-case-law-index.pending");
const { PublicToolsShell } =
  await import("@/routes/tools/-components/public-tools-shell");
const { ToolContributePending } =
  await import("@/routes/tools/-contribute.pending");
const { PublicToolDetailPending } =
  await import("@/routes/tools/-detail.pending");
const { PublicToolsIndexPending } =
  await import("@/routes/tools/-index.pending");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

afterEach(async () => {
  await act(async () => cleanup());
  client.clear();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const PAGE_TEST_ID = "page";

type Shell = (page: ReactElement) => ReactElement;

const open = async (shell: Shell, Page: RouteComponent) => {
  const rootRoute = createRootRoute({
    component: () =>
      shell(
        <div className="contents" data-testid={PAGE_TEST_ID}>
          <Page />
        </div>,
      ),
  });
  // The sidebar navigates from this route.
  const protectedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/law/cases"] }),
    isServer: false,
    routeTree: rootRoute.addChildren([protectedRoute]),
  });
  await router.load();
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <PresentationPrefsProvider
              initialPrefs={defaultPresentationPrefs}
              sync={createPresentationPrefsSync({
                initialPrefs: defaultPresentationPrefs,
                read: async () =>
                  await Promise.resolve(defaultPresentationPrefs),
                write: async (patch) =>
                  await Promise.resolve({
                    ...defaultPresentationPrefs,
                    ...patch,
                  }),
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

const law: Shell = (page) => <PublicLawShell content={page} />;
const tools: Shell = (page) => <PublicToolsShell content={page} />;
const knowledge: Shell = (page) => (
  <KnowledgePublicFrame>{page}</KnowledgePublicFrame>
);
// The member's frame puts its pages in this shell.
const member: Shell = (page) => (
  <WorkspaceShell
    navigation={{ content: <nav />, mode: "responsive" }}
    topBar={() => <header />}
  >
    {page}
  </WorkspaceShell>
);

// A page and its loading view draw the same frame, so the loading view stands
// for both.
test.each<[string, Shell, RouteComponent]>([
  ["law: home", law, LawHomePending],
  ["law: decision", law, DecisionReaderPending],
  ["law: statute", law, StatuteReaderPending],
  ["law: decisions", law, PublicCaseLawIndexPending],
  ["law: statutes", law, PublicStatutesIndexPending],
  ["law: coverage", law, CaseLawCoveragePending],
  ["law: hub loading", law, PublicLawHubPending],
  [
    "law: hub",
    law,
    () => (
      <PublicLawHubScroll>
        <p />
      </PublicLawHubScroll>
    ),
  ],
  ["tools: index", tools, PublicToolsIndexPending],
  ["tools: entry", tools, PublicToolDetailPending],
  ["tools: contribute", tools, ToolContributePending],
  ["knowledge: entry", knowledge, ToolEntryPending],
  ["member: contacts import", member, ContactImportPending],
  ["member: lists", member, ListsPending],
  [
    "member: first list",
    member,
    () => (
      <FirstListShell>
        <p />
      </FirstListShell>
    ),
  ],
  ["member: report export", member, ReportExportRecoveryPending],
])("%s stands in the shell's one main landmark", async (_name, shell, Page) => {
  const { container, getByTestId } = await open(shell, Page);
  const mains = container.querySelectorAll('main, [role="main"]');
  expect(mains).toHaveLength(1);
  expect(mains.item(0).contains(getByTestId(PAGE_TEST_ID))).toBe(true);
});
