import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import roomMessages from "@/features/data-room/i18n/langs/en.json" with { type: "json" };
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { Suspense, useState } = await import("react");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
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
const FOLDER_ID = "0b6f2a4e-6a43-4a43-9a8e-0c1d2e3f4a5b";
const FILTER_OUT_FOLDER = "Filter out the open folder";
const DRIVE = { id: "b!onedrive", name: "OneDrive", driveType: "business" };
const DRIVE_FILE = {
  id: "01CLAIM",
  driveId: DRIVE.id,
  name: "Statement of claim.pdf",
  kind: SHAREPOINT_ITEM_KIND.file,
  size: 2048,
  mimeType: "application/pdf",
  lastModifiedAt: "2026-10-01T09:00:00Z",
  webUrl: null,
  eTag: null,
};

/** What the server answers about the member's role. */
type RoleRead = "member" | "intern" | "external" | "pending" | "failed";

const sharepointConnection = (sharepoint: "enabled" | "connected") => ({
  connection:
    sharepoint === "enabled"
      ? null
      : {
          id: "connection-fixture",
          status: "connected",
          scope: "Files.Read.All",
          accountLabel: "ada@example.test",
          expiresAt: null,
          lastUsedAt: null,
          createdAt: "2026-10-01T09:00:00Z",
        },
  enabledCapabilities: ["files.read"],
  sync: SHAREPOINT_SYNC_AVAILABILITY.available,
  accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
});

const mount = async ({
  sharepoint,
  toolbarMode,
  defaultStyleSetId = null,
  role = "member",
  uploadOnly = false,
  openFolderId = null,
}: {
  sharepoint: "enabled" | "connected" | "absent";
  toolbarMode: "menu" | "files-bar";
  defaultStyleSetId?: string | null;
  role?: RoleRead;
  uploadOnly?: boolean;
  openFolderId?: string | null;
}) => {
  const creates: { path: string; key: string | null; body: unknown }[] = [];
  /** The bodies of the imports and folder uploads sent. */
  const additions: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/sharepoint/connection") {
        return sharepoint === "absent"
          ? new Response(null, { status: 404 })
          : Response.json(sharepointConnection(sharepoint));
      }
      if (pathname === "/v1/sharepoint/sites") {
        return Response.json({ items: [], nextCursor: null });
      }
      if (pathname === "/v1/sharepoint/drives") {
        return Response.json({ items: [DRIVE], nextCursor: null, limit: 100 });
      }
      if (pathname.startsWith("/v1/sharepoint/drives/")) {
        return Response.json({
          items: [DRIVE_FILE],
          nextCursor: null,
          limit: 100,
        });
      }
      if (pathname.endsWith("/get-active-member-role")) {
        return role === "pending"
          ? await Promise.withResolvers<Response>().promise
          : Response.json({ message: "refused by test" }, { status: 500 });
      }
      if (
        request.method === "POST" &&
        (pathname.startsWith("/v1/sharepoint/imports/") ||
          pathname.endsWith("/entity-create/tree"))
      ) {
        additions.push(await request.json());
        return Response.json({ message: "refused by test" }, { status: 422 });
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
  if (role !== "pending" && role !== "failed") {
    queryClient.setQueryData(roleOptions.queryKey, role);
  }
  for (const workspaceId of [WORKSPACE_ID, OTHER_WORKSPACE_ID]) {
    queryClient.setQueryData(
      entitySummariesCountOptions(workspaceId).queryKey,
      3,
    );
  }

  const MenuOfOpenMatter = () => {
    const [workspaceId, setWorkspaceId] = useState(WORKSPACE_ID);
    const [parentId, setParentId] = useState(openFolderId);
    return (
      <>
        <button onClick={() => setParentId(null)} type="button">
          {FILTER_OUT_FOLDER}
        </button>
        <button
          onClick={() => setWorkspaceId(OTHER_WORKSPACE_ID)}
          type="button"
        >
          {OPEN_OTHER_MATTER}
        </button>
        <AddEntityMenu
          parentId={parentId}
          showTaskOption={false}
          toolbarMode={toolbarMode}
          uploadOnly={uploadOnly}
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
  return { additions, creates, queryClient };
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
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: roomMessages.dataRoomImport.title }),
  );
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.folder }),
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

const expectRefused = (name: string) => {
  const control = screen.getByRole("button", { name });
  expect(isDisabledControl(control)).toBe(true);
  const reason = control.getAttribute("aria-describedby") ?? "";
  expect(document.querySelector(`[id="${reason}"]`)?.textContent).toBe(
    messages.errors.api.forbidden,
  );
};

test.each([
  {
    surface: "the files bar",
    toolbarMode: "files-bar" as const,
    uploadOnly: false,
    refused: [
      messages.common.uploadFiles,
      roomMessages.dataRoomImport.title,
      messages.common.add,
    ],
  },
  {
    surface: "the add menu",
    toolbarMode: "menu" as const,
    uploadOnly: false,
    refused: [messages.common.add],
  },
  {
    surface: "the upload row",
    toolbarMode: "menu" as const,
    uploadOnly: true,
    refused: [messages.common.uploadFiles],
  },
])(
  "$surface tells who may add nothing why it is unavailable",
  async ({ toolbarMode, uploadOnly, refused }) => {
    await mount({
      sharepoint: "absent",
      toolbarMode,
      uploadOnly,
      role: "external",
    });
    await screen.findByRole("button", { name: refused[0] });
    await waitFor(() => {
      for (const name of refused) {
        expectRefused(name);
      }
    });
  },
);

test("who may only fill templates is offered a template, not an upload or a folder", async () => {
  await mount({
    sharepoint: "absent",
    toolbarMode: "files-bar",
    role: "intern",
  });
  await screen.findByRole("button", { name: messages.common.uploadFiles });
  await waitFor(() => expectRefused(messages.common.uploadFiles));
  expectRefused(roomMessages.dataRoomImport.title);
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.add }),
  );
  await screen.findByRole("menuitem", {
    name: messages.templates.newFromTemplate,
  });
  expect(
    screen.getAllByRole("menuitem").map((item) => item.textContent),
  ).toEqual([messages.templates.newFromTemplate]);
});

const SURFACES = [
  {
    surface: "the files bar",
    toolbarMode: "files-bar" as const,
    uploadOnly: false,
    actions: [
      messages.common.uploadFiles,
      roomMessages.dataRoomImport.title,
      messages.common.add,
    ],
  },
  {
    surface: "the upload row",
    toolbarMode: "menu" as const,
    uploadOnly: true,
    actions: [messages.common.uploadFiles],
  },
];

const UNANSWERED_ROLES = [
  { role: "pending" as const, status: "pending" as const },
  { role: "failed" as const, status: "error" as const },
];

test.each(
  UNANSWERED_ROLES.flatMap((answer) =>
    SURFACES.map((surface) => ({ ...surface, ...answer })),
  ),
)(
  "$surface stays available while the role read is $role, and follows the role once read",
  async ({ toolbarMode, uploadOnly, actions, role, status }) => {
    const { queryClient } = await mount({
      sharepoint: "absent",
      toolbarMode,
      uploadOnly,
      role,
    });
    await waitFor(() =>
      expect(queryClient.getQueryState(roleOptions.queryKey)?.status).toBe(
        status,
      ),
    );
    await waitFor(() => {
      for (const name of actions) {
        expect(isDisabledControl(screen.getByRole("button", { name }))).toBe(
          false,
        );
      }
    });

    act(() => {
      queryClient.setQueryData(roleOptions.queryKey, "external");
    });
    await waitFor(() => {
      for (const name of actions) {
        expectRefused(name);
      }
    });
  },
);

test.each(UNANSWERED_ROLES)(
  "the add menu offers an upload and a folder while the role read is $role",
  async ({ role }) => {
    await mount({ sharepoint: "absent", toolbarMode: "menu", role });
    await pressWhenEnabled(() =>
      screen.getByRole("button", { name: messages.common.add }),
    );
    for (const name of [
      messages.common.uploadFiles,
      messages.workspaces.newFolder,
    ]) {
      expect(await screen.findByRole("menuitem", { name })).toBeDefined();
    }
  },
);

test("an open data room import keeps its files and folder when the list leaves the folder out", async () => {
  const { additions } = await mount({
    sharepoint: "absent",
    toolbarMode: "files-bar",
    openFolderId: FOLDER_ID,
  });
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: roomMessages.dataRoomImport.title }),
  );
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.folder }),
  );
  const file = new File(["text"], "lease.txt", { type: "text/plain" });
  Object.defineProperty(file, "webkitRelativePath", {
    value: "Room/Contracts/lease.txt",
  });
  fireEvent.change(
    document.querySelector('input[type="file"]') ??
      panic("Missing folder picker"),
    { target: { files: [file] } },
  );
  await screen.findByText("Room/Contracts/lease.txt");

  fireEvent.click(screen.getByText(FILTER_OUT_FOLDER));
  expect(screen.getByText("Room/Contracts/lease.txt")).toBeDefined();
  const dialog = within(screen.getByRole("dialog"));
  await pressWhenEnabled(() =>
    dialog.getByRole("button", { name: messages.common.uploadFiles }),
  );
  await waitFor(() => expect(additions).toHaveLength(1));
  expect(additions[0]).toMatchObject({ parentId: FOLDER_ID });
});

test("an open SharePoint import keeps its folder when the list leaves it out", async () => {
  const { additions } = await mount({
    sharepoint: "connected",
    toolbarMode: "files-bar",
    openFolderId: FOLDER_ID,
  });
  const { picker } = messages.sharepoint;
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: picker.menuItem }),
  );
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: picker.myOneDrive }),
  );
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: DRIVE.name }),
  );
  fireEvent.click(
    await screen.findByRole("checkbox", { name: DRIVE_FILE.name }),
  );

  fireEvent.click(screen.getByText(FILTER_OUT_FOLDER));
  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.import }),
  );
  await waitFor(() => expect(additions).toHaveLength(1));
  expect(additions[0]).toMatchObject({ parentId: FOLDER_ID });
});

test("a document dialog keeps the folder it opened in, and takes the one shown when it opens again", async () => {
  const { creates } = await mount({
    sharepoint: "absent",
    toolbarMode: "menu",
    openFolderId: FOLDER_ID,
  });
  const openDialog = async () => {
    await pressWhenEnabled(() =>
      screen.getByRole("button", { name: messages.common.add }),
    );
    await pressWhenEnabled(() =>
      screen.getByRole("menuitem", { name: messages.styleSets.newDocument }),
    );
  };
  const create = async () =>
    await pressWhenEnabled(() =>
      screen.getByRole("button", { name: messages.styleSets.create }),
    );
  await openDialog();
  fireEvent.click(screen.getByText(FILTER_OUT_FOLDER));
  await create();
  await waitFor(() => expect(creates).toHaveLength(1));
  expect(creates[0]?.body).toMatchObject({ parentId: FOLDER_ID });

  await pressWhenEnabled(() =>
    screen.getByRole("button", { name: messages.common.cancel }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  await openDialog();
  await create();
  await waitFor(() => expect(creates).toHaveLength(2));
  expect(creates[1]?.body).toMatchObject({ parentId: null });
});
