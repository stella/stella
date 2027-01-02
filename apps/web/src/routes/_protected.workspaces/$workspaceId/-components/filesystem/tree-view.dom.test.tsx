import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { ENTITIES_PER_WORKSPACE_MAX } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import englishMessages from "@/i18n/langs/en.json";
import type {
  WorkspaceEntity,
  WorkspaceProperty,
  WorkspaceView,
} from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
const creates: unknown[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/workflow")) {
      return Response.json({ status: "idle" });
    }
    if (request.method === "PUT") {
      creates.push(await request.json());
    }
    return Response.json(
      { error: { code: "test_refused", message: "refused by test" } },
      { status: 422 },
    );
  },
  { preconnect: () => undefined },
);

const resizeObservers = new Set<() => void>();
/** Delivers a resize to every observer, each for all it observes. */
class TestResizeObserver implements ResizeObserver {
  private readonly targets = new Set<Element>();
  private readonly deliver: () => void;
  constructor(callback: ResizeObserverCallback) {
    this.deliver = () =>
      callback(
        [...this.targets].map((target) => ({
          target,
          contentRect: target.getBoundingClientRect(),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        })),
        this,
      );
  }
  observe(target: Element) {
    resizeObservers.add(this.deliver);
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    resizeObservers.delete(this.deliver);
  }
}
globalThis.ResizeObserver = TestResizeObserver;
if (document.defaultView) {
  document.defaultView.ResizeObserver = TestResizeObserver;
}

const workspaceId = "019a0000-0000-7000-8000-000000000101";
const viewId = "019a0000-0000-7000-8000-000000000106";
const filePropertyId = "019a0000-0000-7000-8000-000000000105";

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TOOLBAR_ROW_HEIGHT } = await import("@stll/ui/layout-tokens");
const { ToastProvider } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { useWorkspaceStore } = await import("@/lib/workspaces/store");
const { toSafeId } = await import("@/lib/safe-id");
const {
  entitySummariesCountOptions,
  filesystemEntitiesOptions,
  visibleEntityFieldIds,
} = await import("@/lib/workspaces/queries/entities");
const { propertiesKeys } = await import("@/lib/workspaces/queries/properties");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { FilesystemView } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view");

afterEach(() => {
  cleanup();
  creates.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const entity = (
  entityId: string,
  kind: "folder" | "document",
  name: string,
  parentId: string | null = null,
): WorkspaceEntity => ({
  entityId: toSafeId<"entity">(entityId),
  kind,
  name,
  parentId: parentId === null ? null : toSafeId<"entity">(parentId),
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: null,
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  cellMetadata: {},
  assignees: [],
  fields:
    kind === "folder"
      ? {}
      : {
          [toSafeId<"property">(filePropertyId)]: {
            entityId: toSafeId<"entity">(entityId),
            id: toSafeId<"field">(`field-${entityId}`),
            propertyId: toSafeId<"property">(filePropertyId),
            content: {
              version: 1,
              type: "file",
              id: toSafeId<"userFile">(`file-${entityId}`),
              fileName: name,
              mimeType: "application/pdf",
              sizeBytes: 10,
              encrypted: false,
              sha256Hex: "0".repeat(64),
              pdfFileId: null,
            },
          },
        },
});

const filesView = {
  id: viewId,
  version: 1,
  name: "Files",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    type: "filesystem",
    version: 1,
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  },
} satisfies WorkspaceView<"filesystem">;

const properties: WorkspaceProperty[] = [
  {
    id: toSafeId<"property">(filePropertyId),
    name: "File",
    createdAt: "2026-01-01T00:00:00.000Z",
    workspaceId: toSafeId<"workspace">(workspaceId),
    status: "fresh",
    kinds: null,
    tool: { version: 1, type: "manual-input" },
    content: { version: 1, type: "file" },
  },
];

type MountFilesOptions = {
  /** The count read before, `null` for none. */
  entitiesCount?: number | null;
  /** The last read of the count failed. */
  countReadFailed?: boolean;
  entities?: WorkspaceEntity[];
  openFolderId?: string;
};

const mountFiles = async ({
  entitiesCount = 1,
  countReadFailed = false,
  entities = [
    entity("019a0000-0000-7000-8000-000000000104", "document", "terms.pdf"),
  ],
  openFolderId,
}: MountFilesOptions = {}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(rootKeys.role, "owner");
  client.setQueryData(propertiesKeys.all(workspaceId), properties);
  client.setQueryData(viewsOptions(workspaceId).queryKey, [filesView]);
  const countKey = entitySummariesCountOptions(workspaceId).queryKey;
  if (entitiesCount !== null) {
    client.setQueryData(countKey, entitiesCount);
  }
  if (countReadFailed) {
    const failure = await rejectionOf(
      client.query({
        ...entitySummariesCountOptions(workspaceId),
        staleTime: 0,
      }),
    );
    expect(failure).toMatchObject({ status: 422 });
    expect(client.getQueryState(countKey)?.status).toBe("error");
  }
  const { filters, hiddenProperties, sorts } = filesView.layout;
  client.setQueryData(
    filesystemEntitiesOptions({
      workspaceId,
      filters,
      sorts,
      fieldMode: "visible",
      fieldIds: visibleEntityFieldIds({ hiddenProperties, properties }),
    }).queryKey,
    {
      ancestorLinks: [],
      entities,
      isFiltered: false,
    },
  );
  const root = createRootRoute({
    component: () => (
      <ChatEditorProvider>
        <Outlet />
      </ChatEditorProvider>
    ),
  });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: "org-fixture" } }),
    component: Outlet,
  });
  const workspace = createRoute({
    getParentRoute: () => protectedRoute,
    path: "workspaces/$workspaceId",
    component: Outlet,
  });
  const view = createRoute({
    getParentRoute: () => workspace,
    path: "$viewId",
    component: () => (
      <FilesystemView view={filesView} workspaceId={workspaceId} />
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([workspace.addChildren([view])]),
    ]),
    history: createMemoryHistory({
      initialEntries: [
        `/workspaces/${workspaceId}/${viewId}${openFolderId ? `?folder=${openFolderId}` : ""}`,
      ],
    }),
  });
  await router.load();
  const { container } = render(
    <ToastProvider closeLabel="Close notification">
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "org-fixture",
                id: "user-fixture",
                email: "member@example.test",
                image: null,
                name: "Fixture member",
                preferredName: null,
                timezoneId: "UTC",
                wordEditShortcut: null,
              }}
            >
              <RouterProvider router={router} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </ToastProvider>,
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Name" })).toBeDefined(),
  );
  return container;
};

const toolbarOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(`.${TOOLBAR_ROW_HEIGHT}.border-t`);

test("a full matter shows no toolbar below its files", async () => {
  const open = await mountFiles({
    entitiesCount: ENTITIES_PER_WORKSPACE_MAX - 1,
  });
  expect(toolbarOf(open)?.textContent).toContain("Upload files");
  cleanup();

  const full = await mountFiles({ entitiesCount: ENTITIES_PER_WORKSPACE_MAX });
  expect(toolbarOf(full)).toBeNull();
});

test.each([
  { known: "room", entitiesCount: 1, toolbar: true },
  { known: "nothing", entitiesCount: null, toolbar: true },
  {
    known: "a full matter",
    entitiesCount: ENTITIES_PER_WORKSPACE_MAX,
    toolbar: false,
  },
])(
  "after a failed count read the toolbar follows the last count: $known",
  async ({ entitiesCount, toolbar }) => {
    const container = await mountFiles({
      entitiesCount,
      countReadFailed: true,
    });
    expect(toolbarOf(container) !== null).toBe(toolbar);
  },
);

const openFolderId = "019a0000-0000-7000-8000-000000000107";

test.each([
  { rows: "has", parentId: openFolderId },
  { rows: "lacks", parentId: null },
])(
  "adds to the folder on screen when the filtered list $rows the open one",
  async ({ parentId }) => {
    const container = await mountFiles({
      openFolderId,
      entities: [
        ...(parentId === null
          ? []
          : [entity(openFolderId, "folder", "Pleadings")]),
        entity(
          "019a0000-0000-7000-8000-000000000108",
          "document",
          "terms.pdf",
          openFolderId,
        ),
      ],
    });
    expect(screen.queryByText("Pleadings") === null).toBe(parentId === null);
    await pressWhenEnabled(() =>
      within(toolbarOf(container) ?? panic("Missing the toolbar")).getByRole(
        "button",
        { name: "Add" },
      ),
    );
    await pressWhenEnabled(() =>
      screen.getByRole("menuitem", { name: "New folder" }),
    );
    await waitFor(() => expect(creates).toHaveLength(1));
    const [created] = creates;
    expect(created).toEqual(
      expect.objectContaining({ kind: "folder", name: "New folder" }),
    );
    expect(created).toEqual(
      parentId === null
        ? expect.not.objectContaining({ parentId: expect.anything() })
        : expect.objectContaining({ parentId }),
    );
    // Files dropped on the matter go where the list says too.
    expect(useWorkspaceStore.getState().filesystemFolder).toEqual({
      viewId,
      folderId: parentId,
    });
  },
);

test("rows measured in a wide list take the narrow height once it narrows", async () => {
  const ROWS = 60;
  const SCREEN_PX = 360;
  let width = 1200;
  const sizes = {
    clientHeight: () => SCREEN_PX,
    clientWidth: () => width,
    offsetWidth: () => width,
    offsetHeight: (element: HTMLElement) => {
      const row =
        element.dataset["index"] !== undefined
          ? element.querySelector<HTMLElement>("[data-entity-row]")
          : null;
      return row ? Number.parseFloat(row.style.height) : SCREEN_PX;
    },
  };
  const originals = Object.entries(sizes).map(([name, read]) => {
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      name,
    );
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return read(this);
      },
    });
    return { name, original };
  });
  const resize = async () =>
    await act(async () => {
      for (const deliver of resizeObservers) {
        deliver();
      }
      await Promise.resolve();
    });
  try {
    const container = await mountFiles({
      entities: Array.from({ length: ROWS }, (_, index) =>
        entity(
          `019a0000-0000-7000-8000-0000000003${String(index).padStart(2, "0")}`,
          "document",
          `terms-${String(index)}.pdf`,
        ),
      ),
    });
    await resize();
    const rowsBox = container.querySelector("[data-index]")?.parentElement;
    const scroller = rowsBox?.parentElement?.parentElement;
    if (!rowsBox || !scroller) {
      panic("Missing the list");
    }
    expect(rowsBox.style.height).toBe(`${String(ROWS * 36)}px`);
    scroller.scrollTop = ROWS * 36 - SCREEN_PX;
    await act(async () => {
      fireEvent.scroll(scroller);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-index="0"]')).toBeNull();

    width = 390;
    await resize();
    await resize();
    await waitFor(() =>
      expect(rowsBox.style.height).toBe(`${String(ROWS * 72)}px`),
    );
  } finally {
    for (const { name, original } of originals) {
      if (original) {
        Object.defineProperty(HTMLElement.prototype, name, original);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, name);
      }
    }
  }
});
