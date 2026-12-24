import { useState } from "react";
import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { CHAT_RESOURCE_HREF_PREFIX } from "@stll/api-contract";
import { toSafeId } from "@stll/api-contract/safe-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { WebApiRoutes } from "@/lib/api-contract";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

// Every surface that shows a stored chat, mounted as the app mounts it over a
// fake server: a plain chat's citation offers the check and names that chat.

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
// Match Vite's worker asset import without replacing a surface or its runtime.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: previousFetch.preconnect,
});

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { ChromeHeaderActionsSlot } = await import("@/lib/chrome-header-actions");
const { roleOptions } = await import("@/lib/auth-queries");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { templateChatThreadOptions } = await import("@/features/chat/queries");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { DockedChatStackProvider } =
  await import("@/components/chat/docked-chat-stack");
const { FileChatOverlay } =
  await import("@/components/ai-suggestions/file-chat-overlay");
const { ChatTabPanel } = await import("@/components/inspector/chat-tab-panel");
const { INSPECTOR_FOCUS_INTENT } =
  await import("@/components/inspector/inspector-store-types");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { SKILL_BUILDER_SKILL_NAME } =
  await import("@/features/chat/thread-active-skill-store");
const { TemplateStudioChat } =
  await import("@/routes/knowledge/-components/template-studio-chat");
const { createTemplateStudio, TemplateStudioContext } =
  await import("@/routes/knowledge/-components/template-studio-store");
const { ChatThreadPage } =
  await import("@/routes/_protected.chat/-components/chat-thread.page");

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-0000000000d1");
const TEMPLATE_ID = "00000000-0000-7000-8000-0000000000e1";

const cited = {
  ...dockedChatLegalPayloads.decision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000301"),
} satisfies PublicCaseLawDecision;

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const storedThread = (usedAnonymization: boolean) =>
  ({
    access: { type: "owner" as const, sharing: "private" as const },
    authorship: { type: "owner" as const },
    activeSkill: null,
    activeTurnId: null,
    activeTurnSteering: "not_steerable",
    attachedFiles: { fileCount: 0, files: [] },
    context: EMPTY_CHAT_CONTEXT,
    contextMatterIds: [],
    forkProvenance: { type: "none" },
    lastActivityAt: "2026-01-01T00:00:12.000Z",
    messages: [
      {
        createdAt: "2026-01-01T00:00:10.000Z",
        edited: false,
        id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c1"),
        parts: [{ type: "text", content: "Does the period run anew?" }],
        revision: 0,
        role: "user",
      },
      {
        createdAt: "2026-01-01T00:00:12.000Z",
        edited: false,
        id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000c2"),
        metadata: { turnOutcome: { type: "completed" } },
        parts: [
          {
            type: "text",
            content: `The debtor acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})).`,
          },
        ],
        revision: 0,
        role: "assistant",
      },
    ],
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    runTarget: { kind: "cloud", approvals: "ask" },
    threadExists: true,
    threadRevision: "2026-01-01T00:00:12.000Z",
    usedAnonymization,
    webSearchAvailable: false,
    webSearchEnabled: false,
  }) satisfies ThreadResponse;

const clients: InstanceType<typeof QueryClient>[] = [];
/** Every check requested, as the endpoint would receive it. */
const checks: unknown[] = [];

const serve = (usedAnonymization: boolean) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith(`/chat/threads/${THREAD_ID}/messages`)) {
        return Response.json(storedThread(usedAnonymization));
      }
      if (pathname.endsWith(`/chat/threads/${THREAD_ID}/queue`)) {
        return Response.json({ hold: null, items: [] });
      }
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailableResponse());
      }
      if (pathname.endsWith("/case/citations/check")) {
        checks.push(await request.json());
      }
      // What a surface reads beside the chat is not what this suite is about.
      return Response.json({ message: "Not served" }, { status: 503 });
    },
    { preconnect: previousFetch.preconnect },
  );
};

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(async () => {
  // The server answers on its own schedule, not inside a test's `act()`.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
  await import("./linked-citation-check");
});
afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  checks.length = 0;
  __resetChatRequestStateForTests();
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  await unregisterDomEnvironment();
});

/** The tab the skill page opens to build a skill beside its files. */
const openSkillBuildTab = () => {
  useInspectorTabsStore.getState().openChat({
    id: THREAD_ID,
    activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
  const tab = useInspectorTabsStore
    .getState()
    .tabs.find(({ id }) => id === THREAD_ID);
  return tab?.type === "chat" ? tab : panic("The skill page opened no chat");
};

const SkillBuildChat = () => {
  const [tab] = useState(openSkillBuildTab);
  return (
    <ChatTabPanel
      onClose={() => undefined}
      onLabelContextMenu={() => undefined}
      tab={tab}
    />
  );
};

const SURFACES: readonly { surface: string; element: () => ReactNode }[] = [
  {
    surface: "the chat page",
    element: () => (
      <ChatThreadPage threadRef={{ scope: "global", threadId: THREAD_ID }} />
    ),
  },
  {
    surface: "the inspector's chat tab",
    element: () => (
      <ChatTabPanel
        onClose={() => undefined}
        onLabelContextMenu={() => undefined}
        tab={{
          type: "chat",
          id: THREAD_ID,
          label: "Limitation",
          contextMatterIds: [],
        }}
      />
    ),
  },
  {
    surface: "the chat that builds a skill",
    element: () => <SkillBuildChat />,
  },
  {
    surface: "the chat over a document",
    element: () => (
      <DockedChatStackProvider>
        <FileChatOverlay
          chatThreadId={THREAD_ID}
          draftPersistence={{ status: "idle" }}
          onNewThread={() => undefined}
        />
      </DockedChatStackProvider>
    ),
  },
  {
    surface: "the template studio's chat",
    element: () => (
      <TemplateStudioContext
        value={createTemplateStudio({ templateId: TEMPLATE_ID, fields: [] })}
      >
        <TemplateStudioChat
          awaitView={async () => await Promise.resolve(null)}
          documentChangeRef={{ current: null }}
          editorRef={{ current: null }}
          editorView={null}
          ensureView={() => undefined}
          fileName="lease.docx"
          getView={() => null}
          templateId={TEMPLATE_ID}
          write={() => false}
        />
      </TemplateStudioContext>
    ),
  },
];

const openSurface = async (element: () => ReactNode) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { workspaces: [], features: { timeBilling: false } },
  );
  client.setQueryData(decisionOptions(cited.id).queryKey, cited);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    citationCheckSettings("enabled"),
  );
  client.setQueryData(
    templateChatThreadOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: { templateId: TEMPLATE_ID, userId: user.id },
    }).queryKey,
    THREAD_ID,
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat/$threadId",
    component: () => (
      <ChatEditorProvider>
        <header>
          <ChromeHeaderActionsSlot />
        </header>
        {element()}
      </ChatEditorProvider>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({
      initialEntries: [`/chat/${THREAD_ID}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <WebReaderPresentationProvider>
                <AIAvailabilityProvider>
                  <router.RouterProvider router={appRouter} />
                </AIAvailabilityProvider>
                <ToastProvider closeLabel="Close notification" />
              </WebReaderPresentationProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
};

const checkButton = () =>
  [...document.querySelectorAll('[data-slot="reference-peek"] button')].find(
    (button) => button.textContent.trim() === "Check citation",
  );

/** A docked surface keeps a resumed conversation behind its reopen control. */
const reopenButton = () =>
  testing.screen.queryByRole("button", { name: messages.chat.aiThread });

const openCard = async () => {
  const chip = await testing.waitFor(() => {
    const reopen = reopenButton();
    if (reopen !== null) {
      testing.fireEvent.click(reopen);
    }
    const drawn = document.querySelector("[data-decision-citation]");
    expect(drawn !== null).toBe(true);
    return drawn;
  });
  if (chip !== null) {
    testing.fireEvent.click(chip);
  }
  await testing.waitFor(() =>
    expect(
      document.querySelector('[data-slot="reference-peek"]') !== null,
    ).toBe(true),
  );
};

test.each(SURFACES)(
  "a plain chat on $surface offers the check and names itself",
  async ({ element }) => {
    serve(false);
    await openSurface(element);
    await openCard();
    const button = await testing.waitFor(() => {
      const offered = checkButton();
      expect(offered !== undefined).toBe(true);
      return offered;
    });
    expect(checks).toEqual([]);

    if (button !== undefined) {
      testing.fireEvent.click(button);
    }
    await testing.waitFor(() => expect(checks).toHaveLength(1));
    expect(checks.at(0)).toMatchObject({
      cited: { as: "link", decisionId: cited.id, threadId: THREAD_ID },
    });
  },
);

test.each(SURFACES)(
  "an anonymized chat on $surface offers no check",
  async ({ element }) => {
    serve(true);
    await openSurface(element);
    await openCard();

    expect(checkButton() === undefined).toBe(true);
  },
);
