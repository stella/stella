import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import roomMessages from "@/features/data-room/i18n/langs/en.json" with { type: "json" };
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { Suspense, useState } = await import("react");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { entitySummariesCountOptions } =
  await import("@/lib/workspaces/queries/entities");
const { AddEntityMenu } = await import("./add-entity-menu");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const OTHER_WORKSPACE_ID = "other-matter-fixture";
const STYLE_SET_ID = "style-set-fixture";
const OPEN_OTHER_MATTER = "Open the other matter";

const mount = async ({
  sharepoint,
  toolbarMode,
  defaultStyleSetId = null,
}: {
  sharepoint: "enabled" | "absent";
  toolbarMode: "menu" | "files-bar";
  defaultStyleSetId?: string | null;
}) => {
  const creates: { path: string; key: string | null; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/sharepoint/connection") {
        return sharepoint === "enabled"
          ? Response.json({
              connection: null,
              enabledCapabilities: ["files.read"],
              sync: SHAREPOINT_SYNC_AVAILABILITY.available,
              accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
            })
          : new Response(null, { status: 404 });
      }
      if (request.method === "PUT") {
        creates.push({
          path: pathname,
          key: request.headers.get("Idempotency-Key"),
          body: await request.json(),
        });
        throw new TypeError("The answer was lost");
      }
      if (pathname === "/v1/style-sets") {
        return Response.json({
          items: [{ id: STYLE_SET_ID, name: "Firm style" }],
          nextCursor: null,
        });
      }
      if (pathname === "/v1/organization-settings/document-designs") {
        return Response.json({
          configured: false,
          letterheads: [],
          designs: [
            {
              id: "design-fixture",
              name: "Letters",
              isDefault: true,
              options: {
                styleSetId: defaultStyleSetId,
                stationery: { type: "none" },
                body: "blank",
                cover: false,
                contents: false,
                annex: false,
              },
            },
          ],
        });
      }
      if (pathname.startsWith("/v1/properties/")) {
        return Response.json([
          {
            id: "prop-file",
            workspaceId: pathname.slice("/v1/properties/".length),
            name: "File",
            content: { version: 1, type: "file" },
            tool: { type: "manual-input" },
          },
        ]);
      }
      if (pathname.endsWith("/workflow")) {
        return Response.json({ status: "idle" });
      }
      if (pathname.endsWith("/summaries/count")) {
        return Response.json({ count: 3 });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(roleOptions.queryKey, "member");
  for (const workspaceId of [WORKSPACE_ID, OTHER_WORKSPACE_ID]) {
    queryClient.setQueryData(
      entitySummariesCountOptions(workspaceId).queryKey,
      3,
    );
  }

  const MenuOfOpenMatter = () => {
    const [workspaceId, setWorkspaceId] = useState(WORKSPACE_ID);
    return (
      <>
        <button
          onClick={() => setWorkspaceId(OTHER_WORKSPACE_ID)}
          type="button"
        >
          {OPEN_OTHER_MATTER}
        </button>
        <AddEntityMenu
          showTaskOption={false}
          toolbarMode={toolbarMode}
          workspaceId={workspaceId}
        />
      </>
    );
  };
  const rootRoute = router.createRootRoute({ component: MenuOfOpenMatter });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}`],
    }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();

  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "org-fixture",
                email: "ada@example.test",
                id: "member-fixture",
                image: null,
                name: "Ada Member",
                preferredName: null,
                timezoneId: "Europe/Rome",
                wordEditShortcut: null,
              }}
            >
              <Suspense fallback={null}>
                <router.RouterProvider router={appRouter} />
              </Suspense>
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return { creates };
};

test("files-bar mode shows Upload files and SharePoint import beside Add when SharePoint is enabled", async () => {
  await mount({ sharepoint: "enabled", toolbarMode: "files-bar" });

  expect(
    await screen.findByRole("button", { name: messages.common.uploadFiles }),
  ).toBeDefined();
  expect(
    await screen.findByRole("button", {
      name: messages.sharepoint.picker.menuItem,
    }),
  ).toBeDefined();
  expect(
    screen.getByRole("button", { name: messages.common.add }),
  ).toBeDefined();
});

test("the data room preview shows relative paths before upload", async () => {
  await mount({ sharepoint: "absent", toolbarMode: "files-bar" });
  fireEvent.click(
    await screen.findByRole("button", {
      name: roomMessages.dataRoomImport.title,
    }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.folder }),
  );
  const picker = document.querySelector('input[type="file"]');
  if (!picker) {
    panic("Missing folder picker");
  }
  const file = new File(["text"], "lease.txt");
  Object.defineProperty(file, "webkitRelativePath", {
    value: "Room/Contracts/lease.txt",
  });
  fireEvent.change(picker, { target: { files: [file] } });
  expect(await screen.findByText("Room/Contracts/lease.txt")).toBeDefined();
});

test("files-bar mode hides SharePoint import when the integration is unavailable", async () => {
  await mount({ sharepoint: "absent", toolbarMode: "files-bar" });

  expect(
    await screen.findByRole("button", { name: messages.common.uploadFiles }),
  ).toBeDefined();
  await waitFor(() => {
    expect(
      screen.queryByRole("button", {
        name: messages.sharepoint.picker.menuItem,
      }) === null,
    ).toBe(true);
  });
});

test.each([
  { route: "blank-document", defaultStyleSetId: null },
  { route: "blank-document-from-style-set", defaultStyleSetId: STYLE_SET_ID },
])(
  "a $route tried again in another matter is a new request there",
  async ({ route, defaultStyleSetId }) => {
    const { creates } = await mount({
      sharepoint: "absent",
      toolbarMode: "menu",
      defaultStyleSetId,
    });
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.add }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: messages.styleSets.newDocument,
      }),
    );
    const create = async (attempt: number) => {
      await pressWhenEnabled(() =>
        screen.getByRole("button", {
          name: messages.styleSets.create,
        }),
      );
      await waitFor(() => expect(creates).toHaveLength(attempt));
    };
    await create(1);
    await create(2);
    fireEvent.click(screen.getByText(OPEN_OTHER_MATTER));
    await create(3);

    const [first, repeated, elsewhere] = creates;
    expect(first?.path).toBe(`/v1/entities/${WORKSPACE_ID}/${route}`);
    expect(first?.key).toBeString();
    expect(repeated).toEqual(first);
    expect(elsewhere?.path).toBe(`/v1/entities/${OTHER_WORKSPACE_ID}/${route}`);
    expect(elsewhere?.body).toEqual(first?.body);
    expect(elsewhere?.key).toBeString();
    expect(elsewhere?.key).not.toBe(first?.key);
  },
);
