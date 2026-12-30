import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AnyRouter } from "@tanstack/react-router";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";
import {
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import {
  GLOBAL_SEARCH_CHAT_COVERAGE,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
} from "@stll/api-contract/search";
import type { GlobalSearchChatCoverage } from "@stll/api-contract/search";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { createTestState } from "@stll/test-state";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import type { api } from "@/lib/api";
import type { GlobalSearchHit } from "@/lib/api-contract";
import type { PublicLawData } from "@/lib/public-law-api";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_BETA_FEATURES_ENABLED: "true",
  VITE_PUBLIC_LAW_ENABLED: "true",
});
Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
  configurable: true,
  value: 600,
});
const originalFetch = globalThis.fetch;
const resource = resourceRef({
  type: RESOURCE_TYPE.CHAT_THREAD,
  id: toSafeId<"chatThread">("thread_search_result"),
});
const hit = {
  id: "chat:thread_search_result",
  type: "chat",
  resource,
  resourceName: toResourceName(resource),
  title: "Engagement letter",
  headline: null,
  updatedAt: "2026-10-22T00:00:00.000Z",
  threadId: "thread_search_result",
  workspaceId: null,
  workspaceName: null,
} as const satisfies GlobalSearchHit;

const {
  createMatterViewTestRouter,
  EXPECTED_OTHER_TREE_REVEAL,
  seedTestMatterTrees,
  TEST_FOLDER_ID,
  TEST_MATTER_ID,
  TEST_OTHER_TREE_DOCUMENT_PATH,
} = await import("@/lib/workspaces/matter-view-test-router");
const folderResource = resourceRef({
  type: RESOURCE_TYPE.ENTITY,
  id: toSafeId<"entity">(TEST_FOLDER_ID),
});
const folderHit = {
  id: `entity:${TEST_FOLDER_ID}`,
  type: "folder",
  resource: folderResource,
  resourceName: toResourceName(folderResource),
  title: "Pleadings",
  headline: null,
  updatedAt: "2026-10-22T00:00:00.000Z",
  entityId: TEST_FOLDER_ID,
  workspaceId: TEST_MATTER_ID,
  workspaceName: "Civil proceeding",
  parentId: null,
  lastEditedByName: null,
  lastEditedByImage: null,
  fileFieldId: null,
  filePropertyId: null,
  mimeType: null,
} as const satisfies GlobalSearchHit;

const citationDecision = {
  decisionId: "00000000-0000-4000-8000-000000000049",
  caseNumber: "22 As 40/2025",
  caseNumberType: "case-number",
  slug: "22-as-40-2025",
  ecli: "ECLI:CZ:NSS:2026:22.AS.40.2025.49",
  identifiersOmitted: 0,
  identifiers: [{ type: "case-number", value: "22 As 40/2025 - 49" }],
  court: "Nejvyšší správní soud",
  courtAbbreviation: "NSS",
  courtTier: "supreme",
  country: "CZE",
  language: "cs",
  languageAlternates: [],
  decisionDate: "2026-01-29",
  decisionType: "judgment",
  decisionTypeKind: "judgment",
  sourceUrl: null,
  headnote: {
    type: TEXT_FIELD_TYPE.ABSENT,
    reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
  },
  keywords: null,
  textWithheldReason: null,
  textAvailability: "available",
  headline: null,
  anchorId: null,
  citationCount: 0,
  citationAuthority: 0,
  matchingPassages: 1,
  match: "all_terms",
  matchedTerms: [],
  missingTerms: [],
  createdAt: "2026-01-29T00:00:00.000Z",
} satisfies PublicLawData<
  typeof api.case.decisions.search.post
>["hits"][number];

const citationResponse = {
  hits: [citationDecision],
  facets: null,
  nextCursor: null,
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  pageReach: SEARCH_PAGE_REACH.REACHED,
  total: { type: "exact", count: 1 },
  hitOrder: "all_words_first",
  relaxedHitCount: 0,
  termDecisionCounts: null,
  queryUsed: "22 As 40/2025 - 49",
  warnings: [],
} satisfies PublicLawData<typeof api.case.decisions.search.post>;

const searchRequestBodies: unknown[] = [];
const searchAggregationsRequestBodies: unknown[] = [];
const citationRequests: string[] = [];
const caseLawSectionRequestBodies: unknown[] = [];
const summaryRequestBodies: unknown[] = [];
let searchHits: readonly GlobalSearchHit[] = [hit];
let searchNextCursor: string | null = null;
let searchResponseGate: Promise<void> | null = null;
let searchAggregationsGate: Promise<unknown> | null = null;
let searchAggregationsTotalCount = 1;
let searchChatCoverage: GlobalSearchChatCoverage =
  GLOBAL_SEARCH_CHAT_COVERAGE.COMPLETE;
let citationHits = citationResponse.hits;
const supplementalResource = resourceRef({
  type: RESOURCE_TYPE.CASE_LAW_DECISION,
  id: toSafeId<"caseLawDecision">("00000000-0000-4000-8000-000000000050"),
});
const supplementalHit = {
  id: "case-law:00000000-0000-4000-8000-000000000050",
  type: "case-law",
  resource: supplementalResource,
  resourceName: toResourceName(supplementalResource),
  decisionId: supplementalResource.id,
  title: "Supplemental decision",
  caseNumber: "C-1/24",
  identifiers: [{ type: "case-number", value: "C-1/24" }],
  court: "Court of Justice",
  courtAbbreviation: null,
  country: "EU",
  language: "en",
  languageAlternates: [],
  slug: "c-1-24",
  decisionDate: null,
  headline: null,
  updatedAt: "2026-10-22T00:00:00.000Z",
} as const satisfies GlobalSearchHit;
let caseLawSectionHits: readonly GlobalSearchHit[] = [supplementalHit];
let caseLawSectionNextCursor: string | null = null;
let caseLawSectionStoppedCountries: readonly string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith("/saved-searches") && request.method === "GET") {
      return Response.json({
        items: [
          {
            id: "00000000-0000-7000-8000-000000000043",
            name: "Saved letters",
            criteria: {
              version: 1,
              query: "letter",
              workspaceIds: [],
              types: [],
              kinds: [],
              editedByUserIds: [],
              mimeTypes: [],
              sort: "relevance",
            },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.001Z",
          },
        ],
        nextCursor: null,
        limit: 25,
      });
    }
    if (url.pathname === `/v1/workspaces/${TEST_MATTER_ID}/workflow`) {
      return Response.json({ status: "idle" });
    }
    if (url.pathname === `/v1/entities/${TEST_MATTER_ID}/summaries/count`) {
      return Response.json({ totalCount: 0 });
    }
    if (url.pathname.endsWith("/case/decisions/search")) {
      citationRequests.push(url.pathname);
      return Response.json({ ...citationResponse, hits: citationHits });
    }
    if (url.pathname.endsWith("/law/statutes")) {
      return Response.json({
        items: [],
        limit: 25,
        nextCursor: null,
      } satisfies PublicLawData<typeof api.law.statutes.get>);
    }
    if (url.pathname.endsWith("/search/case-law")) {
      caseLawSectionRequestBodies.push(await request.json());
      return Response.json({
        hits: caseLawSectionHits,
        nextCursor: caseLawSectionNextCursor,
        stoppedCountries: caseLawSectionStoppedCountries,
      });
    }
    if (url.pathname.endsWith("/search/summary")) {
      summaryRequestBodies.push(await request.json());
      return Response.json({
        title: "What the letters say",
        summary: "Both letters name the same fee.",
        citations: [],
        ranOn: { target: "desktop", harness: "codex" },
      });
    }
    if (url.pathname.endsWith("/search/hits")) {
      const body: { types?: string[] } = await request.json();
      searchRequestBodies.push(body);
      await searchResponseGate;
      return Response.json({
        hits: searchHits,
        nextCursor: searchNextCursor,
        chatCoverage: searchChatCoverage,
        previewLocatorCandidates: [],
      });
    }
    if (url.pathname.endsWith("/search/aggregations")) {
      const body: { types?: string[] } = await request.json();
      searchAggregationsRequestBodies.push(body);
      await searchAggregationsGate;
      return Response.json({
        totalCount: searchAggregationsTotalCount,
        facets: { editor: [], mimeType: [], type: [], workspace: [] },
      });
    }
    throw new TypeError(
      `Unexpected search dialog test request: ${url.pathname}`,
    );
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const query = await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { env } = await import("@/env");
const deployment = createTestState({ file: import.meta.path, config: env });
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { rootKeys } = await import("@/lib/auth-query-options");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { assignUserStorage } = await import("@/lib/account/user-scoped-storage");
const { SearchDialog } = await import("./search-dialog");

// The query a page hands over when the harness mounts the dialog.
let harnessInitialQuery = "";

const SearchDialogHarness = () => {
  const [open, setOpen] = useState(true);
  return (
    <>
      <span data-testid="dialog-state">{open ? "open" : "closed"}</span>
      <SearchDialog
        initialQuery={harnessInitialQuery}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

const clients: InstanceType<typeof query.QueryClient>[] = [];
afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  searchRequestBodies.length = 0;
  searchAggregationsRequestBodies.length = 0;
  citationRequests.length = 0;
  caseLawSectionRequestBodies.length = 0;
  summaryRequestBodies.length = 0;
  caseLawSectionHits = [supplementalHit];
  caseLawSectionStoppedCountries = [];
  caseLawSectionNextCursor = null;
  searchHits = [hit];
  searchNextCursor = null;
  searchResponseGate = null;
  searchAggregationsGate = null;
  searchAggregationsTotalCount = 1;
  harnessInitialQuery = "";
  searchChatCoverage = GLOBAL_SEARCH_CHAT_COVERAGE.COMPLETE;
  citationHits = citationResponse.hits;
  assignUserStorage(undefined);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
  await unregisterDomEnvironment();
});

const user = {
  activeOrganizationId: "organization_search_dialog",
  id: "user_search_dialog",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const rootOnlyRouter = async () => {
  const appRouter = router.createRouter({
    routeTree: router.createRootRoute({ component: SearchDialogHarness }),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  return appRouter;
};

const mount = async (
  createAppRouter: () => Promise<AnyRouter> = rootOnlyRouter,
  /** Read what the member can do from this answer; without it, no AI. */
  availability?: ReturnType<typeof aiUnavailableResponse>,
) => {
  const client = new query.QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(rootKeys.role, "member");
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    citationCheckSettings("hidden"),
  );
  seedTestMatterTrees(client);
  if (availability !== undefined) {
    client.setQueryData(
      aiAvailabilityOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }).queryKey,
      availability,
    );
  }
  const appRouter = await createAppRouter();
  const dialog = <router.RouterProvider router={appRouter} />;
  testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <query.QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              {availability === undefined ? (
                <ActionCapabilitiesProvider
                  value={resolveActionCapabilities({
                    ai: false,
                    deepl: false,
                    desktop: "none",
                    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
                    role: "member",
                    settings: undefined,
                  })}
                >
                  {dialog}
                </ActionCapabilitiesProvider>
              ) : (
                dialog
              )}
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </query.QueryClientProvider>
    </AnalyticsContext>,
  );
  return appRouter;
};

const typeQuery = async (
  expectedTitle: string = hit.title,
  value = "engagement",
) => {
  const input = testing.screen.getByRole("combobox", {
    name: messages.common.search,
  });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Search dialog combobox must be an input");
  }
  jest.useFakeTimers();
  const typed = testing.act(async () => {
    testing.fireEvent.input(input, { target: { value } });
    jest.advanceTimersByTime(301);
  });
  // React settles an async act on a scheduled task, which a fake clock would
  // hold forever. Return to real timers before awaiting it, while the render
  // that starts the search requests is still queued.
  restoreRealTimers();
  await typed;
  await testing.waitFor(() =>
    expect(testing.screen.getAllByText(expectedTitle).length).toBeGreaterThan(
      0,
    ),
  );
  return input;
};

test("a query handed over by a page is searched as soon as the dialog opens", async () => {
  harnessInitialQuery = "engagement";
  await mount();
  const input = testing.screen.getByRole("combobox", {
    name: messages.common.search,
  });
  expect(input instanceof HTMLInputElement && input.value).toBe("engagement");
  await testing.waitFor(() =>
    expect(testing.screen.getAllByText(hit.title).length).toBeGreaterThan(0),
  );
  expect(searchRequestBodies.at(-1)).toMatchObject({ query: "engagement" });
});

test("a member's own computer summarizes the results without a cloud model", async () => {
  await mount(
    rootOnlyRouter,
    aiUnavailableResponse({
      computer: { status: "ready" },
      providerConfiguration: "permission_required",
    }),
  );
  await typeQuery();
  testing.fireEvent.click(
    await testing.screen.findByRole("button", {
      name: new RegExp(messages.search.summaryAction, "u"),
    }),
  );
  const title = await testing.screen.findByText("What the letters say");
  expect(summaryRequestBodies).toHaveLength(1);
  // A chat about them runs on the computer too; Ask AI offers no such choice.
  expect(
    title
      .closest('[data-slot="search-summary"]')
      ?.textContent.includes(messages.search.continueInChat),
  ).toBe(true);
  expect(testing.screen.queryByText(messages.common.askAI)).toBeNull();
});

test("a member whose AI nothing can run is offered no summary", async () => {
  await mount(
    rootOnlyRouter,
    aiUnavailableResponse({ providerConfiguration: "permission_required" }),
  );
  await typeQuery();
  await testing.screen.findAllByText(hit.title);
  expect(testing.screen.queryByText(messages.search.summaryAction)).toBeNull();
  expect(summaryRequestBodies).toHaveLength(0);
});

test("actions stay on the blank screen and never sit above results", async () => {
  await mount();
  expect(testing.screen.getByText(messages.common.actions)).toBeTruthy();
  expect(testing.screen.queryByText(messages.search.emptyState)).toBeNull();
  const saved = testing.screen.getByRole("button", {
    name: messages.search.savedSearches,
  });
  expect(saved.textContent).toContain(messages.common.saved);
  await testing.act(async () => {
    testing.fireEvent.click(saved);
  });
  expect(
    testing.screen.getByRole("button", { name: messages.search.saveSearch }),
  ).toBeTruthy();
  await testing.act(async () => {
    testing.fireEvent.click(saved);
  });

  await typeQuery();
  expect(testing.screen.queryByText(messages.common.actions)).toBeNull();
});

test("a citation still finds matters without querying a disabled case law service", async () => {
  deployment.setEnv("DEV", "");
  deployment.setConfig("VITE_PUBLIC_LAW_ENABLED", false);
  await mount();
  await typeQuery(hit.title, "22 As 40/2025 - 49");
  expect(citationRequests).toEqual([]);
  expect(caseLawSectionRequestBodies).toEqual([]);
  expect(
    testing.screen.queryByRole("button", {
      name: messages.search.kinds.caseLaw,
    }),
  ).toBeNull();
});

test("a resolved citation is the first keyboard result above matter hits", async () => {
  const appRouter = await mount(async () => {
    const root = router.createRootRoute({ component: SearchDialogHarness });
    const decision = router.createRoute({
      getParentRoute: () => root,
      path: "/law/$country/cases/$court/$slug",
      component: () => null,
    });
    const citationRouter = router.createRouter({
      routeTree: root.addChildren([decision]),
      history: router.createMemoryHistory({ initialEntries: ["/"] }),
      isServer: false,
    });
    await citationRouter.load();
    return citationRouter;
  });
  const input = await typeQuery("22 As 40/2025 - 49", "22 As 40/2025 - 49");
  expect(searchRequestBodies).toContainEqual(
    expect.objectContaining({ query: '"22 As 40/2025 - 49"' }),
  );
  expect(
    testing.screen
      .getByRole("button", { name: messages.search.kinds.caseLaw })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  const options = testing.screen.getAllByRole("option");
  expect(options.at(0)?.textContent).toContain("22 As 40/2025");
  expect(options.some((option) => option.textContent.includes(hit.title))).toBe(
    true,
  );
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Home", code: "Home" });
    testing.fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
  });
  const highlightedId = input.getAttribute("aria-activedescendant");
  expect(
    highlightedId &&
      document.querySelector(`[id="${highlightedId}"]`)?.textContent,
  ).toContain(hit.title);
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "ArrowUp", code: "ArrowUp" });
  });
  const citationId = input.getAttribute("aria-activedescendant");
  expect(
    citationId && document.querySelector(`[id="${citationId}"]`)?.textContent,
  ).toContain("22 As 40/2025");
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  });
  await testing.waitFor(() => {
    expect(appRouter.state.location.pathname).toBe(
      "/law/cze/cases/nejvyssi-spravni-soud/22-as-40-2025",
    );
  });
  expect(testing.screen.getByTestId("dialog-state").textContent).toBe("closed");
});

test("citation expansion can be collapsed and ordinary keywords keep their search behavior", async () => {
  await mount();
  await typeQuery("22 As 40/2025 - 49", "22 As 40/2025");
  const caseLaw = testing.screen.getByRole("button", {
    name: messages.search.kinds.caseLaw,
  });
  expect(caseLaw.getAttribute("aria-expanded")).toBe("true");
  await testing.act(async () => {
    testing.fireEvent.click(caseLaw);
  });
  expect(caseLaw.getAttribute("aria-expanded")).toBe("false");

  await typeQuery(hit.title, "engagement");
  expect(caseLaw.getAttribute("aria-expanded")).toBe("false");
  expect(searchRequestBodies.at(-1)).toMatchObject({ query: "engagement" });
  await testing.act(async () => {
    testing.fireEvent.click(caseLaw);
  });
  await typeQuery(hit.title, "agreement");
  expect(caseLaw.getAttribute("aria-expanded")).toBe("true");

  await typeQuery("22 As 40/2025 - 49", "22 As 40/2025 - 49");
  expect(caseLaw.getAttribute("aria-expanded")).toBe("true");
});

test("a citation never displays stale loose keyword hits while its phrase search loads", async () => {
  await mount();
  await typeQuery();
  const gate = Promise.withResolvers<undefined>();
  searchResponseGate = gate.promise;
  await typeQuery("22 As 40/2025 - 49", "22 As 40/2025 - 49");
  expect(
    testing.screen
      .getAllByRole("option")
      .some((option) => option.textContent.includes(hit.title)),
  ).toBe(false);
  await testing.act(async () => {
    gate.resolve(undefined);
  });
  await testing.waitFor(() => {
    expect(
      testing.screen
        .getAllByRole("option")
        .some((option) => option.textContent.includes(hit.title)),
    ).toBe(true);
  });
});

test.each([
  "22 As 40/2025",
  "22 As 40/2025 - 49",
  "ECLI:CZ:NS:2019:25.CDO.1234.2019.1",
  "89/2012 Sb.",
])(
  "citation %s uses a whole phrase for matters and the raw query for Case Law",
  async (citation) => {
    await mount();
    await typeQuery(hit.title, citation);
    expect(searchRequestBodies).toContainEqual(
      expect.objectContaining({ query: `"${citation}"` }),
    );
    // Case law is asked of the corpus search engine, never the matter search.
    expect(caseLawSectionRequestBodies).toContainEqual(
      expect.objectContaining({ query: citation }),
    );
    expect(searchRequestBodies).not.toContainEqual(
      expect.objectContaining({ types: ["case-law"] }),
    );
    expect(
      testing.screen
        .getByRole("button", { name: messages.search.kinds.caseLaw })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  },
);

test("an empty page with another behind it does not say the search found nothing", async () => {
  searchHits = [];
  const nothingFound = messages.search.noResults.replace(
    "{query}",
    "engagement",
  );
  // The last page empty: the search found nothing.
  await mount();
  await typeQuery(nothingFound);

  testing.cleanup();
  searchNextCursor = "page-2";
  searchRequestBodies.length = 0;
  await mount();
  const input = testing.screen.getByRole("combobox", {
    name: messages.common.search,
  });
  await testing.act(async () => {
    testing.fireEvent.input(input, { target: { value: "engagement" } });
  });
  await testing.waitFor(() =>
    expect(searchRequestBodies.length).toBeGreaterThan(0),
  );
  // Answered once the loading skeleton is gone; a page follows, so the
  // answer is not "nothing found".
  await testing.waitFor(() =>
    expect(document.querySelector('[data-slot="skeleton"]') === null).toBe(
      true,
    ),
  );
  expect(testing.screen.queryByText(nothingFound)).toBeNull();
});

const mountCaseLawScope = async () => {
  await mount();
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", {
        name: `${messages.search.scopeFilter} · ${messages.common.all}`,
      }),
    );
  });
  await testing.act(async () => {
    testing.fireEvent.click(
      await testing.screen.findByRole("button", {
        name: messages.search.kinds.caseLaw,
      }),
    );
  });
};

test("typing on a row of the empty screen goes on in the search field", async () => {
  await mount();
  const input = testing.screen.getByRole("combobox", {
    name: messages.common.search,
  });
  const press = async (key: string, modifiers = {}) => {
    await testing.act(async () => {
      testing.fireEvent.keyDown(document.activeElement ?? document.body, {
        key,
        ...modifiers,
      });
    });
  };
  const isOnRow = () =>
    document.activeElement instanceof HTMLElement &&
    document.activeElement.dataset["searchEmptyRow"] !== undefined;
  await testing.act(async () => input.focus());

  for (const typed of ["x", "ř", "Dead", "Backspace"]) {
    await press("ArrowDown");
    expect(isOnRow()).toBe(true);
    await press(typed);
    expect(document.activeElement === input).toBe(true);
  }

  await press("ArrowDown");
  await press(" ");
  await press("c", { ctrlKey: true });
  await press("Shift");
  expect(isOnRow()).toBe(true);
});

test("Case law scope asks only the case-law search and drops matter recents and actions", async () => {
  await mountCaseLawScope();
  expect(
    testing.screen.getByText(messages.search.caseLawEmptyState),
  ).toBeTruthy();
  expect(testing.screen.queryByText(messages.search.emptyState)).toBeNull();
  expect(testing.screen.queryByText(messages.common.actions)).toBeNull();

  await typeQuery(supplementalHit.title);
  expect(caseLawSectionRequestBodies.at(-1)).toMatchObject({
    query: "engagement",
  });
  expect(searchRequestBodies).toEqual([]);
  expect(
    await testing.screen.findByRole("button", { name: supplementalHit.title }),
  ).toBeTruthy();
});

test("the case-law section can resume a stopped search and clear its notice after recovery", async () => {
  caseLawSectionHits = [];
  caseLawSectionNextCursor = "resume-cze";
  caseLawSectionStoppedCountries = ["CZE"];
  await mountCaseLawScope();
  await typeQuery(messages.common.loadMore);
  expect(testing.screen.getByText(messages.caseLaw.searchStopped)).toBeTruthy();
  expect(testing.screen.queryByText(messages.common.noResults)).toBeNull();

  caseLawSectionHits = [supplementalHit];
  caseLawSectionNextCursor = null;
  caseLawSectionStoppedCountries = [];
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: messages.common.loadMore }),
    );
  });
  expect(
    await testing.screen.findByRole("button", { name: supplementalHit.title }),
  ).toBeTruthy();
  expect(caseLawSectionRequestBodies.at(-1)).toMatchObject({
    cursor: "resume-cze",
  });
  expect(testing.screen.queryByText(messages.caseLaw.searchStopped)).toBeNull();
  expect(testing.screen.queryByText(messages.common.loadMore)).toBeNull();
});

test.each([
  { hits: [], stopped: ["CZE"], says: "stopped" },
  { hits: [supplementalHit], stopped: ["CZE"], says: "stopped" },
  { hits: [], stopped: [], says: "none" },
  { hits: [supplementalHit], stopped: [], says: "nothing" },
])(
  "the case-law section with $hits.length hits and $stopped.length stopped searches says $says",
  async ({ hits, stopped, says }) => {
    caseLawSectionHits = hits;
    caseLawSectionStoppedCountries = stopped;
    await mountCaseLawScope();
    // No title to wait for when the section has no hits: the assertion below
    // waits for the section's answer itself.
    const input = testing.screen.getByRole("combobox", {
      name: messages.common.search,
    });
    await testing.act(async () => {
      testing.fireEvent.input(input, { target: { value: "engagement" } });
    });
    await testing.waitFor(() =>
      expect({
        hit:
          testing.screen.queryByRole("button", {
            name: supplementalHit.title,
          }) !== null,
        none: testing.screen.queryByText(messages.common.noResults) !== null,
        stopped:
          testing.screen.queryByText(messages.caseLaw.searchStopped) !== null,
      }).toEqual({
        hit: hits.length > 0,
        none: says === "none",
        stopped: says === "stopped",
      }),
    );
  },
);

test.each([
  { focusResult: false, label: "input" },
  { focusResult: true, label: "result" },
])(
  "Esc closes the real search dialog from the $label with a query present, but repeated Esc is ignored",
  async ({ focusResult }) => {
    await mount();
    const input = await typeQuery();
    const target = focusResult
      ? document.querySelector<HTMLElement>("[data-slot=command-item]")
      : input;
    if (!target) {
      throw new TypeError("Search result row must render");
    }
    target.focus();
    await testing.act(async () => {
      testing.fireEvent.keyDown(target, { key: "Escape", repeat: true });
    });
    expect(testing.screen.getByTestId("dialog-state").textContent).toBe("open");

    await testing.act(async () => {
      testing.fireEvent.keyDown(target, { key: "Escape", repeat: false });
    });

    await testing.waitFor(() =>
      expect(testing.screen.getByTestId("dialog-state").textContent).toBe(
        "closed",
      ),
    );
  },
);

test("the preview can be hidden and restored while keeping the result list", async () => {
  assignUserStorage(user.id);
  await mount();
  await typeQuery();
  const toggle = async (name: string) => {
    await testing.act(async () => {
      testing.fireEvent.click(testing.screen.getByRole("button", { name }));
    });
  };
  await toggle(messages.search.hidePreview);
  expect(testing.screen.getByRole("option")).toBeTruthy();
  await toggle(messages.search.showPreview);
  expect(
    testing.screen.getByRole("button", { name: messages.search.hidePreview }),
  ).toBeTruthy();
});

const pointAt = (row: Element) => {
  // A stationary pointer after a list refresh is not a hover in WebKit.
  testing.fireEvent.pointerMove(row, { pointerType: "mouse" });
  testing.fireEvent.mouseMove(row, {
    movementX: 2,
    movementY: 10,
    clientX: 20,
    clientY: 80,
  });
};

test.each(["click", "Enter", "immediate click"])(
  "one %s opens the highlighted folder in the tree",
  async (activation) => {
    searchHits = [hit, folderHit];
    assignUserStorage(user.id);
    const appRouter = await mount(
      async () =>
        await createMatterViewTestRouter(
          TEST_OTHER_TREE_DOCUMENT_PATH,
          SearchDialogHarness,
        ),
    );
    const input = await typeQuery(folderHit.title);
    const row = testing.screen
      .getAllByText(folderHit.title)
      .map((title) => title.closest<HTMLElement>("[data-slot=command-item]"))
      .find((item) => item !== null);
    if (!row) {
      throw new TypeError("The folder result row must render");
    }
    testing.act(() => {
      if (activation !== "Enter") {
        pointAt(row);
      } else {
        testing.fireEvent.keyDown(input, { key: "Home", code: "Home" });
        testing.fireEvent.keyDown(input, {
          key: "ArrowDown",
          code: "ArrowDown",
        });
      }
    });
    const preview = () =>
      testing.screen.getByRole("complementary", {
        name: messages.common.preview,
      }).textContent;
    if (activation === "immediate click") {
      expect(input.getAttribute("aria-activedescendant")).toBe(row.id);
      expect(
        testing.screen.queryByRole("complementary", {
          name: messages.common.preview,
        }),
      ).toBeNull();
    } else {
      await testing.waitFor(() => expect(preview()).toContain(folderHit.title));
    }
    expect(testing.screen.getByTestId("dialog-state").textContent).toBe("open");
    await testing.act(async () => {
      if (activation !== "Enter") {
        testing.fireEvent.click(row, { detail: 1 });
      } else {
        testing.fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      }
    });

    await testing.waitFor(() =>
      expect({
        pathname: appRouter.state.location.pathname,
        search: appRouter.state.location.search,
      }).toEqual(EXPECTED_OTHER_TREE_REVEAL),
    );
  },
);

test("partial chat coverage keeps every result and names what was not searched", async () => {
  searchChatCoverage = GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL;
  await mount();
  await typeQuery();
  await testing.waitFor(() =>
    expect(
      testing.screen.getByText(messages.search.chatCoveragePartial, {
        exact: false,
      }),
    ).toBeTruthy(),
  );
  expect(testing.screen.getAllByText(hit.title).length).toBeGreaterThan(0);
});

test("applying a saved search with the same trimmed query keeps the active preview", async () => {
  searchHits = [hit, folderHit];
  await mount();
  const input = await typeQuery(hit.title, "letter ");
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Home", code: "Home" });
    testing.fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
  });
  const preview = () =>
    testing.screen.getByRole("complementary", {
      name: messages.common.preview,
    });
  await testing.waitFor(() =>
    expect(preview().textContent).toContain(folderHit.title),
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", {
        name: messages.search.savedSearches,
      }),
    );
  });
  const saved = await testing.screen.findByRole("button", {
    name: "Saved letters",
  });
  await testing.act(async () => {
    testing.fireEvent.click(saved);
  });
  expect(input.value).toBe("letter");
  const option = testing.screen.getByRole("option", { name: /Pleadings/u });
  expect(input.getAttribute("aria-activedescendant")).toBe(option.id);
  expect(preview().textContent).toContain(folderHit.title);
});

test("reselecting the scope and applying a filter keep preview and Enter aligned", async () => {
  searchHits = [hit, folderHit];
  await mount();
  const input = await typeQuery(hit.title, "letter");
  const preview = () =>
    testing.screen.getByRole("complementary", {
      name: messages.common.preview,
    });
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Home", code: "Home" });
    testing.fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
  });
  await testing.waitFor(() =>
    expect(preview().textContent).toContain(folderHit.title),
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", {
        name: `${messages.search.scopeFilter} · ${messages.common.all}`,
      }),
    );
  });
  const currentScope = await testing.screen.findByRole("button", {
    name: messages.common.all,
    pressed: true,
  });
  await testing.act(async () => {
    testing.fireEvent.click(currentScope);
  });
  expect(preview().textContent).toContain(folderHit.title);
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", { name: messages.common.filters }),
    );
  });
  const requests = searchRequestBodies.length;
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("checkbox", {
        name: messages.search.updatedWithinOptions.day,
      }),
    );
  });
  await testing.waitFor(() =>
    expect(searchRequestBodies.length).toBeGreaterThan(requests),
  );
  await testing.waitFor(() => {
    const option = testing.screen.getByRole("option", { name: /Pleadings/u });
    expect(input.getAttribute("aria-activedescendant")).toBe(option.id);
    expect(preview().textContent).toContain(folderHit.title);
  });
});

test("refining a search returns the preview to the first option even when both hits survive", async () => {
  searchHits = [hit, folderHit];
  await mount();
  const input = await typeQuery(hit.title, "letter");
  const folder = testing.screen.getByRole("option", { name: /Pleadings/u });
  const preview = () =>
    testing.screen.getByRole("complementary", {
      name: messages.common.preview,
    });
  await testing.act(async () => {
    pointAt(folder);
  });
  await testing.waitFor(() =>
    expect(preview().textContent).toContain(folderHit.title),
  );
  await testing.act(async () => {
    testing.fireEvent.input(input, {
      inputType: "insertText",
      target: { value: "letter review" },
    });
  });
  await testing.waitFor(() =>
    expect(preview().textContent).toContain(hit.title),
  );
});

test("a partial search with no results still says what was not searched", async () => {
  searchChatCoverage = GLOBAL_SEARCH_CHAT_COVERAGE.PARTIAL;
  searchHits = [];
  await mount();
  const input = testing.screen.getByRole("combobox", {
    name: messages.common.search,
  });
  testing.fireEvent.input(input, { target: { value: "engagement" } });
  await testing.waitFor(() =>
    expect(
      testing.screen.getByText(messages.search.chatCoveragePartial, {
        exact: false,
      }),
    ).toBeTruthy(),
  );
});

test("complete chat coverage adds no note to the result count", async () => {
  await mount();
  await typeQuery();
  expect(
    testing.screen.queryByText(messages.search.chatCoveragePartial, {
      exact: false,
    }),
  ).toBeNull();
});

test("a bare docket shows the sheet identifier of every matching decision", async () => {
  const first = citationDecision;
  citationHits = [
    first,
    {
      ...first,
      decisionId: "00000000-0000-4000-8000-000000000050",
      identifiersOmitted: 0,
      identifiers: [{ type: "case-number", value: "22 As 40/2025 - 50" }],
    },
  ];
  await mount();
  await typeQuery(hit.title, "22 As 40/2025");
  await testing.waitFor(() => {
    const rows = testing.screen.getAllByRole("option");
    expect(
      rows.some((row) => row.textContent.includes("22 As 40/2025 - 49")),
    ).toBe(true);
    expect(
      rows.some((row) => row.textContent.includes("22 As 40/2025 - 50")),
    ).toBe(true);
  });
});

test("highlighting a citation clears the selected supplemental case-law preview", async () => {
  const first = citationDecision;
  citationHits = [
    first,
    {
      ...first,
      decisionId: "00000000-0000-4000-8000-000000000051",
      identifiersOmitted: 0,
      identifiers: [{ type: "case-number", value: "22 As 40/2025 - 51" }],
    },
  ];
  await mount();
  const input = await typeQuery(hit.title, "22 As 40/2025 - 49");
  expect(
    testing.screen
      .getByRole("button", { name: messages.search.kinds.caseLaw })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  const supplemental = await testing.screen.findByRole("button", {
    name: supplementalHit.title,
  });
  await testing.act(async () => {
    testing.fireEvent.click(supplemental);
  });
  expect(supplemental.getAttribute("aria-pressed")).toBe("true");
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
  });
  await testing.waitFor(() =>
    expect(supplemental.getAttribute("aria-pressed")).toBe("false"),
  );
});

test("renders ranked hits immediately while aggregations are still in flight", async () => {
  const aggregationsGate = Promise.withResolvers<undefined>();
  searchAggregationsGate = aggregationsGate.promise;
  searchAggregationsTotalCount = 42;

  await mount();
  await typeQuery(hit.title, "employment");

  expect(searchRequestBodies.length).toBeGreaterThanOrEqual(1);
  expect(searchAggregationsRequestBodies.length).toBeGreaterThanOrEqual(1);
  expect(testing.screen.queryByText(/0 results/iu)).toBeNull();
  expect(testing.screen.queryByText(/42 results/iu)).toBeNull();

  await testing.act(async () => {
    aggregationsGate.resolve(undefined);
    await aggregationsGate.promise;
  });

  await testing.waitFor(() => {
    expect(testing.screen.getByText(/42 results/iu)).toBeTruthy();
  });
  expect(testing.screen.getAllByText(hit.title).length).toBeGreaterThan(0);
});
