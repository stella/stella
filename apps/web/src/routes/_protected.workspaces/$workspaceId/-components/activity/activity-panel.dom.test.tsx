import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ResourceType } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import englishMessages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceRealtimeQueryAction } from "@/lib/workspace-realtime";
import type { MatterActivityItem } from "@/lib/workspaces/queries";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { DEFAULT_MATTER_ACTIVITY_FILTERS, overviewActivityOptions } =
  await import("@/lib/workspaces/queries");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { organizationResourceQueryActions, WORKSPACE_REALTIME_QUERY_ACTION } =
  await import("@/lib/workspace-realtime");
const { ActivityPanel } = await import("./activity-panel");

const { createMatterViewTestRouter, seedTestMatterTrees, TEST_MATTER_ID } =
  await import("@/lib/workspaces/matter-view-test-router");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "workspace-1";
const EVENT_ID = "019df73f-0000-7000-8000-000000000001";
const OTHER_EVENT_ID = "019df73f-0000-7000-8000-000000000002";

const createItem = (id: string): MatterActivityItem => ({
  action: "create",
  activityAt: "2026-05-05T08:26:58.000Z",
  approval: { status: "not_required", user: null },
  category: "documents",
  id: toSafeId<"auditLog">(id),
  performer: {
    deletedAt: null,
    id: "user-1",
    image: null,
    name: "Jane Doe",
    type: "user",
  },
  changedFields: [],
  detail: { type: "none" },
  runId: null,
  target: {
    color: null,
    deleted: false,
    encrypted: false,
    entityId: "entity-1",
    fieldId: "field-1",
    hasThumbnail: false,
    id: "entity-1",
    kind: "document",
    mimeType: "application/pdf",
    name: "Agreement.pdf",
    pdfFileId: null,
    placeholder: null,
    propertyId: "property-1",
  },
  trigger: { source: "chat", type: "direct", user: null },
});

const viewer = {
  userId: MEMBER_SESSION.user.id,
  organizationId: MEMBER_SESSION.session.activeOrganizationId,
};

const mountPanel = async (client: InstanceType<typeof QueryClient>) => {
  const rootRoute = router.createRootRoute({
    component: () => <ActivityPanel workspaceId={WORKSPACE_ID} />,
  });
  const appRouter = router.createRouter({
    routeTree: rootRoute,
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  return renderRouter(client, appRouter);
};

const renderRouter = (
  client: InstanceType<typeof QueryClient>,
  appRouter: Parameters<typeof router.RouterProvider>[0]["router"],
) =>
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: viewer.userId,
              activeOrganizationId: viewer.organizationId,
              email: "marta@example.test",
              name: "Marta Veselá",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TooltipProvider>
              <router.RouterProvider router={appRouter} />
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const renderItems = async (items: MatterActivityItem[]) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const options = overviewActivityOptions({
    viewer,
    workspaceId: WORKSPACE_ID,
    filters: DEFAULT_MATTER_ACTIVITY_FILTERS,
  });
  client.setQueryData(options.queryKey, {
    pages: [{ items, nextCursor: null, limit: 50 }],
    pageParams: [options.initialPageParam],
  });
  await mountPanel(client);
  await screen.findByRole("button", {
    name: englishMessages.workspaces.overview.activity.filterLabel,
  });
};

const taskItem = (): MatterActivityItem => {
  const item = createItem(EVENT_ID);
  return {
    ...item,
    target: { ...item.target, kind: "task", name: "File the appeal" },
  };
};

test("pressing an entry opens its item at once, with no screen between", async () => {
  await renderItems([taskItem()]);
  fireEvent.click(screen.getByRole("button", { name: /File the appeal/u }));
  await waitFor(() => {
    expect(
      useInspectorTabsStore
        .getState()
        .tabs.some(
          (tab) => tab.type === "task" && tab.label === "File the appeal",
        ),
    ).toBe(true);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test.each([
  ["a file opens beside its row", null, "Agreement.pdf"],
  [
    "a task pressed while the file's page loads stays in front",
    /File the appeal/u,
    "File the appeal",
  ],
  [
    "a second file pressed while the first one's page loads is the one opened",
    /Lease\.pdf/u,
    "Lease.pdf",
  ],
])("%s", async (_, next, shown) => {
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState());
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  seedTestMatterTrees(client);
  const options = overviewActivityOptions({
    viewer,
    workspaceId: TEST_MATTER_ID,
    filters: DEFAULT_MATTER_ACTIVITY_FILTERS,
  });
  const file = createItem(OTHER_EVENT_ID);
  const items: MatterActivityItem[] = [
    file,
    taskItem(),
    {
      ...file,
      id: toSafeId<"auditLog">("019df73f-0000-7000-8000-000000000003"),
      action: "update",
      target: {
        ...file.target,
        id: "entity-3",
        entityId: "entity-3",
        fieldId: "field-3",
        name: "Lease.pdf",
      },
    },
  ];
  client.setQueryData(options.queryKey, {
    pages: [{ items, nextCursor: null, limit: 50 }],
    pageParams: [options.initialPageParam],
  });
  const appRouter = await createMatterViewTestRouter("/chat", () => (
    <ActivityPanel workspaceId={TEST_MATTER_ID} />
  ));
  renderRouter(client, appRouter);
  fireEvent.click(await screen.findByRole("button", { name: /Agreement/u }));
  if (next !== null) {
    fireEvent.click(screen.getByRole("button", { name: next }));
  }
  await waitFor(() => {
    expect(appRouter.state.location.pathname).toContain(TEST_MATTER_ID);
    expect(appRouter.state.status).toBe("idle");
  });
  // Runs what the finished navigation still has to do.
  await act(async () => await Promise.resolve());
  const { activeId, tabs } = useInspectorTabsStore.getState();
  expect(tabs.find((tab) => tab.id === activeId)?.label).toBe(shown);
});

test("an entry whose item is gone is not a button", async () => {
  const item = taskItem();
  await renderItems([{ ...item, target: { ...item.target, deleted: true } }]);
  expect(screen.queryAllByText("File the appeal")).not.toBeEmpty();
  expect(screen.queryByRole("button", { name: /File the appeal/u })).toBeNull();
});

test("documents added together open in place, one entry each", async () => {
  const first = createItem(EVENT_ID);
  const second = createItem(OTHER_EVENT_ID);
  await renderItems([
    first,
    {
      ...second,
      target: {
        ...second.target,
        id: "entity-2",
        entityId: "entity-2",
        name: "Lease.pdf",
      },
    },
  ]);
  expect(screen.queryByRole("button", { name: /Lease\.pdf/u })).toBeNull();
  const batch = screen
    .getAllByRole("button")
    .find(
      (button) =>
        button.getAttribute("aria-expanded") === "false" &&
        button.textContent.includes("2 documents"),
    );
  expect(batch).toBeDefined();
  if (batch !== undefined) {
    fireEvent.click(batch);
  }
  expect(
    await screen.findByRole("button", { name: /Lease\.pdf/u }),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: /Agreement\.pdf/u })).toBeDefined();
  expect(document.body.textContent).not.toContain(EVENT_ID);
});

test.each([null, "run-1"])(
  "an entry that needed approval says how it ended and who decided (run %s)",
  async (runId) => {
    await renderItems([
      {
        ...createItem(EVENT_ID),
        runId,
        approval: {
          status: "approved",
          user: {
            deletedAt: null,
            id: "user-2",
            image: null,
            name: "Marta Veselá",
            type: "user",
          },
        },
      },
    ]);
    const { approved } = englishMessages.workspaces.overview.activity.approvals;
    expect(document.body.textContent).toContain(`${approved} · Marta Veselá`);
  },
);

test.each([
  [
    { change: "deleted", type: "version", versionNumber: 3 },
    "Deleted version 3 of",
  ],
  [
    { change: "added", type: "version", versionNumber: 4 },
    "Added version 4 of",
  ],
  [
    { change: "added", linkedName: "Lease.pdf", type: "taskLink" },
    "Linked \u2068Lease.pdf\u2069 to",
  ],
  [
    { change: "removed", linkedName: "Lease.pdf", type: "taskLink" },
    "Unlinked \u2068Lease.pdf\u2069 from",
  ],
  [
    { change: "removed", linkedName: null, type: "taskLink" },
    "Unlinked an item from",
  ],
  [
    { change: "added", personName: "Marta Veselá", type: "assignee" },
    "Assigned \u2068Marta Veselá\u2069 to",
  ],
  [
    { change: "removed", personName: null, type: "assignee" },
    "Unassigned someone from",
  ],
  [{ change: "added", type: "comment" }, "Commented on"],
  [{ change: "edited", type: "comment" }, "Edited a comment on"],
  [{ change: "deleted", type: "comment" }, "Deleted a comment on"],
] satisfies [MatterActivityItem["detail"], string][])(
  "a row states what happened to its target: %j",
  async (detail, sentence) => {
    await renderItems([{ ...createItem(EVENT_ID), detail }]);
    expect(document.body.textContent).toContain(sentence);
  },
);

test("a row about a deleted item says so, and its own deletion does not repeat it", async () => {
  const item = createItem(EVENT_ID);
  const target = {
    ...item.target,
    deleted: true,
    entityId: null,
    fieldId: null,
    kind: "task",
    name: "File the appeal",
  } as const;
  const note = englishMessages.workspaces.overview.activity.targetDeleted;

  await renderItems([{ ...item, action: "update", target }]);
  expect(screen.queryAllByText("File the appeal")).not.toBeEmpty();
  expect(screen.queryAllByText(note, { exact: true })).not.toBeEmpty();
  cleanup();

  await renderItems([{ ...item, action: "delete", target }]);
  expect(screen.queryAllByText("File the appeal")).not.toBeEmpty();
  expect(screen.queryAllByText(note, { exact: true })).toBeEmpty();
});

test.each([
  ["create", "Added"],
  ["delete", "Removed"],
] as const)(
  "a linked decision is not itself created or deleted: %s",
  async (action, verb) => {
    const item = createItem(EVENT_ID);
    await renderItems([
      {
        ...item,
        action,
        target: { ...item.target, kind: "court", name: "22 Cdo 1/2026" },
      },
    ]);
    expect(screen.queryAllByText(verb, { exact: false })).not.toBeEmpty();
    expect(document.body.textContent).toContain("22 Cdo 1/2026");
  },
);

test("an empty history leaves only the heading and note, while an empty filter keeps its controls", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const all = overviewActivityOptions({
    viewer,
    workspaceId: WORKSPACE_ID,
    filters: DEFAULT_MATTER_ACTIVITY_FILTERS,
  });
  const tasks = overviewActivityOptions({
    viewer,
    workspaceId: WORKSPACE_ID,
    filters: { ...DEFAULT_MATTER_ACTIVITY_FILTERS, category: "tasks" },
  });
  const page = (items: MatterActivityItem[]) => ({
    pages: [{ items, nextCursor: null, limit: 50 }],
    pageParams: [all.initialPageParam],
  });
  client.setQueryData(all.queryKey, page([]));
  client.setQueryData(tasks.queryKey, page([]));
  const mounted = await mountPanel(client);
  try {
    const activity = englishMessages.workspaces.overview.activity;
    expect(await screen.findByText(activity.empty)).toBeDefined();
    expect(screen.getByRole("heading", { name: activity.title })).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();

    client.setQueryData(all.queryKey, page([createItem(EVENT_ID)]));
    const filter = await screen.findByRole("button", {
      name: activity.filterLabel,
    });
    fireEvent.pointerDown(filter, { pointerType: "mouse", button: 0 });
    fireEvent.mouseDown(filter, { button: 0 });
    fireEvent.click(
      await screen.findByRole("menuitemradio", {
        name: activity.filters.tasks,
      }),
    );
    expect(
      await screen.findByText(englishMessages.common.noResults),
    ).toBeDefined();
    expect(
      screen.getByRole("button", { name: activity.filterLabel }),
    ).toBeDefined();
    expect(screen.queryByText(activity.empty)).toBeNull();
  } finally {
    mounted.unmount();
    client.clear();
  }
});

type ActivityAnnouncement = {
  name: string;
  actions: (
    client: InstanceType<typeof QueryClient>,
  ) => WorkspaceRealtimeQueryAction[];
};

const organizationAnnouncement =
  (resource: ResourceType): ActivityAnnouncement["actions"] =>
  (client) =>
    organizationResourceQueryActions({
      queryClient: client,
      organizationId: viewer.organizationId,
      resources: [resource],
      owner: captureSessionQueryOwner(client),
    }).map((action) => ({
      type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
      ...action,
    }));

const ANNOUNCEMENTS: ActivityAnnouncement[] = [
  {
    name: "a member joins the matter",
    actions: organizationAnnouncement(RESOURCE_TYPE.WORKSPACE),
  },
  {
    name: "a contact is renamed",
    actions: organizationAnnouncement(RESOURCE_TYPE.CONTACT),
  },
];

for (const { name, actions } of ANNOUNCEMENTS) {
  test(`the open activity follows when ${name}`, async () => {
    let shown = "Agreement.pdf";
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          const item = createItem(EVENT_ID);
          return Response.json({
            items: [{ ...item, target: { ...item.target, name: shown } }],
            nextCursor: null,
            limit: 50,
          });
        },
        { preconnect: () => undefined },
      ),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const mounted = await mountPanel(client);
    try {
      expect(await screen.findAllByText("Agreement.pdf")).not.toEqual([]);
      shown = "Vilém Souček";
      await act(async () => {
        applyWorkspaceRealtimeQueryActions(client, actions(client));
      });
      expect(await screen.findAllByText("Vilém Souček")).not.toEqual([]);
    } finally {
      mounted.unmount();
      client.clear();
      transport.mockRestore();
    }
  });
}
