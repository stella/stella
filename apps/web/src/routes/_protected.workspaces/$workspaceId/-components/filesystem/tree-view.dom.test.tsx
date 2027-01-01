import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { ENTITIES_PER_WORKSPACE_MAX } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import englishMessages from "@/i18n/langs/en.json";
import type {
  WorkspaceEntity,
  WorkspaceProperty,
  WorkspaceView,
} from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async () =>
    await Promise.resolve(
      Response.json(
        { error: { code: "test_refused", message: "refused by test" } },
        { status: 422 },
      ),
    ),
  { preconnect: () => undefined },
);

const workspaceId = "019a0000-0000-7000-8000-000000000101";
const viewId = "019a0000-0000-7000-8000-000000000106";
const filePropertyId = "019a0000-0000-7000-8000-000000000105";

const { cleanup, render, screen, waitFor } =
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

afterEach(cleanup);
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const entity = (
  entityId: string,
  kind: "folder" | "document",
  name: string,
): WorkspaceEntity => ({
  entityId: toSafeId<"entity">(entityId),
  kind,
  name,
  parentId: null,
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

const mountFiles = async (entitiesCount: number) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(rootKeys.role, "owner");
  client.setQueryData(propertiesKeys.all(workspaceId), properties);
  client.setQueryData(viewsOptions(workspaceId).queryKey, [filesView]);
  client.setQueryData(
    entitySummariesCountOptions(workspaceId).queryKey,
    entitiesCount,
  );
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
      entities: [
        entity("019a0000-0000-7000-8000-000000000104", "document", "terms.pdf"),
      ],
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
      initialEntries: [`/workspaces/${workspaceId}/${viewId}`],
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
  container.querySelector(`.${TOOLBAR_ROW_HEIGHT}.border-t`);

test("a full matter shows no toolbar below its files", async () => {
  const open = await mountFiles(ENTITIES_PER_WORKSPACE_MAX - 1);
  expect(toolbarOf(open)?.textContent).toContain("Upload files");
  cleanup();

  const full = await mountFiles(ENTITIES_PER_WORKSPACE_MAX);
  expect(toolbarOf(full)).toBeNull();
});
