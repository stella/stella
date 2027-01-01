/** A grouped table reads what a type is called now and was called before. */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const WORKSPACE_ID = "00000000-0000-7000-8000-0000000000aa";
const ENTITY_ID = "00000000-0000-7000-8000-0000000000e1";
const DOCUMENT_NAME = "Harbour agreement.docx";

let typesAnswer: { items: Record<string, unknown>[] } = { items: [] };

const documentRow = {
  entityId: ENTITY_ID,
  kind: "document",
  name: DOCUMENT_NAME,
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
  assignees: [],
  fields: [
    {
      id: "field-file",
      entityId: ENTITY_ID,
      propertyId: "file",
      content: {
        version: 1,
        type: "file",
        id: "user-file",
        fileName: DOCUMENT_NAME,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 10,
        encrypted: false,
        sha256Hex: "0".repeat(64),
        pdfFileId: null,
      },
    },
  ],
  cellMetadata: [],
};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const address = input instanceof Request ? input.url : String(input);
    const { pathname } = new URL(address, "http://localhost:3000");
    if (pathname.endsWith("/document-types")) {
      return Response.json(typesAnswer);
    }
    if (pathname.endsWith("/group-counts")) {
      return Response.json({ counts: [{ value: "Lease", count: 1 }] });
    }
    if (pathname.endsWith("/kanban-group")) {
      return Response.json({ items: [documentRow], nextCursor: null });
    }
    return Response.json({ message: "Not part of the table" }, { status: 503 });
  },
  { preconnect: () => undefined },
);

const { cleanup, render } = await import("@testing-library/react");
const { Suspense } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { roleOptions } = await import("@/lib/auth-queries");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { toSafeId } = await import("@/lib/safe-id");
const { GroupedTableLayout } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table/grouped-table-layout");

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

const CLASSIFIER_ID = toSafeId<"property">("document-type");

const base = (id: string) => ({
  id: toSafeId<"property">(id),
  name: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
  status: "fresh" as const,
  kinds: null,
});

const properties: WorkspaceProperty[] = [
  {
    ...base("file"),
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  },
  {
    ...base(CLASSIFIER_ID),
    role: "document-type-classifier",
    content: {
      version: 1,
      type: "single-select",
      options: [
        { value: "Lease", color: "blue" },
        { value: "NDA", color: "amber" },
      ],
      fallback: null,
    },
    tool: { version: 1, type: "ai-model", prompt: "", dependencies: [] },
  },
  {
    ...base("notice-period"),
    content: { version: 1, type: "text" },
    tool: {
      version: 1,
      type: "manual-input",
      dependencies: [
        {
          dependsOnPropertyId: CLASSIFIER_ID,
          condition: {
            type: "compare",
            left: { type: "property", propertyId: CLASSIFIER_ID },
            op: "eq",
            right: { type: "literal", value: "Lease" },
          },
        },
      ],
    },
  },
];

const view: WorkspaceView<"table"> = {
  version: 1,
  id: "view-grouped",
  name: "Grouped",
  position: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  layout: {
    version: 1,
    type: "table",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
    groupByPropertyId: CLASSIFIER_ID,
  },
};

const mountTable = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, properties);
  client.setQueryData(roleOptions.queryKey, "owner");
  clients.push(client);
  const capabilities = resolveActionCapabilities({
    role: "owner",
    ai: true,
    deepl: true,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: "organization" } }),
    component: () => (
      <ChatEditorProvider>
        <ActionCapabilitiesProvider value={capabilities}>
          <Suspense fallback={null}>
            <GroupedTableLayout view={view} workspaceId={WORKSPACE_ID} />
          </Suspense>
        </ActionCapabilitiesProvider>
      </ChatEditorProvider>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization",
              id: "user",
              email: "test@example.test",
              name: "Table reader",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
};

test.each([
  ["the names a type had", { formerNames: [] }],
  ["no such names, as an earlier server does", {}],
])(
  "a grouped table shows its rows when the types answer with %s",
  async (_name, names) => {
    typesAnswer = {
      items: [
        { id: "lease", key: "lease", label: "Lease", sortOrder: 0, ...names },
        { id: "nda", key: "nda", label: "NDA", sortOrder: 1, ...names },
      ],
    };
    const table = await mountTable();
    const row = await table.findByRole("row", { name: /Harbour/u });
    expect(row.textContent).toContain(DOCUMENT_NAME);
    expect(row.closest("section")?.textContent).toContain("notice-period");
  },
);
