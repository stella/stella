import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import type { ConditionNode } from "@stll/conditions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import messages from "@/i18n/langs/en.json";
import type { WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { stellaToast } = await import("@stll/ui/toast");
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { WorkspaceViewSwitcher } =
  await import("@stll/workspace-ui/view-switcher");
const { INLINE_OVERFLOW_ITEM_ATTRIBUTE, INLINE_OVERFLOW_TRIGGER_ATTRIBUTE } =
  await import("@stll/ui/use-inline-overflow");
const { workspaceFilesOptions, workspaceFoldersOptions } =
  await import("@/lib/workspaces/queries/entities");
const { ViewToolbarChrome } = await import("@stll/ui/view-toolbar-shell");
const { roleOptions } = await import("@/lib/auth-queries");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { propertiesQueryRoot } =
  await import("@/lib/resource-query-roots.logic");
const { toSafeId } = await import("@/lib/safe-id");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { ViewChromeActions } = await import("../../-$viewId.route.pending");
const { OverviewChatAction } = await import("./overview-chat-action");
const { ViewToolbar } = await import("./view-toolbar");
const { usePageNumbersStore } =
  await import("@/lib/workspaces/page-numbers-store");
const { ViewToolbarChipsFace, ViewToolbarFace } =
  await import("./view-toolbar.pending");

// A page still reads its session while a test ends: the server answers for as
// long as anything is mounted.
const answerWith = (answer: (url: string) => Response) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => answer(requestUrl(input)),
      { preconnect: () => undefined },
    ),
  );
beforeEach(() => {
  answerWith(() => Response.json(null));
});
afterEach(() => {
  testing.cleanup();
  mock.restore();
  usePageNumbersStore.setState({ shown: {} });
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "00000000-0000-7000-8000-0000000000aa";
const PROPERTY_ID = toSafeId<"property">("subject");

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
};

// One filter and one sort on a property, so a chip of each kind is drawn.
const subjectFilter: ConditionNode = {
  type: "predicate",
  operand: { type: "property", propertyId: PROPERTY_ID },
  op: "contains",
  value: "lease",
};

const tableView: WorkspaceView = {
  version: 1,
  id: "view-table",
  name: "Documents",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    version: 1,
    type: "table",
    filters: [subjectFilter],
    sorts: [{ propertyId: PROPERTY_ID, desc: false }],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
  },
};

const boardView: WorkspaceView = {
  version: 1,
  id: "view-board",
  name: "Board",
  position: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    version: 1,
    type: "kanban",
    filters: [subjectFilter],
    sorts: [{ propertyId: PROPERTY_ID, desc: false }],
    hiddenProperties: [],
    calculations: [],
  },
};

/**
 * A cache holding the matter's properties, kept fresh so no read that is
 * enabled on its own refetches them, and nothing leaves the test.
 */
const warmClient = () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, staleTime: Infinity },
    },
  });
  client.setQueryData(propertiesQueryRoot(WORKSPACE_ID), [
    {
      id: PROPERTY_ID,
      name: "Subject",
      createdAt: "2026-01-01T00:00:00.000Z",
      workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
      status: "fresh",
      kinds: null,
      content: { version: 1, type: "text" },
      tool: { version: 1, type: "manual-input" },
    },
  ]);
  return client;
};

/** `children` on a matter route under the member layout, with the app's intl. */
const renderInApp = async (
  children: ReactElement,
  ai = true,
  client = warmClient(),
  role: "member" | "external" = "member",
) => {
  client.setQueryData(roleOptions.queryKey, role);
  const rootRoute = router.createRootRoute({ component: router.Outlet });
  const memberRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const viewRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/workspaces/$workspaceId/$viewId",
    component: () => children,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}/view`],
    }),
    isServer: false,
    routeTree: rootRoute.addChildren([memberRoute.addChildren([viewRoute])]),
  });
  await appRouter.load();
  const rendered = testing.render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              ...user,
              email: "member@example.test",
              image: null,
              name: "Fixture member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <ActionCapabilitiesProvider
              value={resolveActionCapabilities({
                role,
                ai,
                deepl: false,
                ocr: undefined,
                desktop: "none",
                settings: undefined,
              })}
            >
              <router.RouterProvider router={appRouter} />
            </ActionCapabilitiesProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await testing.waitFor(() => {
    expect(rendered.container.firstElementChild).not.toBeNull();
  });
  return rendered.container;
};

// The tokens that place and size a box; colour, state and focus styling may
// differ between a control and its face (a face reads as unavailable).
const BOX_TOKEN =
  /^(?:sm:)?(?:flex|inline-flex|items-center|border|rounded-\S+|gap-\S+|h-\S+|w-\S+|size-\S+|min-h-\S+|min-w-\S+|px-\S+|ps-\S+|pe-\S+|mx-\S+|text-xs)$/u;

/** What lays a box out, as one line. */
const boxOf = (box: Element) =>
  box.className
    .split(/\s+/u)
    .filter((token) => BOX_TOKEN.test(token))
    .toSorted()
    .join(" ");

const boxesOf = (boxes: Iterable<Element>) => [...boxes].map(boxOf);

const toolbarOf = (container: Element, slot: string) => {
  const toolbar = container.querySelector<HTMLElement>(`[data-slot="${slot}"]`);
  if (toolbar === null) {
    throw new Error(`no ${slot}`);
  }
  return toolbar;
};

const requestUrl = (input: Parameters<typeof fetch>[0]): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

const FOCUSABLE = "button, input, a, select, textarea, [tabindex]";

// The face draws every control the loaded toolbar shows for a member with AI
// under the matter's column limit, the playbook runner and "New column"
// included, so nothing is left to arrive after it.
const CASES: readonly { gatedTail: number; view: WorkspaceView }[] = [
  { view: boardView, gatedTail: 0 },
  { view: tableView, gatedTail: 0 },
];

for (const { gatedTail, view } of CASES) {
  test(`a ${view.layout.type} view's face lays out the loaded toolbar's controls, none of them usable`, async () => {
    const face = await renderInApp(
      <>
        <ViewToolbarChipsFace view={view} />
        <ViewToolbarChrome aria-hidden="true" data-slot="toolbar-face">
          <ViewToolbarFace view={view} />
        </ViewToolbarChrome>
      </>,
    );
    // One filter and one sort: a chip each, with nothing to add one there.
    const faceChips = toolbarOf(face, "view-toolbar-chips");
    expect(faceChips.querySelectorAll(FOCUSABLE).length).toBe(0);
    const faceChipBoxes = boxesOf(faceChips.children);
    expect(faceChipBoxes).toHaveLength(2);
    const faceRow = toolbarOf(face, "toolbar-face");
    expect(faceRow.querySelectorAll(FOCUSABLE).length).toBe(0);
    const faceBoxes = boxesOf(faceRow.children);
    testing.cleanup();
    useInspectorTabsStore.setState(
      useInspectorTabsStore.getInitialState(),
      true,
    );

    // Once the table's controls mount, the auth client reads the session; the
    // test hands the member to them directly, so that read finds none.
    const sessionRead = Promise.withResolvers<undefined>();
    const networkFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        if (requestUrl(args[0]).endsWith("/api/auth/get-session")) {
          sessionRead.resolve(undefined);
          return Response.json(null);
        }
        return await networkFetch(...args);
      },
      { preconnect: networkFetch.preconnect },
    );
    try {
      const live = await renderInApp(
        <ViewToolbar
          paneRef={{ current: null }}
          view={view}
          workspaceId={WORKSPACE_ID}
        />,
      );
      const liveRow = toolbarOf(live, "workspace-view-toolbar");
      const liveBoxes = boxesOf(liveRow.children);

      expect(liveBoxes.length).toBe(faceBoxes.length + gatedTail);
      expect(liveBoxes.slice(0, faceBoxes.length)).toEqual(faceBoxes);
      expect(boxesOf(toolbarOf(live, "view-toolbar-chips").children)).toEqual(
        faceChipBoxes,
      );
      // Choices live in the View menu, never beside it.
      expect(
        liveRow.querySelectorAll(
          '[data-slot="select-trigger"], [data-slot="toggle-group-item"]',
        ),
      ).toHaveLength(0);
      if (view.layout.type === "table") {
        await sessionRead.promise;
      }
    } finally {
      testing.cleanup();
      useInspectorTabsStore.setState(
        useInspectorTabsStore.getInitialState(),
        true,
      );
      globalThis.fetch = networkFetch;
    }
  });
}

const COURT_ID = toSafeId<"property">("court");
const FILED_ID = toSafeId<"property">("filed");

const clientWithCourtAndFiled = () => {
  const client = warmClient();
  const shared = {
    createdAt: "2026-01-01T00:00:00.000Z",
    workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
    status: "fresh",
    kinds: null,
    tool: { version: 1, type: "manual-input" },
  } as const;
  client.setQueryData(propertiesQueryRoot(WORKSPACE_ID), [
    {
      ...shared,
      id: COURT_ID,
      name: "Court",
      content: {
        version: 1,
        type: "single-select",
        options: [{ value: "District", color: "blue" }],
        fallback: null,
      },
    },
    {
      ...shared,
      id: FILED_ID,
      name: "Filed on",
      content: { version: 1, type: "date" },
    },
  ]);
  return client;
};

type ViewLayout = WorkspaceView["layout"];
const sharedParts = (): Pick<
  ViewLayout,
  "version" | "filters" | "sorts" | "hiddenProperties" | "calculations"
> => ({
  version: 1,
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
});

const filesToolbar = (
  <ViewToolbar
    paneRef={{ current: null }}
    view={{ ...tableView, layout: { ...sharedParts(), type: "filesystem" } }}
    workspaceId={WORKSPACE_ID}
  />
);

const filesKey = workspaceFilesOptions(WORKSPACE_ID).queryKey;
const foldersKey = workspaceFoldersOptions(WORKSPACE_ID).queryKey;
const tabNames = ["Overview", "Table", "Files", "Tasks", "Correspondence"];

for (const [room, count] of [
  [550, 5],
  [350, 3],
] as const) {
  test(`Files keeps the same ${count} visible tabs and focus while the organizer loads`, async () => {
    const client = warmClient();
    // happy-dom has no layout. Each tab needs 100px, Show more needs 30px
    // and each inline loading message takes 80px from the adjacent strip.
    const original = HTMLElement.prototype.getBoundingClientRect;
    spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function measure(this: HTMLElement) {
        if (this.hasAttribute(INLINE_OVERFLOW_ITEM_ATTRIBUTE)) {
          return new DOMRect(0, 0, 100, 32);
        }
        if (this.hasAttribute(INLINE_OVERFLOW_TRIGGER_ATTRIBUTE)) {
          return new DOMRect(0, 0, 30, 32);
        }
        if (this.parentElement?.dataset["slot"] === "workspace-view-switcher") {
          const loading = document.querySelectorAll(
            '[data-slot="workspace-view-toolbar"] > [role="status"]',
          );
          return new DOMRect(0, 0, room - loading.length * 80, 32);
        }
        return original.call(this);
      },
    );
    const Observer = globalThis.ResizeObserver;
    const observers = new Set<() => void>();
    globalThis.ResizeObserver = class extends Observer {
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        observers.add(() => callback([], this));
      }
    };
    try {
      const container = await renderInApp(
        <>
          <WorkspaceViewSwitcher
            activeViewId="Files"
            ariaLabel="Views"
            direction="ltr"
            overflowLabel="Show more"
            onViewChange={() => undefined}
            renderIcon={() => null}
            reorder={null}
            views={tabNames.map((name) => ({ id: name, name }))}
          />
          {filesToolbar}
        </>,
        false,
        client,
      );
      const strip = toolbarOf(container, "workspace-view-switcher");
      const visible = () =>
        testing
          .within(strip)
          .getAllByRole("tab")
          .map((tab) => tab.textContent);
      const selected = () =>
        testing
          .within(strip)
          .getByRole("tab", { selected: true, name: "Files" });
      const first = visible();
      const files = selected();
      testing.act(() => files.focus());
      const organizer = testing.screen.getByRole("button", {
        name: messages.workspaces.importOrganizer.action,
      });
      expect(organizer.getAttribute("aria-disabled")).toBe("true");
      client.setQueryData(foldersKey, []);
      client.setQueryData(filesKey, []);
      await testing.waitFor(() => {
        expect(organizer.parentElement?.textContent).toContain(
          messages.workspaces.importOrganizer.noFilesToOrganize,
        );
      });
      testing.act(() => {
        for (const notify of observers) {
          notify();
        }
      });
      expect(visible()).toEqual(first);
      expect(selected()).toBe(files);
      expect(document.activeElement).toBe(files);
      expect(first).toEqual(tabNames.slice(0, count));
    } finally {
      globalThis.ResizeObserver = Observer;
      testing.cleanup();
      client.clear();
    }
  });
}

test("a failed organizer read still offers retry in the Files toolbar", async () => {
  const client = warmClient();
  client.setQueryData(foldersKey, []);
  const container = await renderInApp(filesToolbar, false, client);
  const read = client.query({
    queryKey: filesKey,
    queryFn: async () => {
      throw new Error("Files unavailable");
    },
  });
  expect(await rejectionOf(read)).toMatchObject({
    message: "Files unavailable",
  });
  const toolbar = toolbarOf(container, "workspace-view-toolbar");
  expect(
    await testing
      .within(toolbar)
      .findByRole("button", { name: messages.common.retry }),
  ).toBeTruthy();
  client.clear();
});

const groupedBoard: ViewLayout = {
  ...sharedParts(),
  type: "kanban",
  groupByPropertyId: "_status",
  subgroupByPropertyId: "_kind",
};
const calendar: ViewLayout = {
  ...sharedParts(),
  type: "calendar",
  datePropertyId: "_created-at",
  endDatePropertyId: "_updated-at",
  mode: "month",
};
const timeline: ViewLayout = {
  ...sharedParts(),
  type: "timeline",
  startDatePropertyId: "_created-at",
  endDatePropertyId: "_updated-at",
  zoom: "month",
  showTable: true,
};

/** One choice in one of the toolbar's selects, and the parts it saves. */
const PART_CHANGES: readonly {
  title: string;
  layout: ViewLayout;
  /** The select's place among those shown; a board's are in its settings. */
  select: number;
  option: string;
  sent: Record<string, string | null>;
}[] = [
  {
    title: "a board's group",
    layout: groupedBoard,
    select: 0,
    option: "Court",
    sent: { type: "kanban", groupByPropertyId: COURT_ID },
  },
  {
    title: "a board's sub-group",
    layout: groupedBoard,
    select: 1,
    option: "Court",
    sent: { type: "kanban", subgroupByPropertyId: COURT_ID },
  },
  {
    title: "a board's sub-group set to none",
    layout: groupedBoard,
    select: 1,
    option: messages.common.none,
    sent: { type: "kanban", subgroupByPropertyId: null },
  },
  {
    title: "a board's group set to its sub-group, which it clears,",
    layout: groupedBoard,
    select: 0,
    option: messages.common.kind,
    sent: {
      type: "kanban",
      groupByPropertyId: "_kind",
      subgroupByPropertyId: null,
    },
  },
  {
    title: "a calendar's date",
    layout: calendar,
    select: 0,
    option: "Filed on",
    sent: { type: "calendar", datePropertyId: FILED_ID },
  },
  {
    title: "a timeline's start",
    layout: timeline,
    select: 0,
    option: "Filed on",
    sent: { type: "timeline", startDatePropertyId: FILED_ID },
  },
  {
    title: "a timeline's end",
    layout: timeline,
    select: 1,
    option: "Filed on",
    sent: { type: "timeline", endDatePropertyId: FILED_ID },
  },
];

for (const { title, layout, select, option, sent } of PART_CHANGES) {
  test(`changing ${title} saves no other part of the layout`, async () => {
    const bodies: unknown[] = [];
    const networkFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        if (requestUrl(args[0]).endsWith("/view/view-parts")) {
          bodies.push(await new Request(...args).json());
          return Response.json({});
        }
        return Response.json(null);
      },
      { preconnect: networkFetch.preconnect },
    );
    const client = clientWithCourtAndFiled();
    const { act, fireEvent, screen, waitFor } = testing;
    try {
      await renderInApp(
        <ViewToolbar
          paneRef={{ current: null }}
          view={{
            version: 1,
            id: "view-parts",
            name: "Shared view",
            position: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            layout,
          }}
          workspaceId={WORKSPACE_ID}
        />,
        true,
        client,
      );
      if (layout.type === "kanban") {
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.workspaces.views.viewSettings,
          }),
        );
      }
      const trigger = (await screen.findAllByRole("combobox")).at(select);
      if (trigger === undefined) {
        throw new TypeError("The select is missing");
      }
      await act(async () => {
        fireEvent.mouseDown(trigger, { button: 0 });
      });
      const choice = await screen.findByRole("option", { name: option });
      await act(async () => {
        fireEvent.pointerDown(choice, { pointerType: "mouse", button: 0 });
        fireEvent.click(choice);
      });
      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies).toEqual([{ layout: sent }]);
      await waitFor(() => expect(client.isMutating()).toBe(0));
    } finally {
      testing.cleanup();
      globalThis.fetch = networkFetch;
      client.clear();
    }
  });
}

/** A choice in the table's View menu or on its chips, and what it saves. */
const TABLE_CHANGES: readonly {
  title: string;
  grouped?: true;
  /** The names pressed one after another: buttons first, then menu rows. */
  presses: readonly {
    role: "button" | "menuitem" | "menuitemradio";
    name: string | RegExp;
  }[];
  sent: Record<string, unknown>;
}[] = [
  {
    title: "a table's group",
    presses: [
      { role: "button", name: messages.workspaces.views.view },
      { role: "menuitem", name: messages.workspaces.views.group },
      { role: "menuitemradio", name: "Court" },
    ],
    sent: { type: "table", groupByPropertyId: COURT_ID },
  },
  {
    title: "a table's group removed on its chip",
    grouped: true,
    presses: [
      {
        role: "button",
        name: `${messages.common.remove} ${messages.workspaces.views.groupBy} Court`,
      },
    ],
    sent: { type: "table", groupByPropertyId: null },
  },
  {
    title: "a table's sort",
    presses: [
      { role: "button", name: messages.workspaces.views.view },
      { role: "menuitem", name: messages.common.sort },
      { role: "menuitem", name: "Filed on" },
    ],
    sent: { type: "table", sorts: [{ propertyId: FILED_ID, desc: false }] },
  },
  {
    title: "a table's hidden columns",
    presses: [
      { role: "button", name: messages.workspaces.views.view },
      { role: "menuitem", name: messages.common.columns },
      { role: "menuitem", name: /^Court/u },
    ],
    sent: { type: "table", hiddenProperties: [COURT_ID] },
  },
];

const plainTable = (groupByPropertyId?: string): WorkspaceView => ({
  ...tableView,
  layout: {
    ...sharedParts(),
    type: "table",
    columnOrder: [],
    columnPinning: [],
    ...(groupByPropertyId !== undefined && { groupByPropertyId }),
  },
});

for (const { title, grouped, presses, sent } of TABLE_CHANGES) {
  test(`changing ${title} saves no other part of the layout`, async () => {
    const bodies: unknown[] = [];
    const networkFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        if (requestUrl(args[0]).endsWith("/view/view-table")) {
          bodies.push(await new Request(...args).json());
          return Response.json({});
        }
        return Response.json(null);
      },
      { preconnect: networkFetch.preconnect },
    );
    const client = clientWithCourtAndFiled();
    const { act, fireEvent, screen, waitFor } = testing;
    try {
      await renderInApp(
        <ViewToolbar
          paneRef={{ current: null }}
          view={plainTable(grouped && COURT_ID)}
          workspaceId={WORKSPACE_ID}
        />,
        true,
        client,
      );
      for (const { role, name } of presses) {
        const target = await screen.findByRole(role, { name });
        await act(async () => {
          fireEvent.click(target);
        });
      }
      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies).toEqual([{ layout: sent }]);
      await waitFor(() => expect(client.isMutating()).toBe(0));
    } finally {
      testing.cleanup();
      globalThis.fetch = networkFetch;
      client.clear();
    }
  });
}

test("one detail explains all unapplied filters even when no known chips remain", async () => {
  const container = await renderInApp(
    <ViewToolbar
      paneRef={{ current: null }}
      view={{ ...plainTable(), unknownFilterCount: 2 }}
      workspaceId={WORKSPACE_ID}
    />,
  );
  expect(toolbarOf(container, "view-toolbar-chips").children).toHaveLength(1);
  const button = testing.screen.getByRole("button", {
    name: `${messages.workspaces.views.unknownFilter} 2`,
  });
  testing.fireEvent.click(button);
  await testing.screen.findByText(
    messages.workspaces.views.unknownFilterDetail,
  );
});

test("a read-only Files viewer can open the unknown filter explanation without a remove action", async () => {
  const client = warmClient();
  try {
    const container = await renderInApp(
      <ViewToolbar
        paneRef={{ current: null }}
        view={{
          ...tableView,
          layout: {
            ...sharedParts(),
            type: "filesystem",
            filters: [subjectFilter],
          },
          unknownFilterCount: 1,
        }}
        workspaceId={WORKSPACE_ID}
      />,
      false,
      client,
      "external",
    );
    const { screen, fireEvent } = testing;
    const label = messages.workspaces.views.unknownFilter;
    const button = screen.getByRole("button", { name: label });
    expect(button.closest("fieldset[disabled]")).toBeNull();
    const chips = toolbarOf(container, "view-toolbar-chips");
    const knownActions = [...chips.querySelectorAll("button")].filter(
      (action) => action !== button,
    );
    expect(knownActions).toHaveLength(2);
    for (const action of knownActions) {
      expect(action.closest("fieldset[disabled]")).not.toBeNull();
    }
    expect(
      screen.queryByRole("button", {
        name: `${messages.common.remove} ${label}`,
      }),
    ).toBeNull();
    fireEvent.click(button);
    expect(
      await screen.findByText(messages.workspaces.views.unknownFilterDetail),
    ).toBeTruthy();
  } finally {
    testing.cleanup();
    client.clear();
  }
});

test("the unknown chip removes only unapplied filters and both export starts explain them", async () => {
  const bodies: unknown[] = [];
  const networkFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      if (requestUrl(args[0]).endsWith("/view/view-table")) {
        bodies.push(await new Request(...args).json());
        return Response.json({});
      }
      return Response.json(null);
    },
    { preconnect: networkFetch.preconnect },
  );
  const client = clientWithCourtAndFiled();
  try {
    await renderInApp(
      <ViewToolbar
        paneRef={{ current: null }}
        view={{ ...tableView, unknownFilterCount: 2 }}
        workspaceId={WORKSPACE_ID}
      />,
      true,
      client,
    );
    const { fireEvent, screen, waitFor } = testing;
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.actions }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: messages.workspaces.views.exportTable,
      }),
    );
    await screen.findByText(
      messages.workspaces.views.unknownFiltersNotApplied,
      {
        exact: false,
      },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: messages.workspaces.views.exportDocxTemplate,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(
      messages.workspaces.views.unknownFiltersNotApplied,
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog") === null).toBe(true),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: `${messages.common.remove} ${messages.workspaces.views.unknownFilter}`,
      }),
    );
    await waitFor(() =>
      expect(bodies).toEqual([{ removeUnknownFilters: true }]),
    );
    await waitFor(() => expect(client.isMutating()).toBe(0));
  } finally {
    testing.cleanup();
    globalThis.fetch = networkFetch;
    client.clear();
  }
});

test("a table with nothing active shows no chips, and one button adds a column", async () => {
  const container = await renderInApp(
    <ViewToolbar
      paneRef={{ current: null }}
      view={plainTable()}
      workspaceId={WORKSPACE_ID}
    />,
  );
  expect(
    container.querySelector('[data-slot="view-toolbar-chips"]'),
  ).toBeNull();
  expect(
    await testing.screen.findAllByRole("button", {
      name: messages.workspaces.properties.newColumn,
    }),
  ).toHaveLength(1);
});

test("page numbers are off until the reader asks for them, for that view alone", async () => {
  await renderInApp(
    <ViewToolbar
      paneRef={{ current: null }}
      view={plainTable()}
      workspaceId={WORKSPACE_ID}
    />,
  );
  testing.fireEvent.click(
    await testing.screen.findByRole("button", {
      name: messages.workspaces.views.view,
    }),
  );
  const choice = await testing.screen.findByRole("menuitemcheckbox", {
    name: messages.workspaces.table.pageNumbers,
  });
  expect(choice.getAttribute("aria-checked")).toBe("false");
  testing.fireEvent.click(choice);
  await testing.waitFor(() =>
    expect(choice.getAttribute("aria-checked")).toBe("true"),
  );
  expect(usePageNumbersStore.getState().shown).toEqual({
    [WORKSPACE_ID]: { [tableView.id]: true },
  });
});

const overview = {
  version: 1,
  id: "view-overview",
  name: "Overview",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    type: "overview",
    version: 1,
    filters: [],
    hiddenProperties: [],
    calculations: [],
    sorts: [],
  },
} satisfies WorkspaceView;

const renderActions = async (view: WorkspaceView, ai = true) =>
  renderInApp(
    <ChatEditorProvider>
      <ViewChromeActions
        view={view}
        overview={<OverviewChatAction workspaceId={WORKSPACE_ID} />}
      >
        <div data-slot="entity-actions" />
      </ViewChromeActions>
    </ChatEditorProvider>,
    ai,
  );

test("asking from the overview opens a fresh chat for the current matter beside the previous matter's chat", async () => {
  const store = useInspectorTabsStore.getState();
  const previous = "00000000-0000-7000-8000-0000000000bb";
  store.openChat({
    workspaceId: previous,
    contextMatterIds: [previous],
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
  store.setMinimized(true);
  const oldChat = useInspectorTabsStore.getState().tabs.at(0);
  const container = await renderActions(overview);
  expect(container.querySelector('[data-slot="entity-actions"]')).toBeNull();
  testing.fireEvent.click(
    testing.within(container).getByRole("button", {
      name: messages.workspaces.overview.askAboutMatter,
    }),
  );
  const { activeId, minimized, tabs } = useInspectorTabsStore.getState();
  expect(minimized).toBe(false);
  expect(tabs).toHaveLength(2);
  expect(tabs.at(0)).toEqual(oldChat);
  expect(activeId).not.toBe(oldChat?.id);
  expect(tabs.find((tab) => tab.id === activeId)).toMatchObject({
    type: "chat",
    workspaceId: WORKSPACE_ID,
    contextMatterIds: [WORKSPACE_ID],
  });
});

test("members without AI and entity views never show the matter-wide chat action", async () => {
  const unavailable = await renderActions(overview, false);
  expect(unavailable.querySelector("button")).toBeNull();
  const table = await renderActions(tableView);
  expect(table.querySelector("button")).toBeNull();
  expect(table.querySelector('[data-slot="entity-actions"]')).not.toBeNull();
});

for (const [status, title] of [
  [413, messages.settings.organization.auditLogsExportTooLarge],
  [409, messages.workspaces.views.exportRowsChanged],
] as const) {
  test(`a refused table export explains how to recover from HTTP ${status}`, async () => {
    const toasts = spyOn(stellaToast, "add").mockReturnValue("notice");
    answerWith((url) =>
      url.includes("/export?format=csv")
        ? Response.json({}, { status })
        : Response.json(null),
    );
    try {
      await renderInApp(
        <ViewToolbar
          paneRef={{ current: null }}
          view={tableView}
          workspaceId={WORKSPACE_ID}
        />,
      );
      const trigger = await testing.screen.findByRole("button", {
        name: messages.common.actions,
      });
      testing.fireEvent.click(trigger);
      testing.fireEvent.click(
        await testing.screen.findByRole("menuitem", {
          name: messages.workspaces.views.exportTable,
        }),
      );
      testing.fireEvent.click(
        await testing.screen.findByRole("menuitem", {
          name: messages.workspaces.views.exportCsv,
        }),
      );
      await testing.waitFor(() =>
        expect(toasts).toHaveBeenCalledWith(expect.objectContaining({ title })),
      );
      expect(trigger.getAttribute("aria-busy")).not.toBe("true");
    } finally {
      toasts.mockRestore();
    }
  });
}

const RENAMED_TYPE_REFUSAL = {
  status: 409,
  code: "playbook_document_type_renamed",
  message: "Server wording",
  playbookType: { current: "Tenancy", columns: "Lease" },
};
const RENAMED_TYPE_REASON =
  "This playbook’s columns in this matter are for the document type “Lease”, but the playbook is now for “Tenancy”. Nothing was changed. If the type was renamed, you can change the name back in Settings. Or delete the playbook’s columns in this matter, with their answers, and run it again.";

/** Picks `item` in the Run playbook menu and answers the run it starts. */
const runFromMenu = async (item: string, answer: () => Response) => {
  const toasts = spyOn(stellaToast, "add").mockReturnValue("notice");
  answerWith((url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/auto-run") || pathname.endsWith("/run")) {
      return answer();
    }
    return pathname === "/v1/playbooks"
      ? Response.json({
          items: [{ id: "playbook-1", name: "Lease review" }],
          nextCursor: null,
        })
      : Response.json(null);
  });
  await renderInApp(
    <ViewToolbar
      paneRef={{ current: null }}
      view={tableView}
      workspaceId={WORKSPACE_ID}
    />,
  );
  testing.fireEvent.click(
    await testing.screen.findByRole("button", {
      name: messages.workspaces.playbooks.run,
    }),
  );
  testing.fireEvent.click(await testing.screen.findByText(item));
  await testing.waitFor(() => expect(toasts).toHaveBeenCalled());
  return toasts.mock.calls.map(([{ type, title, description }]) => ({
    type,
    title,
    description,
  }));
};

test("a playbook whose type has another name says so once, with both names and what to do", async () => {
  const notices = await runFromMenu("Lease review", () =>
    Response.json(RENAMED_TYPE_REFUSAL, { status: 409 }),
  );
  expect(notices).toEqual([
    {
      type: "error",
      title: messages.workspaces.playbooks.runFailed,
      description: RENAMED_TYPE_REASON,
    },
  ]);
});

test("a playbook that would drop an option in use names the option and the column", async () => {
  const notices = await runFromMenu("Lease review", () =>
    Response.json(
      {
        code: "property_option_in_use",
        message: "Server wording",
        optionsInUse: [{ option: "Lease", columns: ["Rent"] }],
      },
      { status: 409 },
    ),
  );
  expect(notices).toEqual([
    {
      type: "error",
      title: messages.workspaces.playbooks.runFailed,
      description:
        "The option “Lease” can't be renamed or removed. The condition of the column “Rent” uses it.",
    },
  ]);
});

test("a playbook whose type no longer exists does not repeat its title", async () => {
  const notices = await runFromMenu("Lease review", () =>
    Response.json(
      { code: "playbook_scope_unresolved", message: "Server wording" },
      { status: 400 },
    ),
  );
  expect(notices).toEqual([
    {
      type: "error",
      title: messages.workspaces.playbooks.runFailed,
      description: undefined,
    },
  ]);
});

test("an auto-run names each playbook that did not run beside those that did", async () => {
  const notices = await runFromMenu(messages.workspaces.playbooks.autoRun, () =>
    Response.json({
      playbooksRun: 1,
      runPropertyCount: 2,
      documentRunCount: 1,
      refusals: [
        {
          ...RENAMED_TYPE_REFUSAL,
          playbookId: "playbook-1",
          playbookName: "Lease review",
        },
        {
          status: 400,
          code: "properties_limit_reached",
          message: "Server wording",
          playbookId: "playbook-2",
          playbookName: "NDA review",
        },
      ],
    }),
  );
  expect(notices).toEqual([
    { type: "success", title: "Running 1 playbook", description: undefined },
    {
      type: "error",
      title: "2 playbooks did not run",
      description: `Lease review: ${RENAMED_TYPE_REASON}\nNDA review: ${messages.workspaces.playbooks.runFailed}`,
    },
  ]);
});

test("an auto-run that finds no playbook does not report a success", async () => {
  const notices = await runFromMenu(messages.workspaces.playbooks.autoRun, () =>
    Response.json({
      playbooksRun: 0,
      runPropertyCount: 0,
      documentRunCount: 0,
      refusals: [],
    }),
  );
  expect(notices).toEqual([
    {
      type: "info",
      title: messages.workspaces.playbooks.autoRunNoMatch,
      description: undefined,
    },
  ]);
});
