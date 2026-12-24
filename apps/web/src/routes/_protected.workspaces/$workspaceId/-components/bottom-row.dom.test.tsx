import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { entitySummariesCountOptions } =
  await import("@/lib/workspaces/queries/entities");
const { workflowOptions } = await import("@/lib/workspaces/queries/workspace");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { TableWithUploadFooter } = await import("./bottom-row");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "workspace-bottom-row";
const USER = {
  activeOrganizationId: "organization-bottom-row",
  email: "associate@example.test",
  id: "user-bottom-row",
  image: null,
  name: "Associate",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const UPLOAD_LABEL = messages.workspaces.uploadDocuments;

const renderBottomRow = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(rootKeys.role, "owner");
  // No file property: the row's button opens the add menu.
  client.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, []);
  client.setQueryData(entitySummariesCountOptions(WORKSPACE_ID).queryKey, 0);
  client.setQueryData(
    workflowOptions({ key: { workspaceId: WORKSPACE_ID } }).queryKey,
    { running: false, run: null },
  );
  client.setQueryData(
    aiAvailabilityOptions({
      organizationId: USER.activeOrganizationId,
      userId: USER.id,
    }).queryKey,
    {
      available: true,
      unavailableReason: null,
      providerConfiguration: "allowed",
      deferredServiceTierAvailable: false,
      instanceProvisioned: false,
      mockAnswers: false,
      computer: { status: "none" },
      computerActionKinds: [],
      orgConfigured: true,
    },
  );
  const rootRoute = router.createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <TableWithUploadFooter workspaceId={WORKSPACE_ID}>
                <div role="grid">
                  <div role="row">
                    <div role="gridcell" />
                  </div>
                </div>
              </TableWithUploadFooter>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();
  render(<router.RouterProvider router={appRouter} />);
  return waitFor(() => screen.getByRole("button", { name: UPLOAD_LABEL }));
};

describe("table upload footer", () => {
  test("offers one named upload button after the table", async () => {
    const upload = await renderBottomRow();
    const grid = screen.getByRole("grid");

    expect([
      ...document.querySelectorAll(
        "[role=grid], button, a, [role=button], [tabindex]:not([tabindex='-1'])",
      ),
    ]).toEqual([grid, upload]);
    expect(upload.tagName).toBe("BUTTON");
    expect(grid.contains(upload)).toBe(false);
    expect(upload.querySelector("svg")).not.toBeNull();

    fireEvent.click(upload);
    await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
  });
});
