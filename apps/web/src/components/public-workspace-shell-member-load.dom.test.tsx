import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
// The build defines these.
Object.assign(globalThis, {
  __APP_VERSION__: "test",
  __APP_COMMIT_SHA__: "0000000000000000000000000000000000000000",
});

// The build turns a `?worker&url` import into the emitted worker's URL; the
// member's inspector only holds on to it.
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
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/search/hits")) {
      return Response.json({ hits: [], nextCursor: null });
    }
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

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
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
const { assignUserStorage, releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { toSafeId } = await import("@/lib/safe-id");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { createRouteErrorLifecycleController } =
  await import("@/lib/analytics/route-error-lifecycle");
const { RouteErrorLifecycleProvider } =
  await import("@/lib/analytics/route-error-lifecycle-context");
const { writePersistedState } = await import("@/lib/persisted-state/registry");
const { PLAYBOOK_DRAFT_VIEW } =
  await import("@/lib/knowledge/playbook-draft-view");
const { inspectorMinimizedEntry, inspectorStateEntry } =
  await import("@/components/inspector/inspector-storage-keys");
const { createCaseDecisionDetailsTab } =
  await import("@/components/inspector/case-decision-details-view");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { PublicWorkspaceShell } =
  await import("@/components/public-workspace-shell");
const { KnowledgePublicFrame } =
  await import("@/routes/-knowledge-public-frame");
const { PublicLawShell } =
  await import("@/routes/law/-components/public-law-shell");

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

const renderShell = async (
  shell: ReactElement = (
    <PublicWorkspaceShell content={<main />} topBar={<header />} />
  ),
) => {
  const rootRoute = createRootRoute({ component: () => shell });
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
  const routeErrors = createRouteErrorLifecycleController({
    captureError: () => undefined,
    captureRouteErrorLifecycle: async () => undefined,
  });
  const view = render(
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
                <RouteErrorLifecycleProvider controller={routeErrors}>
                  <RouterProvider router={router} />
                </RouteErrorLifecycleProvider>
              </ActionCapabilitiesProvider>
            </PresentationPrefsProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { ...view, router };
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

const answerMember = () => {
  act(() => {
    seedMember();
  });
};

const only = (elements: NodeListOf<Element>) => {
  expect(elements).toHaveLength(1);
  return elements.item(0);
};

const field = <input aria-label={messages.common.search} dir="ltr" />;

// First, while the member's inspector is still a chunk nobody has loaded.
test("a member is neither asked to sign in nor taken off the page while their inspector loads", async () => {
  const { getByRole, queryByRole, router } = await renderShell(
    <KnowledgePublicFrame>{field}</KnowledgePublicFrame>,
  );
  const pressRail = () => {
    fireEvent.click(getByRole("button", { name: /^(?:Open|New) chat/u }));
    fireEvent.click(getByRole("button", { name: messages.inspector.showPane }));
  };
  // The session is still being read.
  pressRail();
  // It has answered; the storage it opens has not, so no tab is back yet.
  answerMember();
  pressRail();
  await act(async () => await import("@/components/public-member-inspector"));
  pressRail();

  expect(router.state.location.pathname).toBe("/law/cases");
  expect(queryByRole("dialog")).toBeNull();
  expect(useInspectorTabsStore.getState().tabs).toEqual([]);
});

// A Suspense boundary that suspends again keeps what it showed in the page,
// hidden, beside its fallback: two sidebars, one of them out of reach.
test("a member's page holds one sidebar while the session answers and the sidebar's code loads", async () => {
  const { container } = await renderShell();
  const waiting = only(
    container.querySelectorAll('[data-audience="member-loading"]'),
  );

  // Synchronous: on a first load the sidebar's code cannot arrive before the
  // assertions, so what they see is its loading view; later the sidebar.
  answerMember();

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

const SCOPE = {
  organizationId: MEMBER_SESSION.session.activeOrganizationId,
  userId: MEMBER_SESSION.session.userId,
};
const THREAD_ID = toChatThreadId("0b1c2d3e-4f50-4a6b-8c7d-000000000001");
const CHAT = "Lease questions";
const PLAYBOOK = "Lease playbook";

/** A chat and a playbook, the chat in front, in the member's storage. */
const saveTabs = () => {
  writePersistedState(inspectorStateEntry, SCOPE, {
    activeId: THREAD_ID,
    collapsedGroupIds: [],
    groupAssignments: {},
    groups: [],
    tabs: [
      {
        contextMatterIds: [],
        id: THREAD_ID,
        label: CHAT,
        started: true,
        type: "chat",
      },
      {
        id: "playbook-tab",
        label: PLAYBOOK,
        payload: { type: "pending" },
        type: "view",
        viewType: PLAYBOOK_DRAFT_VIEW,
      },
    ],
  }).unwrap();
  writePersistedState(inspectorMinimizedEntry, SCOPE, false).unwrap();
};

const forgetMember = async () => {
  await act(async () => cleanup());
  useInspectorTabsStore.setState({ tabs: [], activeId: null });
  releaseUserStorage();
};

const PAGES = [
  { page: "a law page", shell: <PublicLawShell content={field} /> },
  {
    page: "a published Knowledge page",
    shell: <KnowledgePublicFrame>{field}</KnowledgePublicFrame>,
  },
];

test.each(PAGES)(
  "a member's open tabs are docked beside $page, which stays mounted",
  async ({ shell }) => {
    act(() => assignUserStorage(SCOPE.userId));
    try {
      saveTabs();
      const { container, findByRole, getByRole } = await renderShell(shell);
      const search = getByRole("textbox", { name: messages.common.search });
      fireEvent.change(search, { target: { value: "lease" } });
      answerMember();

      expect(await findByRole("button", { name: CHAT })).toBeTruthy();
      const { activeId, tabs } = useInspectorTabsStore.getState();
      expect(activeId).toBe(THREAD_ID);
      expect(tabs.map(({ id }) => id)).toEqual([THREAD_ID, "playbook-tab"]);
      // Neither page opens a playbook itself; its tab still has its own icon,
      // not the initials of a tab no view is registered for.
      const playbook = getByRole("button", { name: PLAYBOOK });
      expect(playbook.querySelector("svg")).not.toBeNull();
      only(container.querySelectorAll('[data-slot="inspector-rail"]'));
      // The same field, not a new one that happens to look like it.
      expect(getByRole("textbox", { name: messages.common.search })).toBe(
        search,
      );
      expect(search).toHaveProperty("value", "lease");
    } finally {
      await forgetMember();
    }
  },
);

test("a visitor's dock draws a decision, never what only a member opens, once the session cannot be read", async () => {
  act(() => assignUserStorage(SCOPE.userId));
  try {
    saveTabs();
    const { findByRole, getByRole, queryByRole } = await renderShell(
      <PublicLawShell content={field} />,
    );
    answerMember();
    await findByRole("button", { name: PLAYBOOK });
    const decision = createCaseDecisionDetailsTab({
      caseNumber: "27 Cdo 59/2022",
      country: "CZE",
      court: "Nejvyšší soud",
      decisionId: toSafeId<"caseLawDecision">(
        "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
      ),
      language: "cs",
      languageAlternates: [],
      slug: "27-cdo-59-2022",
    });
    act(() => {
      useInspectorTabsStore.getState().openView(decision);
      useInspectorTabsStore.getState().setActive("playbook-tab");
    });

    act(() => {
      client
        .getQueryCache()
        .find({ queryKey: sessionOptions.queryKey })
        ?.setState({
          error: new TypeError("Failed to fetch"),
          fetchStatus: "idle",
          status: "error",
        });
    });

    expect(getByRole("button", { name: decision.label })).toBeTruthy();
    expect(queryByRole("button", { name: PLAYBOOK })).toBeNull();
    expect(document.body.textContent).not.toContain(PLAYBOOK);
  } finally {
    await forgetMember();
  }
});

test.each(PAGES)(
  "on a phone $page opens a member's pane, once their tabs are back",
  async ({ shell }) => {
    const matchMedia = window.matchMedia.bind(window);
    const phone = spyOn(window, "matchMedia").mockImplementation(() =>
      matchMedia("(max-width: 1px)"),
    );
    try {
      const { container, getByRole } = await renderShell(shell);
      const triggers = () =>
        container.querySelectorAll('header [data-slot="panel-trigger"]');
      const trigger = () => only(triggers());
      const isDisabled = () =>
        trigger().getAttribute("aria-disabled") === "true";
      expect(triggers()).toHaveLength(0);
      answerMember();
      await act(
        async () => await import("@/components/public-member-inspector"),
      );
      // Their storage has not opened: pressing must not start a chat beside
      // the one they left.
      expect(isDisabled()).toBe(true);
      fireEvent.click(trigger());
      expect(useInspectorTabsStore.getState().tabs).toEqual([]);

      act(() => {
        assignUserStorage(SCOPE.userId);
        saveTabs();
        writePersistedState(inspectorMinimizedEntry, SCOPE, true).unwrap();
      });
      await waitFor(() => expect(isDisabled()).toBe(false));
      fireEvent.click(trigger());
      const { minimized, tabs } = useInspectorTabsStore.getState();
      expect(tabs.map(({ id }) => id)).toEqual([THREAD_ID, "playbook-tab"]);
      expect(minimized).toBe(false);
      expect(getByRole("dialog")).toBeTruthy();
    } finally {
      phone.mockRestore();
      await forgetMember();
    }
  },
);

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

const screenSize = async () => {
  const { DetachedWindowAPI } = await import("happy-dom");
  if (
    !("happyDOM" in window) ||
    !(window.happyDOM instanceof DetachedWindowAPI)
  ) {
    throw new Error("The test needs a resizable window");
  }
  const browser = window.happyDOM;
  const original = window.innerWidth;
  const resize = (width: number) => act(() => browser.setViewport({ width }));
  return { resize, original };
};

test("feedback stays open when the menu closes and the phone turns", async () => {
  const { resize, original } = await screenSize();
  try {
    resize(390);
    client.setQueryData(sessionOptions.queryKey, null);
    const page = await renderShell(
      <KnowledgePublicFrame>
        <main />
      </KnowledgePublicFrame>,
    );
    const menu = { name: messages.navigation.sidebar };
    const trigger = await page.findByRole("button", {
      name: messages.navigation.toggleSidebar,
    });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    await page.findByRole("dialog", menu);
    const report = await page.findByRole("button", {
      name: messages.feedback.trigger,
    });
    act(() => report.focus());
    fireEvent.click(report);
    const subject = messages.feedback.subject;
    const value = "Please keep my paragraph";
    fireEvent.change(await page.findByLabelText(subject), {
      target: { value },
    });
    await waitFor(() =>
      expect(
        document.querySelector(
          '[data-sidebar="sidebar"][data-mobile="true"]',
        ) === null,
      ).toBe(true),
    );
    expect(page.getByLabelText(subject)).toHaveProperty("value", value);
    expect(page.getByRole("dialog").contains(document.activeElement)).toBe(
      true,
    );
    resize(1280);
    await waitFor(() =>
      expect(page.queryByRole("dialog", menu) === null).toBe(true),
    );
    expect(page.queryByLabelText(subject)).toHaveProperty("value", value);
    resize(390);
    expect(page.queryByRole("dialog", menu) === null).toBe(true);
    expect(page.getByLabelText(subject)).toHaveProperty("value", value);
    const cancel = page.getByRole("button", { name: messages.common.cancel });
    fireEvent.click(cancel);
    await page.findByText(/Unsaved changes/u);
    expect(page.getByLabelText(subject)).toHaveProperty("value", value);
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(page.queryByLabelText(subject) === null).toBe(true),
    );
    const replacement = await page.findByRole("button", {
      name: messages.navigation.toggleSidebar,
    });
    expect(trigger.isConnected).toBe(false);
    await waitFor(() =>
      expect(document.activeElement === replacement).toBe(true),
    );
  } finally {
    resize(original);
  }
});

const sidebarDialogs = [
  { entry: messages.navigation.search, title: messages.common.search },
  {
    entry: messages.guides.help.buttonLabel,
    title: messages.guides.help.title,
  },
  { entry: messages.feedback.trigger, title: messages.feedback.title },
];

for (const width of [390, 1280]) {
  for (const { entry, title } of sidebarDialogs) {
    for (const close of ["Escape", "Close"]) {
      test(`${entry} returns focus after ${close} at ${width}px`, async () => {
        const { resize, original } = await screenSize();
        try {
          resize(width);
          if (entry === messages.feedback.trigger) {
            client.setQueryData(sessionOptions.queryKey, null);
          } else {
            seedMember();
          }
          const page = await renderShell(
            <KnowledgePublicFrame>
              <main />
            </KnowledgePublicFrame>,
          );
          const trigger =
            width === 390
              ? await page.findByRole("button", {
                  name: messages.navigation.toggleSidebar,
                })
              : null;
          if (trigger) {
            act(() => trigger.focus());
            fireEvent.click(trigger);
          }
          const item = await page.findByRole("button", { name: entry });
          act(() => item.focus());
          fireEvent.click(item);
          const popup = await page.findByRole("dialog", { name: title });
          await waitFor(() =>
            expect(popup.contains(document.activeElement)).toBe(true),
          );
          if (close === "Escape") {
            fireEvent.keyDown(document.activeElement ?? popup, {
              key: "Escape",
              code: "Escape",
            });
          } else {
            fireEvent.click(
              within(popup).getByRole("button", {
                name: messages.common.close,
              }),
            );
          }
          await waitFor(() => expect(popup.isConnected).toBe(false));
          await waitFor(() =>
            expect(document.activeElement === (trigger ?? item)).toBe(true),
          );
        } finally {
          resize(original);
        }
      });
    }
  }
  test(`Search launched from the keyboard restores the previous focus at ${width}px`, async () => {
    const { resize, original } = await screenSize();
    try {
      resize(width);
      seedMember();
      const page = await renderShell(
        <KnowledgePublicFrame>
          <button type="button">{messages.common.save}</button>
        </KnowledgePublicFrame>,
      );
      const start = await page.findByRole("button", {
        name: messages.common.save,
      });
      if (width === 1280) {
        await page.findByText(messages.common.matters);
      }
      act(() => start.focus());
      fireEvent.keyDown(start, { key: "k", code: "KeyK", ctrlKey: true });
      const popup = await page.findByRole("dialog", {
        name: messages.common.search,
      });
      fireEvent.keyDown(document.activeElement ?? popup, {
        key: "Escape",
        code: "Escape",
      });
      await waitFor(() => expect(popup.isConnected).toBe(false));
      await waitFor(() => expect(document.activeElement === start).toBe(true));
    } finally {
      resize(original);
    }
  });
}

test("opening Search from its menu replaces an interrupted shortcut's focus target", async () => {
  seedMember();
  const page = await renderShell(
    <KnowledgePublicFrame>
      <button type="button">{messages.common.save}</button>
    </KnowledgePublicFrame>,
  );
  const item = await page.findByRole("button", {
    name: messages.navigation.search,
  });
  const start = page.getByRole("button", { name: messages.common.save });
  act(() => {
    start.focus();
    for (const key of ["k", "k"]) {
      fireEvent.keyDown(start, { key, code: "KeyK", ctrlKey: true });
      fireEvent.keyUp(start, { key, code: "KeyK", ctrlKey: true });
    }
  });
  expect(
    page.queryByRole("dialog", { name: messages.common.search }),
  ).toBeNull();
  act(() => item.focus());
  fireEvent.contextMenu(item);
  fireEvent.click(
    await page.findByRole("menuitem", { name: messages.navigation.search }),
  );
  const popup = await page.findByRole("dialog", {
    name: messages.common.search,
  });
  fireEvent.click(
    within(popup).getByRole("button", { name: messages.common.close }),
  );
  await waitFor(() => expect(popup.isConnected).toBe(false));
  await waitFor(() => expect(document.activeElement === item).toBe(true));
});

const { useKeyboardShortcutsDialogStore } =
  await import("@/lib/keyboard-shortcuts-dialog-store");
const { Dialog, DialogPopup, DialogTitle } = await import("@stll/ui/dialog");

// The real actions drive these stores. Put a field at the destination and
// claim focus as soon as its DOM node is attached, before the next microtask.
const destinationLabel = messages.feedback.subject;
const focusField = (destination: HTMLInputElement | null) => {
  if (destination) {
    destination.focus();
    if (destination.ownerDocument.activeElement === destination) {
      destination.setRangeText("a");
    }
  }
};
const ActionDestination = () => {
  const shortcuts = useKeyboardShortcutsDialogStore((state) => state.isOpen);
  const chat = useInspectorTabsStore((state) => state.activeId);
  const destination = (
    <input aria-label={destinationLabel} dir="ltr" ref={focusField} />
  );
  if (shortcuts) {
    return (
      <Dialog open>
        <DialogPopup>
          <DialogTitle>{messages.navigation.shortcutsDialog.title}</DialogTitle>
          {destination}
        </DialogPopup>
      </Dialog>
    );
  }
  return chat === null ? null : destination;
};

for (const width of [390, 1280]) {
  for (const { entry, title, action } of [
    {
      entry: messages.navigation.search,
      title: messages.common.search,
      action: messages.chat.newChat,
    },
    {
      entry: messages.guides.help.buttonLabel,
      title: messages.guides.help.title,
      action: messages.navigation.shortcutsDialog.title,
    },
  ]) {
    test(`${entry} leaves the new field focused after ${action} at ${width}px`, async () => {
      const { resize, original } = await screenSize();
      try {
        resize(width);
        seedMember();
        useInspectorTabsStore.setState({ tabs: [], activeId: null });
        const page = await renderShell(
          <KnowledgePublicFrame>
            <ActionDestination />
          </KnowledgePublicFrame>,
        );
        if (width === 390) {
          const menu = await page.findByRole("button", {
            name: messages.navigation.toggleSidebar,
          });
          act(() => menu.focus());
          fireEvent.click(menu);
        }
        const item = await page.findByRole("button", { name: entry });
        act(() => item.focus());
        fireEvent.click(item);
        const popup = await page.findByRole("dialog", { name: title });
        const command = await within(popup).findByText(action);
        fireEvent.click(command);
        const destination = await page.findByLabelText(destinationLabel);
        await waitFor(() => expect(popup.isConnected).toBe(false));
        expect(document.activeElement === destination).toBe(true);
        expect(destination).toHaveProperty("value", "a");
        if (document.activeElement instanceof HTMLInputElement) {
          document.activeElement.setRangeText("b", 1, 1);
        }
        expect(destination).toHaveProperty("value", "ab");
      } finally {
        act(() => {
          useKeyboardShortcutsDialogStore.getState().setOpen(false);
          useInspectorTabsStore.setState({ tabs: [], activeId: null });
        });
        resize(original);
      }
    });
  }
}

const { SearchMissElsewhere } =
  await import("@/components/search-miss-elsewhere");
const { toSearchQuery } = await import("@/components/collection-empty.logic");
const { GUIDE_DRAWER_OPEN_SOURCES, useGuideDrawerStore } =
  await import("@/features/guides/guide-drawer-store");

const OtherOpeners = () => (
  <>
    <SearchMissElsewhere
      query={toSearchQuery("lease")}
      field={null}
      own={{ placement: "omitted", kind: "matter" }}
      lead={{
        groups: <span>{toSearchQuery("lease")}</span>,
        status: { type: "ready", rows: 1 },
        shownMatterIds: new Set<string>(),
      }}
    />
    <button
      type="button"
      onClick={() =>
        useGuideDrawerStore
          .getState()
          .open(GUIDE_DRAWER_OPEN_SOURCES.onboarding)
      }
    >
      {messages.onboarding.continue}
    </button>
  </>
);

for (const width of [390, 1280]) {
  for (const { entry, title } of [
    { entry: messages.search.miss.showAll, title: messages.common.search },
    { entry: messages.onboarding.continue, title: messages.guides.help.title },
  ]) {
    for (const close of ["Escape", "Close"]) {
      test(`${entry} outside the sidebar gets focus back after ${close} at ${width}px`, async () => {
        const { resize, original } = await screenSize();
        try {
          resize(width);
          seedMember();
          const page = await renderShell(
            <KnowledgePublicFrame>
              <OtherOpeners />
            </KnowledgePublicFrame>,
          );
          const opener = await page.findByRole("button", { name: entry });
          act(() => opener.focus());
          fireEvent.click(opener);
          const popup = await page.findByRole("dialog", { name: title });
          await waitFor(() =>
            expect(popup.contains(document.activeElement)).toBe(true),
          );
          if (close === "Escape") {
            fireEvent.keyDown(document.activeElement ?? popup, {
              key: "Escape",
              code: "Escape",
            });
          } else {
            fireEvent.click(
              within(popup).getByRole("button", {
                name: messages.common.close,
              }),
            );
          }
          await waitFor(() => expect(popup.isConnected).toBe(false));
          expect(document.activeElement === opener).toBe(true);
        } finally {
          resize(original);
        }
      });
    }
  }
}
