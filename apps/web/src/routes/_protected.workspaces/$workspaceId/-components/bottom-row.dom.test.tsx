import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  TableColumnDef,
  TableTreeNode,
} from "@/components/workspaces/table/types";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { useTable } = await import("@tanstack/react-table");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { getInternalColId } =
  await import("@/components/workspaces/entity-utils");
const { workspaceTableFeatures } =
  await import("@/components/workspaces/table/table-features");
const { WorkspaceGridColumnCountProvider } =
  await import("@/components/workspaces/table/workspace-grid");
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { entitySummariesCountOptions } =
  await import("@/lib/workspaces/queries/entities");
const { workflowOptions } = await import("@/lib/workspaces/queries/workspace");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { BottomRow } = await import("./bottom-row");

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

const NO_ROWS: TableTreeNode[] = [];
const COLUMNS: TableColumnDef[] = [
  { id: getInternalColId("select") },
  { id: "name" },
];

/** The table's add row, under a real table with the pinned select column. */
const TableBottomRow = () => {
  const table = useTable({
    features: workspaceTableFeatures,
    data: NO_ROWS,
    columns: COLUMNS,
  });
  return (
    <div aria-colcount={COLUMNS.length} role="grid">
      <WorkspaceGridColumnCountProvider value={COLUMNS.length}>
        <BottomRow table={table} workspaceId={WORKSPACE_ID} />
      </WorkspaceGridColumnCountProvider>
    </div>
  );
};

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
    aiAvailabilityOptions({ organizationId: USER.activeOrganizationId })
      .queryKey,
    {
      available: true,
      unavailableReason: null,
      providerConfiguration: "allowed",
      deferredServiceTierAvailable: false,
      instanceProvisioned: false,
      mockAnswers: false,
      orgConfigured: true,
    },
  );
  const rootRoute = router.createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <TableBottomRow />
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

describe("BottomRow", () => {
  test("the upload row is one named button across the whole row", async () => {
    const upload = await renderBottomRow();

    // The row's one control: no ancestor or sibling takes a control's role or
    // a tab stop.
    expect([
      ...document.querySelectorAll(
        "button, a, [role=button], [tabindex]:not([tabindex='-1'])",
      ),
    ]).toEqual([upload]);
    expect(upload.tagName).toBe("BUTTON");
    expect(upload.closest("[role=row]")).not.toBeNull();
    // The whole row is the target: the button fills the row's one cell,
    // which spans every column, and holds the plus as well as the label.
    const cell = upload.closest<HTMLElement>("[role=gridcell]");
    expect(cell?.style.gridColumn).toBe("1 / -1");
    // ...and says so: it starts at the first column and spans the count the
    // grid announces.
    expect(cell?.getAttribute("aria-colindex")).toBe("1");
    expect(cell?.getAttribute("aria-colspan")).toBe(
      cell?.closest("[role=grid]")?.getAttribute("aria-colcount"),
    );
    expect(cell?.getAttribute("aria-colspan")).toBe(String(COLUMNS.length));
    expect(
      cell?.parentElement?.querySelectorAll("[role=gridcell]"),
    ).toHaveLength(1);
    expect(upload.querySelector("svg")).not.toBeNull();

    fireEvent.click(upload);
    await waitFor(() => expect(screen.getByRole("menu")).toBeTruthy());
  });
});
