import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const messages = (await import("@/i18n/langs/en.json")).default;
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationResourceQueryActions, WORKSPACE_REALTIME_QUERY_ACTION } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { FillClausesSection } = await import("./fill-clauses-section");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const paragraph = (text: string) => [{ text }];

test("a clause shows its new text once it is published, and one adjusted for this document stays", async () => {
  const organizationId = MEMBER_SESSION.session.activeOrganizationId;
  let notice = "One month.";
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          slots: [
            { patchKey: "notice", name: "Notice", body: paragraph(notice) },
            { patchKey: "rent", name: "Rent", body: paragraph(notice) },
          ],
        }),
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  try {
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: organizationId,
                email: MEMBER_SESSION.user.email,
                id: MEMBER_SESSION.user.id,
                image: null,
                name: MEMBER_SESSION.user.name,
                preferredName: null,
                timezoneId: "UTC",
                wordEditShortcut: null,
              }}
            >
              <FillClausesSection
                onChange={() => undefined}
                overrides={{ rent: paragraph("Rent is paid quarterly.") }}
                templateId="00000000-0000-7000-8000-000000000061"
              />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("One month.")).toBeTruthy();
    notice = "Two months.";
    await act(async () => {
      applyWorkspaceRealtimeQueryActions(
        client,
        organizationResourceQueryActions({
          queryClient: client,
          organizationId,
          resources: [RESOURCE_TYPE.CLAUSE_VERSION],
          owner: captureSessionQueryOwner(client),
        }).map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
    });
    expect(await screen.findByText("Two months.")).toBeTruthy();
    expect(screen.getByText("Rent is paid quarterly.")).toBeTruthy();
  } finally {
    transport.mockRestore();
    client.clear();
  }
});
