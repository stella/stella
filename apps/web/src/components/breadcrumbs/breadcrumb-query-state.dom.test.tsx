import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import type { ChatThreadFetched } from "@/features/chat/queries";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { cleanup, render, waitFor } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { contactOptions } = await import("@/lib/contacts/queries");
const { workspaceOptions, workspacesKeys } =
  await import("@/lib/workspaces/queries");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { skillDetailOptions } = await import("@/lib/knowledge/queries");
const { fileMetadataOptions } = await import("@/lib/files/file-metadata-query");
const {
  chatThreadOptions,
  chatThreadTitleOptions,
  mergeGroupedChatThreadPages,
  nextChatThreadTick,
} = await import("@/features/chat/queries");
const { groupedChatThreadsOptions } =
  await import("@/features/chat/grouped-threads-query");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { ContactBreadcrumb } = await import("./contact-breadcrumb");
const { WorkspaceBreadcrumb } = await import("./workspace-breadcrumb");
const { SkillBreadcrumb } = await import("./skill-breadcrumb");
const { PdfBreadcrumb } = await import("./pdf-breadcrumb");
const { FileChatTitleSlot } =
  await import("@/components/ai-suggestions/file-chat-title-slot");
const { ChatBreadcrumb } = await import("./chat-breadcrumb");
const messages = (await import("@/i18n/langs/en.json")).default;
const user = {
  activeOrganizationId: "organization",
  id: "user",
  email: "test@example.test",
  name: "Test",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const groupedKey = groupedChatThreadsOptions({
  activeOrganizationId: user.activeOrganizationId,
  userId: user.id,
}).queryKey;
const threadKey = chatThreadOptions({
  activeOrganizationId: user.activeOrganizationId,
  key: { scope: "global", threadId: toChatThreadId("thread") },
  context: { allowMissingThread: true },
}).queryKey;
const emptyGroupPages = [
  { global: [], workspaces: [], nextCursor: null },
] satisfies Parameters<typeof mergeGroupedChatThreadPages>[0];
const persistedThread = {
  activeTurnId: null,
  attachedFiles: { fileCount: 0, files: [] },
  forkProvenance: { type: "none" },
  messages: [],
  olderCursor: null,
  contextMatterIds: [],
  lastActivityAt: null,
  readAt: nextChatThreadTick(),
  threadRevision: null,
  activeSkill: null,
  access: { type: "owner" as const, sharing: "private" as const },
  authorship: { type: "owner" as const },
  threadExists: true,
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
  context: null,
  model: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "chat",
} satisfies ChatThreadFetched;
const seedGroupedMiss = (client: InstanceType<typeof QueryClient>) => {
  client.setQueryData(groupedKey, {
    pages: emptyGroupPages,
    pageParams: [undefined],
  });
};
const seedPersistedThread = (client: InstanceType<typeof QueryClient>) => {
  seedGroupedMiss(client);
  client.setQueryData(threadKey, persistedThread);
};

// The matter title reads whether numbering is on; this suite fails only the
// breadcrumb's own read.
const utcTimeZone =
  parseTimeZoneId("UTC") ?? panic("UTC fixture must be a supported time zone");
const organizationSettings = {
  aiInstructions: "",
  aiInstructionsMaxLength: 3000,
  declaredFeatureIds: [],
  deploymentFeatures: { legalLists: true, invoiceLinks: true },
  capabilities: {},
  documentProcessingMode: "off",
  matterNumberPattern: "{year}/{number}",
  documentNamePattern: null,
  matterNumberPadding: 3,
  matterNumberingEnabled: true,
  protectAiActivity: false,
  notificationDetailsHidden: false,
  citationStyle: null,
  myCitationStyle: null,
  practiceJurisdictions: [],
  promptCachingEnabled: true,
  managedAIResidency: "eu",
  memoryExtractionEnabled: false,
  localRunMaxApprovalMode: "full_auto",
  localRunNetwork: { mode: "open" },
  desktopAIActions: "preferred",
  timeMinimumUnitMinutes: 1,
  timeEditWindowDays: 30,
  timeLockedThroughMonth: null,
  timeNarrativeRequired: false,
  timeZone: utcTimeZone,
  primaryJurisdictionTimeZone: utcTimeZone,
  timeZoneSource: "organization",
} satisfies OrganizationSettings;
const seedOrganizationSettings = (client: InstanceType<typeof QueryClient>) => {
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    organizationSettings,
  );
};

const cases = [
  {
    name: "contact",
    path: "/contacts/$contactId",
    url: "/contacts/contact",
    key: contactOptions(user.activeOrganizationId, "contact").queryKey,
    component: () => <ContactBreadcrumb contactId="contact" />,
  },
  {
    name: "matter",
    path: "/workspaces/$workspaceId/",
    url: "/workspaces/matter",
    key: workspaceOptions("matter").queryKey,
    component: () => <WorkspaceBreadcrumb workspaceId="matter" />,
    seed: seedOrganizationSettings,
  },
  {
    name: "skill",
    path: "/knowledge/tools_/skills/$skillId",
    url: "/knowledge/tools_/skills/11111111-1111-4111-8111-111111111111",
    key: skillDetailOptions(
      user.activeOrganizationId,
      user.id,
      "11111111-1111-4111-8111-111111111111",
    ).queryKey,
    component: SkillBreadcrumb,
  },
  {
    name: "document",
    path: "/workspaces/$workspaceId/$viewId/document",
    url: "/workspaces/matter/view/document?field=file&entity=document",
    key: fileMetadataOptions({ workspaceId: "matter", fieldId: "file" })
      .queryKey,
    component: PdfBreadcrumb,
  },
  {
    name: "chat",
    path: "/chat/$threadId",
    url: "/chat/thread",
    key: groupedChatThreadsOptions({
      activeOrganizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    component: () => <ChatBreadcrumb threadId="thread" />,
  },
  {
    name: "chat existence",
    path: "/chat/$threadId",
    url: "/chat/thread",
    key: threadKey,
    component: () => <ChatBreadcrumb threadId="thread" />,
    seed: seedGroupedMiss,
  },
  {
    name: "chat title",
    path: "/chat/$threadId",
    url: "/chat/thread",
    key: chatThreadTitleOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: { threadId: "thread" },
      persistedThread,
    }).queryKey,
    component: () => <ChatBreadcrumb threadId="thread" />,
    seed: seedPersistedThread,
  },
  {
    name: "file chat title",
    path: "/file-chat",
    url: "/file-chat",
    key: chatThreadTitleOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: { threadId: "thread" },
      persistedThread,
    }).queryKey,
    component: () => (
      <FileChatTitleSlot
        activeOrganizationId={user.activeOrganizationId}
        hasSentMessages
        persistedThread={persistedThread}
        threadRef={{ scope: "global", threadId: toChatThreadId("thread") }}
        usedAnonymization={false}
      />
    ),
  },
] as const;

for (const scenario of cases) {
  test(`${scenario.name} breadcrumb read failure shows retry instead of a fallback name`, async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    clients.push(client);
    if ("seed" in scenario) {
      scenario.seed(client);
    }
    client
      .getQueryCache()
      .build(client, { queryKey: scenario.key })
      .setState({
        status: "error",
        fetchStatus: "idle",
        error: new Error("Name unavailable"),
        data: undefined,
      });
    const root = router.createRootRoute({ component: router.Outlet });
    const protectedRoute = router.createRoute({
      getParentRoute: () => root,
      id: "_protected",
      component: router.Outlet,
    });
    const route = router.createRoute({
      getParentRoute: () => (scenario.name === "skill" ? root : protectedRoute),
      path: scenario.path,
      component: scenario.component,
      validateSearch: (search) => search,
    });
    const tree =
      scenario.name === "skill"
        ? root.addChildren([route])
        : root.addChildren([protectedRoute.addChildren([route])]);
    const appRouter = router.createRouter({
      history: router.createMemoryHistory({ initialEntries: [scenario.url] }),
      routeTree: tree,
      isServer: false,
    });
    await appRouter.load();
    const ui = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <AuthenticatedUserProvider user={user}>
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(ui.getByRole("alert").textContent).toContain(
        messages.common.somethingWentWrong,
      ),
    );
    expect(
      ui.getByRole("button", { name: messages.common.retry }),
    ).toBeDefined();
    expect(ui.queryByRole("link")).toBeNull();
    expect(ui.queryByRole("textbox")).toBeNull();
  });
}

const { AppBreadcrumbs } = await import("./app-breadcrumbs");
const { routePresentation } = await import("@/routes/-route-presentation");
const { TooltipProvider } = await import("@stll/ui/tooltip");

test.each([
  ["/workspaces?filter=recent", "Matters"],
  ["/workspaces/matter/view?view=tasks", "Delivery"],
  ["/workspaces/matter/view/document?field=file&entity=document", "Agreement"],
  [
    "/workspaces/matter/view/document?field=file&entity=document&version=2",
    "Agreement",
  ],
  [
    "/workspaces/matter/view/document?field=file&entity=document&pdfMode=organize",
    messages.common.editing,
  ],
  [
    "/workspaces/matter/view/document?field=file&entity=document&pdfMode=edit",
    messages.common.editing,
  ],
] as const)("only the last breadcrumb is current on %s", async (url, name) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  clients.push(client);
  seedOrganizationSettings(client);
  client.setQueryData(workspacesKeys.byId("matter"), {
    id: "matter",
    name: "Delivery",
    client: null,
    color: null,
    reference: "",
    stampedVersionCount: 0,
    status: "active",
  });
  client.setQueryData(
    fileMetadataOptions({ workspaceId: "matter", fieldId: "file" }).queryKey,
    {
      fileId: "file",
      fileName: "Agreement",
      mimeType: PDF_MIME_TYPE,
      originalMimeType: PDF_MIME_TYPE,
    },
  );
  const root = router.createRootRoute({ component: AppBreadcrumbs });
  const auth = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const list = router.createRoute({
    getParentRoute: () => auth,
    path: "workspaces",
    staticData: {
      presentation: routePresentation({
        type: "label",
        labelKey: "common.matters",
        to: "/workspaces",
      }),
    },
  });
  const matter = router.createRoute({
    getParentRoute: () => list,
    path: "$workspaceId",
    staticData: {
      presentation: routePresentation({ type: "entity", entity: "matter" }),
    },
  });
  const view = router.createRoute({
    getParentRoute: () => matter,
    path: "$viewId",
  });
  const file = router.createRoute({
    getParentRoute: () => matter,
    path: "$viewId/document",
    validateSearch: (search) => search,
    staticData: {
      presentation: routePresentation({ type: "entity", entity: "pdf" }),
    },
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      auth.addChildren([list.addChildren([matter.addChildren([view, file])])]),
    ]),
    history: router.createMemoryHistory({ initialEntries: [url] }),
    isServer: false,
  });
  await appRouter.load();
  const ui = render(
    <TooltipProvider>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <AuthenticatedUserProvider user={user}>
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>
    </TooltipProvider>,
  );
  await waitFor(() => {
    const current = ui.container.querySelectorAll('[aria-current="page"]');
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toBe(name);
    expect(current[0]?.closest("li")?.nextElementSibling).toBeNull();
  });
});
