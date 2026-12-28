import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { IDEMPOTENCY_KEY_REUSED_CODE } from "@stll/api-contract/error";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { TableTreeNode } from "@/components/workspaces/table/types";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

/** The entities the API refuses to duplicate. */
const refused = new Set<unknown>();
const duplicated: unknown[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!new URL(request.url).pathname.endsWith("/duplicate")) {
      return Response.json({ message: "Not served" }, { status: 404 });
    }
    const body: unknown = await request.json();
    const entityId =
      typeof body === "object" && body !== null && "entityId" in body
        ? body.entityId
        : undefined;
    if (refused.has(entityId)) {
      return Response.json(
        { code: IDEMPOTENCY_KEY_REUSED_CODE, message: "Refused" },
        { status: 409 },
      );
    }
    duplicated.push(entityId);
    return Response.json({ entityId: "copy", fieldId: null });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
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
const { RowActions } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/row-actions");

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});
afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  refused.clear();
  duplicated.length = 0;
});
afterAll(async () => {
  queryClient.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "row-actions-test";

const folder = (id: string): TableTreeNode => ({
  entityId: toSafeId<"entity">(id),
  kind: "folder",
  name: id,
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
  fields: {},
  children: [],
});

test("a duplicate of several rows names why one of them was refused", async () => {
  const taken = folder("taken");
  const left = folder("left");
  refused.add(left.entityId);
  queryClient.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, []);
  queryClient.setQueryData(roleOptions.queryKey, "owner");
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
          <RowActions
            duplicatePresentation="primary"
            entity={taken}
            selectedEntities={[taken, left]}
            workspaceId={WORKSPACE_ID}
          />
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
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={queryClient}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization",
              id: "user",
              email: "member@example.test",
              name: "Member",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <ToastProvider closeLabel="Close notification">
              <router.RouterProvider router={appRouter} />
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );

  fireEvent.click(
    await view.findByRole("button", { name: messages.common.duplicate }),
  );

  expect(
    await view.findByText(messages.errors.apiCodes.idempotencyKeyReused),
  ).toBeTruthy();
  expect(view.getByText(messages.common.duplicated)).toBeTruthy();
  expect(view.queryByText(messages.errors.actionFailed)).toBeNull();
  expect(duplicated).toEqual([taken.entityId]);
});
