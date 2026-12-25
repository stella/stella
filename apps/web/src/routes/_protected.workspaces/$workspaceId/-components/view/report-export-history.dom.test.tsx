import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/exports" });
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { ReportExportHistory } = await import("./report-export-history");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "019a0000-0000-7000-8000-000000000001";
const DOCUMENT = {
  resultEntityId: "019a0000-0000-7000-8000-000000000003",
  resultFieldId: "019a0000-0000-7000-8000-000000000004",
};
const NO_DOCUMENT = { resultEntityId: null, resultFieldId: null };

test("a report whose document is deleted is no longer offered to open", async () => {
  let result: typeof DOCUMENT | typeof NO_DOCUMENT = DOCUMENT;
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          items: [
            {
              ...result,
              id: "019a0000-0000-7000-8000-000000000002",
              mode: "workspace",
              status: "completed",
              createdAt: "2026-03-02T09:00:00.000Z",
              downloadAvailable: false,
            },
          ],
          nextCursor: null,
        }),
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const appRouter = router.createRouter({
    routeTree: router.createRootRoute({
      component: () => <ReportExportHistory workspaceId={WORKSPACE_ID} />,
    }),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: MEMBER_SESSION.user.id,
              activeOrganizationId: MEMBER_SESSION.session.activeOrganizationId,
              email: "marta@example.test",
              name: "Marta Veselá",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const isOffered = () =>
    view.queryByRole("button", {
      name: messages.workspaces.views.reportExport.openReport,
    }) !== null;
  try {
    await waitFor(() => expect(isOffered()).toBe(true));
    result = NO_DOCUMENT;
    await act(async () => {
      applyWorkspaceRealtimeQueryActions(
        client,
        getWorkspaceRealtimeQueryActions(
          resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.ENTITY),
          { workspaceId: WORKSPACE_ID, queryClient: client },
        ),
      );
    });
    await waitFor(() => expect(isOffered()).toBe(false));
  } finally {
    view.unmount();
    client.clear();
    transport.mockRestore();
  }
});
