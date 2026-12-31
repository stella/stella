import { useState } from "react";
import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { browserStorage } from "@/lib/account/browser-storage";

const DECISION_HREF = "/law/cze/cases/ns/27-cdo-59-2022";

GlobalRegistrator.register({ url: `http://localhost:3000${DECISION_HREF}` });

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { createCaseDecisionDetailsTab } =
  await import("@/components/inspector/case-decision-details-view");
const { INSPECTOR_PANE_INTENT } =
  await import("@/components/inspector/inspector-store-types");
const {
  inspectorMinimizedEntry,
  inspectorRestorePendingEntry,
  inspectorStateEntry,
} = await import("@/components/inspector/inspector-storage-keys");
const { inspectorScopeKey } =
  await import("@/components/inspector/inspector-broadcast");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { keepMarkdownDraft } =
  await import("@/components/inspector/markdown-drafts");
// Loaded here, so that rendering it below only has a settled import to await.
await import("@/components/public-member-inspector");
const { SidebarProvider } = await import("@/components/sidebar");
const { decisionChatKey } =
  await import("@/features/chat/legal-document-chat-key");
const { useLegalDocumentChatThreads } =
  await import("@/features/chat/legal-document-chat-threads");
const en = (await import("@/i18n/langs/en.json")).default;
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");
const { releaseUserStorage } =
  await import("@/lib/account/user-scoped-storage");
const { rootKeys } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { readPersistedState, writePersistedState } =
  await import("@/lib/persisted-state/registry");
const { toSafeId } = await import("@/lib/safe-id");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { PublicLawInspector } =
  await import("@/routes/law/-components/public-law-inspector");

const localArea = () =>
  browserStorage("local") ?? panic("Test requires local browser storage");

const MEMBER = {
  activeOrganizationId: "organization-1",
  email: "member@example.com",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
type Member = typeof MEMBER;
const DECISION_ID = toSafeId<"caseLawDecision">(
  "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d",
);
const SAVED_THREAD_ID = toChatThreadId("0b1c2d3e-4f50-4a6b-8c7d-000000000001");
const DETAILS_TAB = createCaseDecisionDetailsTab({
  caseNumber: "27 Cdo 59/2022",
  country: "CZE",
  court: "Nejvyšší soud",
  decisionId: DECISION_ID,
  language: "cs",
  languageAlternates: [],
  slug: "27-cdo-59-2022",
});

const inspectorScope = {
  organizationId: MEMBER.activeOrganizationId,
  userId: MEMBER.id,
};

let uninstallStorage: (() => void) | undefined;

afterEach(async () => {
  await act(async () => cleanup());
  uninstallStorage?.();
  uninstallStorage = undefined;
  releaseUserStorage();
  localArea().clear();
  useLegalDocumentChatThreads.setState({ threadIdByDocumentKey: {} });
  useInspectorTabsStore.setState({
    tabs: [],
    groups: [],
    groupAssignments: {},
    collapsedGroupIds: [],
    activeId: null,
    minimized: false,
    reviveSuggestion: null,
  });
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** What a member left behind: the decision's chat tab, with the pane folded. */
const persistDecisionChat = () => {
  writePersistedState(inspectorStateEntry, inspectorScope, {
    activeId: SAVED_THREAD_ID,
    collapsedGroupIds: [],
    groupAssignments: {},
    groups: [],
    tabs: [
      {
        activeLegalKey: decisionChatKey(DECISION_ID),
        contextMatterIds: [],
        id: SAVED_THREAD_ID,
        label: "Decision chat",
        started: true,
        type: "chat",
      },
    ],
  }).unwrap();
  writePersistedState(inspectorMinimizedEntry, inspectorScope, true).unwrap();
};

const rootRoute = createRootRoute();
const router = createRouter({
  history: createMemoryHistory({ initialEntries: [DECISION_HREF] }),
  routeTree: rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/auth" }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: "/law/$country/cases/$court/$slug",
    }),
  ]),
});

/** The public law shell's inspector, as a signed-in member gets it. */
const memberInspector = (
  client: QueryClient,
  {
    member,
    sessionInspector,
  }: { member: Member; sessionInspector: ReactElement },
) => (
  <QueryClientProvider client={client}>
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <RouterContextProvider router={router}>
        <SidebarProvider defaultOpen>
          <AuthenticatedUserProvider user={member}>
            <PublicLawInspector sessionInspector={sessionInspector} />
          </AuthenticatedUserProvider>
        </SidebarProvider>
      </RouterContextProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const renderMemberInspector = async (client: QueryClient) => {
  const view = render(
    memberInspector(client, {
      member: MEMBER,
      // Keep the lazy chat/editor chunk out of this persistence test so an
      // unawaited Suspense import cannot race with cleanup().
      sessionInspector: <span hidden />,
    }),
  );
  await waitForRestore();
  return view;
};

/** The dock is a chunk of its own; its member's tabs are back once it is in. */
const waitForRestore = async () =>
  await waitFor(() =>
    expect(useInspectorTabsStore.getState().attachedScopeKey).toBe(
      inspectorScopeKey(inspectorScope),
    ),
  );

/**
 * The decision page's own seeding, in its order: the details tab, then the
 * decision's chat as a reader whose conversation the server could not name
 * opens it. Without the restore, that chat would land on a fresh thread
 * nobody has written in, beside nothing the member left behind.
 */
const openDecisionPage = () => {
  const store = useInspectorTabsStore.getState();
  store.openView({
    ...DETAILS_TAB,
    ownerRouteId: "/law/$country/cases/$court/$slug",
    pane: INSPECTOR_PANE_INTENT.keep,
  });
  store.openChat({
    activeLegalKey: decisionChatKey(DECISION_ID),
    pane: INSPECTOR_PANE_INTENT.keep,
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
};

describe("a member returning to a decision on the public law surface", () => {
  test("keeps the pane open when navigation remounts member persistence", async () => {
    const client = new QueryClient();
    uninstallStorage = installUserScopedStorage(client);
    act(() => {
      client.setQueryData(rootKeys.session, { user: { id: MEMBER.id } });
    });
    persistDecisionChat();
    writePersistedState(
      inspectorMinimizedEntry,
      inspectorScope,
      false,
    ).unwrap();

    const firstShell = await renderMemberInspector(client);
    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(
      readPersistedState(inspectorRestorePendingEntry, inspectorScope),
    ).not.toBe("");
    firstShell.unmount();
    await renderMemberInspector(client);

    expect(useInspectorTabsStore.getState().minimized).toBe(false);
    expect(useInspectorTabsStore.getState().activeId).toBe(SAVED_THREAD_ID);
  });

  test("continues the decision's saved chat beside the page's own tabs", async () => {
    const client = new QueryClient();
    uninstallStorage = installUserScopedStorage(client);
    act(() => {
      client.setQueryData(rootKeys.session, { user: { id: MEMBER.id } });
    });
    persistDecisionChat();

    await renderMemberInspector(client);
    act(openDecisionPage);

    const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
    const chats = tabs.filter((tab) => tab.type === "chat");
    // The saved conversation, not a fresh thread minted for the page.
    expect(chats.map((tab) => tab.id)).toEqual([SAVED_THREAD_ID]);
    expect(activeId).toBe(SAVED_THREAD_ID);
    // The page's details tab sits beside it, and the pane stays as the
    // member left it.
    expect(tabs.map((tab) => tab.id)).toContain(DETAILS_TAB.id);
    expect(minimized).toBe(true);
  });

  test("asks before a file tab with unsaved text closes behind a folded pane", async () => {
    const matterId = toSafeId<"workspace">("matter");
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    });
    uninstallStorage = installUserScopedStorage(client);
    act(() => {
      client.setQueryData(rootKeys.session, { user: { id: MEMBER.id } });
    });
    client.setQueryData(workspacesNavigationOptions(inspectorScope).queryKey, {
      workspaces: [
        {
          client: null,
          clientId: null,
          color: null,
          defaultViewId: null,
          id: matterId,
          lastActivityAt: new Date("2026-10-11T12:00:00.000Z"),
          name: "Review",
          reference: "M-1",
          status: "active",
        },
      ],
      features: { timeBilling: false },
    });
    const view = await renderMemberInspector(client);
    act(() => {
      const store = useInspectorTabsStore.getState();
      store.openFile({
        id: "field",
        entityId: "entity",
        workspaceId: matterId,
        label: "notes.md",
        fileName: "notes.md",
        mimeType: "text/markdown",
        pdfFileId: null,
      });
      store.setMinimized(true);
      keepMarkdownDraft("field", "Typed");
      store.closeTab("field");
    });
    expect(useInspectorTabsStore.getState().tabs).toHaveLength(1);
    fireEvent.click(
      await view.findByRole("button", { name: en.common.leaveUnsavedAction }),
    );
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  test("gets another inspector in another organization", async () => {
    const client = new QueryClient();
    uninstallStorage = installUserScopedStorage(client);
    act(() => {
      client.setQueryData(rootKeys.session, { user: { id: MEMBER.id } });
    });
    let mounted = 0;
    // Holds what the first organization left in it for as long as it lives.
    const Held = () => {
      const [instance] = useState(() => (mounted += 1));
      return <output>{instance}</output>;
    };
    const sessionInspector = <Held />;
    const view = render(
      memberInspector(client, { member: MEMBER, sessionInspector }),
    );
    expect((await view.findByRole("status")).textContent).toBe("1");

    view.rerender(
      memberInspector(client, {
        member: { ...MEMBER, activeOrganizationId: "organization-2" },
        sessionInspector,
      }),
    );
    expect((await view.findByRole("status")).textContent).toBe("2");
  });
});

test("the public sidebar rail can reveal and retry a failed member menu", async () => {
  const { framePart } = await import("@/components/frame-part");
  const { MemberSidebarLoading } =
    await import("@/components/member-sidebar-loading");
  let attempts = 0;
  const MemberMenu = framePart(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new TypeError("Failed to fetch dynamically imported module");
      }
      return { default: () => <div>{en.common.done}</div> };
    },
    { wrap: (notice) => <MemberSidebarLoading notice={notice} /> },
  );
  const view = render(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <RouterContextProvider router={router}>
        <SidebarProvider defaultOpen={false}>
          <MemberMenu />
        </SidebarProvider>
      </RouterContextProvider>
    </IntlProvider>,
    { onCaughtError: () => undefined },
  );
  await view.findByRole("button", { name: en.inspector.showPane });
  expect(view.queryByRole("alert")).toBeNull();
  await pressWhenEnabled(() =>
    view.getByRole("button", { name: en.inspector.showPane }),
  );
  fireEvent.click(await view.findByRole("button", { name: en.common.retry }));
  await view.findByText(en.common.done);
  expect(attempts).toBe(2);
});
