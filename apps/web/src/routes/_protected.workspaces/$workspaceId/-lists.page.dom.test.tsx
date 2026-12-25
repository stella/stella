import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { REALTIME_EVENT_TYPE, RESOURCE_TYPE } from "@stll/api-contract";
import type { ResourceType } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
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
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { rootKeys, sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { STALE_TIME } = await import("@/lib/consts");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { useDeleteEntities } =
  await import("@/lib/workspaces/mutations/entities");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings");
const { stellaToast } = await import("@stll/ui/toast");
const { ListsRoutePage } = await import("./-lists.page");

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000061";
const LIST_ID = "00000000-0000-4000-8000-000000000062";
const COLUMN_ID = "00000000-0000-4000-8000-000000000063";
const ITEM_ID = "00000000-0000-4000-8000-000000000065";
const PROPERTY_ID = "00000000-0000-4000-8000-000000000064";
const MEMBER = {
  id: MEMBER_SESSION.user.id,
  activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
  email: MEMBER_SESSION.user.email,
  image: null,
  name: MEMBER_SESSION.user.name,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const SAVED_AT = "2026-03-02T09:00:00.000Z";
const LIST = {
  id: LIST_ID,
  name: "Closing steps",
  description: null,
  purpose: "open",
  status: "active",
  createdAt: SAVED_AT,
  updatedAt: SAVED_AT,
};

const itemAt = (index: number) => ({
  id: index === 0 ? ITEM_ID : `${ITEM_ID.slice(0, -4)}${1000 + index}`,
  name: `Step ${index + 1}`,
  itemType: "fact",
  status: "open",
  priority: "none",
  description: null,
  dueDate: null,
  sectionId: null,
  position: index,
  customFields: [
    {
      propertyId: PROPERTY_ID,
      content: { type: "text", version: 1, value: "Acme" },
    },
  ],
  factDetails: null,
  firstSource: null,
  verified: null,
});

let columnName = "Counterparty";
let itemCount = 7;
let detailReads = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const { method, url } = new Request(input, init);
    const { pathname } = new URL(url);
    if (pathname.endsWith(`/lists/${WORKSPACE_ID}`)) {
      return Response.json({ items: [LIST], nextCursor: null });
    }
    if (pathname.endsWith(`/lists/${WORKSPACE_ID}/${LIST_ID}`)) {
      detailReads += 1;
      return Response.json({
        ...LIST,
        itemCount,
        sections: [],
        columns: [
          {
            id: COLUMN_ID,
            propertyId: PROPERTY_ID,
            position: 0,
            required: false,
            name: columnName,
          },
        ],
      });
    }
    if (pathname.endsWith(`/${LIST_ID}/items`)) {
      return Response.json({
        items: Array.from({ length: itemCount }, (_, index) => itemAt(index)),
        nextCursor: null,
      });
    }
    if (pathname.endsWith(`/${LIST_ID}/generations`)) {
      return Response.json({ items: [], nextCursor: null });
    }
    if (method === "DELETE" && pathname.endsWith(`/entities/${WORKSPACE_ID}`)) {
      itemCount = 6;
      return Response.json({ success: true });
    }
    if (pathname.endsWith(`/properties/${WORKSPACE_ID}`)) {
      return Response.json([
        {
          id: PROPERTY_ID,
          workspaceId: WORKSPACE_ID,
          name: columnName,
          status: "fresh",
          content: { type: "text", version: 1 },
          tool: { type: "manual-input", version: 1, dependencies: [] },
          system: false,
          createdAt: SAVED_AT,
        },
      ]);
    }
    return panic("Unexpected lists page request", { method, pathname });
  },
  { preconnect: () => undefined },
);

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients.splice(0)) {
    client.clear();
  }
  columnName = "Counterparty";
  itemCount = 7;
  detailReads = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const DELETE_ITEM = "delete item";

/** The delete every matter surface sends, next to the open list. */
const DeleteItem = () => {
  const deleteEntities = useDeleteEntities();
  return (
    <button
      onClick={() =>
        deleteEntities({
          workspaceId: WORKSPACE_ID,
          entityIds: [ITEM_ID],
          name: "Signing",
        })
      }
      type="button"
    >
      {DELETE_ITEM}
    </button>
  );
};

const mountLists = async () => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: STALE_TIME.FIVE.MINUTES },
    },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(rootKeys.role, "owner");
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: MEMBER.activeOrganizationId,
      userId: MEMBER.id,
    }),
    {
      declaredFeatureIds: ["legal-lists"],
      deploymentFeatures: { legalLists: true, invoiceLinks: true },
      capabilities: { "legal-lists": { status: "enabled" } },
    },
  );
  const root = createRootRoute({ component: Outlet });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ queryClient: client, user: MEMBER }),
  });
  const matter = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId",
  });
  const lists = createRoute({
    getParentRoute: () => matter,
    path: "/lists",
    component: () => (
      <>
        <ListsRoutePage />
        <DeleteItem />
      </>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([matter.addChildren([lists])]),
    ]),
    history: createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}/lists`],
    }),
    isServer: false,
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={MEMBER}>
            <RouterProvider router={router} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** What the matter's stream says after a colleague's save. */
  const changedElsewhere = async (resourceType: ResourceType) => {
    await act(async () => {
      applyWorkspaceRealtimeQueryActions(
        client,
        getWorkspaceRealtimeQueryActions(
          { type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED, resourceType },
          {
            workspaceId: WORKSPACE_ID,
            queryClient: client,
            owner: captureSessionQueryOwner(client),
          },
        ),
      );
    });
  };
  return { changedElsewhere };
};

test("a list's column shows its new name after a colleague renames it", async () => {
  const { changedElsewhere } = await mountLists();
  await waitFor(() =>
    expect(screen.queryAllByText("Counterparty").length).toBe(itemCount),
  );
  columnName = "Other party";
  await changedElsewhere(RESOURCE_TYPE.PROPERTY);
  await waitFor(() =>
    expect(screen.queryAllByText("Other party").length).toBe(itemCount),
  );
  expect(screen.queryAllByText("Counterparty").length).toBe(0);
  expect(detailReads).toBe(2);
});

test("a list's item count follows an item deleted elsewhere in the matter", async () => {
  const { changedElsewhere } = await mountLists();
  await screen.findByText("7 entries in all");
  itemCount = 6;
  await changedElsewhere(RESOURCE_TYPE.ENTITY);
  await screen.findByText("6 entries in all");
  await waitFor(() => expect(detailReads).toBe(2));
});

test("a list's item count follows an item the person deletes", async () => {
  // The undo offer closes at once; the delete is sent when it does.
  const toast = spyOn(stellaToast, "add").mockImplementation((options) => {
    options.onClose?.();
    return "toast";
  });
  try {
    await mountLists();
    await screen.findByText("7 entries in all");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: DELETE_ITEM }));
    });
    await screen.findByText("6 entries in all");
    expect(detailReads).toBe(2);
  } finally {
    toast.mockRestore();
  }
});
