import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";

const DECISION_PATH = "/law/cze/cases/synthetic/synthetic-dock-decision";

GlobalRegistrator.register({ url: `http://localhost:3000${DECISION_PATH}` });
// The build turns a `?worker&url` import into the emitted worker's URL; the
// member's chat overlay only holds on to it.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

const originalFetch = globalThis.fetch;
// The member has no conversation about the decision yet; every other read of
// the page comes back empty or missing.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      // Still being read until a test answers it through the cache.
      return await new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
    if (path.endsWith("/organization-settings/ai-availability")) {
      return Response.json(aiAvailableResponse());
    }
    if (/\/chat\/decision-threads\/[^/]+$/u.test(path)) {
      return Response.json({ threadId: null });
    }
    if (path.endsWith("/workspaces/navigation")) {
      return Response.json({
        items: [],
        nextCursor: null,
        workspaces: [],
        features: { timeBilling: false },
      });
    }
    if (
      path.endsWith("/reader/answers") ||
      path.endsWith("/reader/annotations") ||
      path.endsWith("/citations")
    ) {
      return Response.json({
        items: [],
        unavailableItems: [],
        nextCursor: null,
        limit: 50,
      });
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { useStore } = await import("zustand");
const { createStore } = await import("zustand/vanilla");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { DOCUMENT_OCR_AVAILABILITY } =
  await import("@stll/api-contract/document-ocr-availability");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { CASE_DECISION_DETAILS_VIEW, createCaseDecisionDetailsTab } =
  await import("@/components/inspector/case-decision-details-view");
const { startNewPageLoadForTest } =
  await import("@/components/inspector/inspector-broadcast");
const { inspectorMinimizedEntry, inspectorStateEntry } =
  await import("@/components/inspector/inspector-storage-keys");
const { toggleInspectorPane } =
  await import("@/components/inspector/inspector-tab-selection");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { SidebarProvider } = await import("@/components/sidebar");
const { decisionChatKey } =
  await import("@/features/chat/legal-document-chat-key");
const { useLegalDocumentChatThreads } =
  await import("@/features/chat/legal-document-chat-threads");
const { decisionChatThreadOptions } = await import("@/features/chat/queries");
const { usePublicAudience } = await import("@/hooks/use-public-audience");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { createPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync");
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { professionalUseKey } =
  await import("@/lib/account/auth-query-keys.logic");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { readPersistedState, writePersistedState } =
  await import("@/lib/persisted-state/registry");
const { PublicDecisionViewer } = await import("@/routes/law/-case-detail.page");
const { PublicLawInspector } =
  await import("@/routes/law/-components/public-law-inspector");
const { dockedChatLegalPayloads } =
  await import("../../../e2e/helpers/docked-chat-legal-payloads");
// The member's chunk of the page, loaded ahead so no test times its download.
await import("@/components/authenticated-decision-tools");

type AudienceHint = typeof defaultPresentationPrefs.audienceHint;

const FIRST_DECISION = dockedChatLegalPayloads.decision;
const SECOND_DECISION = dockedChatLegalPayloads.bilingualDecision;
const SCOPE = {
  organizationId: MEMBER_SESSION.session.activeOrganizationId,
  userId: MEMBER_SESSION.session.userId,
};
const OTHER_ORGANIZATION_ID = "org_2";
const SAVED_CHAT_ID = toChatThreadId("0b1c2d3e-4f50-4a6b-8c7d-000000000001");

type PageDecision = typeof FIRST_DECISION | typeof SECOND_DECISION;

const detailsTabId = (decision: PageDecision) =>
  createCaseDecisionDetailsTab({
    ...decision,
    decisionId: decision.id,
  }).id;

/** What the shell around the page draws at the moment. */
const pageStore = createStore<{
  decision: PageDecision;
  dock: "mounted" | "absent";
}>(() => ({ decision: FIRST_DECISION, dock: "mounted" }));

const initialInspector = useInspectorTabsStore.getState();
const clients: InstanceType<typeof QueryClient>[] = [];
let uninstallStorage: (() => void) | undefined;

const area = (name: "local" | "session") =>
  browserStorage(name) ?? panic(`Test requires ${name} browser storage`);

afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  uninstallStorage?.();
  uninstallStorage = undefined;
  releaseUserStorage();
  area("local").clear();
  area("session").clear();
  startNewPageLoadForTest();
  pageStore.setState(pageStore.getInitialState(), true);
  useInspectorTabsStore.setState(initialInspector, true);
  useLegalDocumentChatThreads.setState({ threadIdByDocumentKey: {} });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** The law shell's dock: the member it is given is the one the shell reads. */
const ShellDock = () => {
  const audience = usePublicAudience();
  return (
    <AuthenticatedUserProvider
      user={audience.type === "member" ? audience.user : null}
    >
      <SidebarProvider defaultOpen>
        {/* The workspace inspector's own chunk is not under test. */}
        <PublicLawInspector sessionInspector={<span hidden />} />
      </SidebarProvider>
    </AuthenticatedUserProvider>
  );
};

const DecisionPage = () => {
  const { decision, dock } = useStore(pageStore);
  return (
    <>
      {dock === "mounted" && <ShellDock />}
      <PublicDecisionViewer
        decision={decision}
        key={decision.id}
        rest={{ type: "complete" }}
        routeId="/law/$country/cases/$court/$slug"
      />
    </>
  );
};

const renderDecisionPage = async (lastVisit: AudienceHint) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const initialPrefs = { ...defaultPresentationPrefs, audienceHint: lastVisit };
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [DECISION_PATH] }),
    routeTree: createRootRoute({ component: DecisionPage }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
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
  return client;
};

type Client = InstanceType<typeof QueryClient>;

/**
 * Answers the session for a member of `organizationId` and waits until the
 * page has also read whether the member has a conversation about the decision,
 * so everything the page seeds on its own has had its turn.
 */
const answerMemberSession = async (
  client: Client,
  organizationId = SCOPE.organizationId,
) => {
  await act(async () => {
    client.setQueryData(professionalUseKey(SCOPE.userId), {
      status: "accepted",
      statementVersion: "2026-10",
      termsVersion: "2026-10",
      acceptedAt: MEMBER_SESSION.session.createdAt.toISOString(),
    });
    client.setQueryData(sessionOptions.queryKey, {
      ...MEMBER_SESSION,
      session: {
        ...MEMBER_SESSION.session,
        activeOrganizationId: organizationId,
      },
    });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(
      client.getQueryState(
        decisionChatThreadOptions({
          activeOrganizationId: organizationId,
          key: {
            decisionId: pageStore.getState().decision.id,
            userId: SCOPE.userId,
          },
        }).queryKey,
      )?.status,
    ).toBe("success");
  });
};

type OpenAsMemberOptions = {
  /** What the reader does while the saved state is not attached yet. */
  beforeAttach?: () => void;
  lastVisit: AudienceHint;
};

const openWithTheSession = async ({
  beforeAttach,
  lastVisit,
}: OpenAsMemberOptions) => {
  const client = await renderDecisionPage(lastVisit);
  uninstallStorage = installUserScopedStorage(client);
  act(() => beforeAttach?.());
  await answerMemberSession(client);
  return client;
};

/**
 * The member's saved tabs attach to the inspector through the dock and the
 * browser's storage owner; the page learns of the member from the session.
 * Nothing orders the two, so every outcome is checked in each order.
 */
const ARRIVALS = [
  {
    arrival: "saved tabs attach with the session",
    openAsMember: openWithTheSession,
  },
  {
    arrival: "storage owner is named after the page",
    openAsMember: async ({ beforeAttach, lastVisit }: OpenAsMemberOptions) => {
      const client = await renderDecisionPage(lastVisit);
      await answerMemberSession(client);
      act(() => beforeAttach?.());
      act(() => assignUserStorage(SCOPE.userId));
      uninstallStorage = installUserScopedStorage(client);
      return client;
    },
  },
  {
    arrival: "dock mounts after the page",
    openAsMember: async ({ beforeAttach, lastVisit }: OpenAsMemberOptions) => {
      pageStore.setState({ dock: "absent" });
      const client = await renderDecisionPage(lastVisit);
      uninstallStorage = installUserScopedStorage(client);
      await answerMemberSession(client);
      act(() => beforeAttach?.());
      act(() => pageStore.setState({ dock: "mounted" }));
      return client;
    },
  },
];

/** A browser last used by the member waits for the session; any other one
 *  draws the visitor's page, with its details tab, until the session answers. */
const LAST_VISITS: readonly { lastVisit: AudienceHint }[] = [
  { lastVisit: "member" },
  { lastVisit: "visitor" },
];

const ORDERS = ARRIVALS.flatMap((arrival) =>
  LAST_VISITS.map((visit) => ({ ...arrival, ...visit })),
);

const isDecisionChat = (
  tab: ReturnType<typeof useInspectorTabsStore.getState>["tabs"][number],
) =>
  tab.type === "chat" &&
  tab.activeLegalKey === decisionChatKey(pageStore.getState().decision.id);

/** The rail once the page has seeded everything a member's page seeds. */
const settledRail = async () => {
  await waitFor(() => {
    expect(useInspectorTabsStore.getState().tabs.some(isDecisionChat)).toBe(
      true,
    );
  });
  return rail();
};

/** The rail as the reader sees it: its tabs, the one in front, and the pane. */
const rail = () => {
  const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
  const name = (tab: (typeof tabs)[number]) =>
    isDecisionChat(tab) ? "decision chat" : tab.id;
  const active = tabs.find((tab) => tab.id === activeId);
  return {
    active: active === undefined ? null : name(active),
    pane: minimized ? "folded" : "open",
    tabs: tabs.map(name),
  };
};

type SavedPane = "open" | "folded" | "never folded";

/** What the member left behind: one started chat, and the pane's state. */
const saveMemberTabs = (pane: SavedPane, scope = SCOPE) => {
  writePersistedState(inspectorStateEntry, scope, {
    activeId: SAVED_CHAT_ID,
    collapsedGroupIds: [],
    groupAssignments: {},
    groups: [],
    tabs: [
      {
        contextMatterIds: [],
        id: SAVED_CHAT_ID,
        label: "Saved chat",
        started: true,
        type: "chat",
      },
    ],
  }).unwrap();
  // The pane is only written once it changes: a member who never folded it
  // has tabs saved and no word on the pane, which stands open.
  if (pane !== "never folded") {
    writePersistedState(
      inspectorMinimizedEntry,
      scope,
      pane === "folded",
    ).unwrap();
  }
};

/** An earlier visit to a decision: its tabs are the page's, so none is saved,
 *  while the folded pane is. */
const saveVisitWithoutTabs = () => {
  writePersistedState(inspectorStateEntry, SCOPE, {
    activeId: null,
    collapsedGroupIds: [],
    groupAssignments: {},
    groups: [],
    tabs: [],
  }).unwrap();
  writePersistedState(inspectorMinimizedEntry, SCOPE, true).unwrap();
};

const EARLIER_VISITS = [
  { earlier: "no earlier visit", saveEarlierVisit: () => undefined },
  {
    earlier: "an earlier visit that left no tab",
    saveEarlierVisit: saveVisitWithoutTabs,
  },
];

const DETAILS = detailsTabId(FIRST_DECISION);

describe("the inspector of a decision page opened by a member", () => {
  test.each(
    ORDERS.flatMap((order) =>
      EARLIER_VISITS.map((earlier) => ({ ...order, ...earlier })),
    ),
  )(
    "holds the decision's tabs folded after $earlier: $arrival, last visit as $lastVisit",
    async ({ lastVisit, openAsMember, saveEarlierVisit }) => {
      saveEarlierVisit();
      await openAsMember({ lastVisit });

      expect(await settledRail()).toEqual({
        active: "decision chat",
        pane: "folded",
        tabs: [DETAILS, "decision chat"],
      });
      // The next page load starts from the same pane, whichever came first.
      expect(readPersistedState(inspectorMinimizedEntry, SCOPE)).toBe(true);
    },
  );

  test.each(
    ORDERS.flatMap((order) => [
      { ...order, pane: "open", saved: "open" } as const,
      { ...order, pane: "open", saved: "never folded" } as const,
      { ...order, pane: "folded", saved: "folded" } as const,
    ]),
  )(
    "adds the decision's tabs to saved ones, pane saved as $saved: $arrival, last visit as $lastVisit",
    async ({ lastVisit, openAsMember, pane, saved }) => {
      saveMemberTabs(saved);
      await openAsMember({ lastVisit });

      expect(await settledRail()).toEqual({
        active: "decision chat",
        pane,
        tabs: [SAVED_CHAT_ID, DETAILS, "decision chat"],
      });
    },
  );

  // Only a page drawn for a visitor first has a tab to open this early.
  test.each(
    ARRIVALS.flatMap((arrival) =>
      EARLIER_VISITS.map((earlier) => ({ ...arrival, ...earlier })),
    ),
  )(
    "stays open when the reader opened the pane before the saved state attached, after $earlier: $arrival",
    async ({ openAsMember, saveEarlierVisit }) => {
      saveEarlierVisit();
      await openAsMember({
        beforeAttach: () => {
          expect(rail()).toMatchObject({ pane: "folded", tabs: [DETAILS] });
          toggleInspectorPane();
        },
        lastVisit: "visitor",
      });

      expect(await settledRail()).toEqual({
        active: "decision chat",
        pane: "open",
        tabs: [DETAILS, "decision chat"],
      });
    },
  );

  test.each(
    ORDERS.flatMap((order) => [
      { ...order, pane: "open" } as const,
      { ...order, pane: "folded" } as const,
    ]),
  )(
    "keeps the pane $pane for the next decision: $arrival, last visit as $lastVisit",
    async ({ lastVisit, openAsMember, pane }) => {
      await openAsMember({ lastVisit });
      await settledRail();
      if (pane === "open") {
        act(toggleInspectorPane);
      }

      act(() => pageStore.setState({ decision: SECOND_DECISION }));

      expect(await settledRail()).toMatchObject({
        active: "decision chat",
        pane,
      });
      const tabIds = useInspectorTabsStore.getState().tabs.map(({ id }) => id);
      expect(tabIds).toContain(detailsTabId(SECOND_DECISION));
      expect(tabIds).not.toContain(DETAILS);
    },
  );

  test("leaves one organization's tabs behind when the member moves to another", async () => {
    saveMemberTabs("open");
    const client = await openWithTheSession({ lastVisit: "member" });
    expect((await settledRail()).tabs).toContain(SAVED_CHAT_ID);

    await answerMemberSession(client, OTHER_ORGANIZATION_ID);

    expect(await settledRail()).toEqual({
      active: "decision chat",
      pane: "folded",
      tabs: [DETAILS, "decision chat"],
    });
    expect(
      JSON.stringify(
        readPersistedState(inspectorStateEntry, {
          ...SCOPE,
          organizationId: OTHER_ORGANIZATION_ID,
        }),
      ),
    ).not.toContain(SAVED_CHAT_ID);
    // The first organization keeps what the member left there.
    expect(
      JSON.stringify(readPersistedState(inspectorStateEntry, SCOPE)),
    ).toContain(SAVED_CHAT_ID);
  });

  test("leaves the member's tabs behind on sign-out", async () => {
    saveMemberTabs("open");
    const client = await openWithTheSession({ lastVisit: "member" });
    expect((await settledRail()).tabs).toContain(SAVED_CHAT_ID);

    await act(async () => {
      client.setQueryData(sessionOptions.queryKey, null);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(rail()).toEqual({
        active: DETAILS,
        pane: "folded",
        tabs: [DETAILS],
      });
    });
  });
});

describe("the inspector of a decision page opened by a visitor", () => {
  test.each(LAST_VISITS)(
    "holds the decision's facts folded until the reader opens them: last visit as $lastVisit",
    async ({ lastVisit }) => {
      const client = await renderDecisionPage(lastVisit);
      uninstallStorage = installUserScopedStorage(client);
      await act(async () => {
        client.setQueryData(sessionOptions.queryKey, null);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(rail()).toEqual({
          active: DETAILS,
          pane: "folded",
          tabs: [DETAILS],
        });
      });

      fireEvent.click(screen.getByRole("button", { name: "Show pane" }));

      expect(rail().pane).toBe("open");
      expect(
        useInspectorTabsStore
          .getState()
          .tabs.map((tab) => (tab.type === "view" ? tab.viewType : tab.type)),
      ).toEqual([CASE_DECISION_DETAILS_VIEW]);
    },
  );
});
