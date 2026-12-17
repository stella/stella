import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SharepointImportDialog } = await import("./sharepoint-import-dialog");
const { SHAREPOINT_LINK_READ, sharepointKeys, sharepointLinkOptions } =
  await import("./sharepoint-queries");

// Unmounting inside act lets the tooltip popups opened by the clicks settle.
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DRIVE = { id: "b!onedrive", name: "OneDrive", driveType: "business" };
const PARENT_ID = "0b6f2a4e-6a43-4a43-9a8e-0c1d2e3f4a5b";

const file = (id: string, name: string) => ({
  id,
  driveId: DRIVE.id,
  name,
  kind: SHAREPOINT_ITEM_KIND.file,
  size: 2048,
  mimeType: "application/pdf",
  lastModifiedAt: "2026-10-01T09:00:00Z",
  webUrl: null,
  eTag: null,
});

const ROOT_ITEMS = [
  {
    ...file("01PLEADINGS", "Pleadings"),
    kind: SHAREPOINT_ITEM_KIND.folder,
    size: null,
    mimeType: null,
  },
  file("01CLAIM", "Statement of claim.pdf"),
  file("01REPLY", "Reply.pdf"),
  {
    ...file("01NOTEBOOK", "Hearing notes"),
    kind: SHAREPOINT_ITEM_KIND.other,
    mimeType: null,
  },
];

type Connection =
  { status: "connected" | "reconnect_required" } | null | "unreadable";

const READER = {
  userId: "colleague",
  name: "Ada Colleague",
  email: "ada@example.test",
  image: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const mount = ({
  connection,
  importRounds = "single",
  sync = SHAREPOINT_SYNC_AVAILABILITY.unavailable,
  enabledCapabilities = ["files.read"],
  accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
}: {
  connection: Connection;
  importRounds?: "single" | "defer-then-fail";
  sync?: SharepointSyncAvailability;
  /** What the organization lets members grant; saving is `files.readwrite`. */
  enabledCapabilities?: Microsoft365Capability[];
  /** Under warn, an import without the confirmation is refused. */
  accessPolicy?: SharepointAccessPolicy;
}) => {
  const imports: unknown[] = [];
  const closes: boolean[] = [];
  const childrenRequests: string[] = [];
  let connectionReads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        connectionReads += 1;
        if (connection === "unreadable") {
          return Response.json(
            { code: "internal_server_error", message: "Database unavailable" },
            { status: 500 },
          );
        }
        return Response.json({
          connection:
            connection === null
              ? null
              : {
                  id: "connection",
                  status: connection.status,
                  scope: "Files.Read.All",
                  accountLabel: "lawyer@example.test",
                  expiresAt: null,
                  lastUsedAt: null,
                  createdAt: "2026-10-01T09:00:00Z",
                },
          enabledCapabilities,
          sync,
          accessPolicy,
        });
      }
      if (pathname.endsWith("/sharepoint/readers/matter-fixture")) {
        return Response.json({
          policy: accessPolicy,
          visibility: "all_members",
          readers: [READER],
        });
      }
      if (pathname.endsWith("/sharepoint/sites")) {
        return Response.json({ items: [], nextCursor: null });
      }
      if (pathname.endsWith("/sharepoint/drives")) {
        return Response.json({ items: [DRIVE], nextCursor: null, limit: 100 });
      }
      if (
        pathname.includes("/sharepoint/drives/") &&
        pathname.endsWith("/children")
      ) {
        childrenRequests.push(pathname);
        return Response.json({
          items: pathname.includes("/items/root/") ? ROOT_ITEMS : [],
          nextCursor: null,
          limit: 100,
        });
      }
      if (
        request.method === "POST" &&
        pathname.includes("/sharepoint/imports/")
      ) {
        const body = await request.json();
        imports.push(body);
        if (
          accessPolicy === SHAREPOINT_ACCESS_POLICY.warn &&
          !(isRecord(body) && body["confirmAccessWarning"] === true)
        ) {
          return Response.json(
            {
              code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
              message: "Confirm who will be able to read these files",
            },
            { status: 409 },
          );
        }
        if (importRounds === "defer-then-fail") {
          // The first round stores one file and defers the other; the
          // second round, which re-sends the deferred file, fails.
          return imports.length === 1
            ? Response.json({
                results: [
                  {
                    driveId: DRIVE.id,
                    itemId: "01CLAIM",
                    status: "created",
                    entityId: "entity-1",
                    name: "Statement of claim.pdf",
                    versionNumber: 1,
                  },
                  { driveId: DRIVE.id, itemId: "01REPLY", status: "deferred" },
                ],
              })
            : Response.json(
                { code: "internal_server_error", message: "Upstream failed" },
                { status: 502 },
              );
        }
        return Response.json({
          results: [
            {
              driveId: DRIVE.id,
              itemId: "01CLAIM",
              status: "created",
              entityId: "entity-1",
              name: "Statement of claim.pdf",
              versionNumber: 1,
            },
            {
              driveId: DRIVE.id,
              itemId: "01REPLY",
              status: "failed",
              code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
              message: "The file is larger than a stella document may be",
            },
          ],
        });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "organization-fixture",
                email: "lawyer@example.test",
                id: "user",
                image: null,
                name: "Lawyer",
                preferredName: null,
                timezoneId: "Europe/Prague",
                wordEditShortcut: null,
              }}
            >
              <SharepointImportDialog
                onOpenChange={(next) => {
                  closes.push(next);
                }}
                open
                parentId={PARENT_ID}
                workspaceId="matter-fixture"
              />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return {
    imports,
    closes,
    childrenRequests,
    connectionReads: () => connectionReads,
    queryClient,
  };
};

const picker = messages.sharepoint.picker;

test("browses OneDrive, imports picked files into the open folder and lists each outcome", async () => {
  const server = mount({ connection: { status: "connected" } });
  // An open inspector may hold the imported document's link read.
  const linkKey = sharepointLinkOptions({
    workspaceId: "matter-fixture",
    entityId: "entity-1",
  }).queryKey;
  server.queryClient.setQueryData(linkKey, {
    type: SHAREPOINT_LINK_READ.notLinked,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  const claim = await screen.findByRole("checkbox", {
    name: "Statement of claim.pdf",
  });

  // A notebook is listed but cannot be picked; a folder opens instead.
  expect(screen.queryByRole("checkbox", { name: "Hearing notes" })).toBeNull();
  expect(screen.getByText(picker.notImportable)).toBeDefined();
  expect(screen.getByRole("button", { name: "Pleadings" })).toBeDefined();

  fireEvent.click(claim);
  fireEvent.click(screen.getByRole("checkbox", { name: "Reply.pdf" }));
  const importButton = screen.getByRole("button", {
    name: messages.common.import,
  });
  fireEvent.click(importButton);

  await waitFor(() => expect(server.imports).toHaveLength(1));
  expect(server.imports.at(0)).toEqual({
    items: [
      { driveId: DRIVE.id, itemId: "01CLAIM" },
      { driveId: DRIVE.id, itemId: "01REPLY" },
    ],
    parentId: PARENT_ID,
    mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
  });
  // Keeping files up to date is off in this deployment: nothing offers it.
  expect(
    screen.queryByRole("checkbox", {
      name: messages.sharepoint.sync.keepUpToDate,
    }),
  ).toBeNull();
  const results = await screen.findByText(
    messages.errors.apiCodes.sharepointFileTooLarge,
  );
  const failedRow = results.closest("li");
  expect(failedRow).not.toBeNull();
  expect(
    within(failedRow ?? document.body).getByText(messages.common.failed),
  ).toBeDefined();
  expect(screen.getByText(messages.sharepoint.import.created)).toBeDefined();
  await waitFor(() =>
    expect(server.queryClient.getQueryState(linkKey)?.isInvalidated).toBe(true),
  );
});

test("a later round that fails keeps the stored file and marks the rest unconfirmed", async () => {
  const server = mount({
    connection: { status: "connected" },
    importRounds: "defer-then-fail",
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Statement of claim.pdf" }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Reply.pdf" }));
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  const unconfirmed = await screen.findByText(
    messages.sharepoint.import.unconfirmedReason,
  );
  expect(server.imports).toEqual([
    {
      items: [
        { driveId: DRIVE.id, itemId: "01CLAIM" },
        { driveId: DRIVE.id, itemId: "01REPLY" },
      ],
      parentId: PARENT_ID,
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
    },
    {
      items: [{ driveId: DRIVE.id, itemId: "01REPLY" }],
      parentId: PARENT_ID,
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
    },
  ]);
  // The header counts the unconfirmed file as unconfirmed, not as failed.
  expect(
    screen.getByText("1 file was not confirmed; import it again."),
  ).toBeDefined();
  expect(screen.queryByText(/could not be imported/u)).toBeNull();
  const unconfirmedRow = unconfirmed.closest("li") ?? document.body;
  expect(within(unconfirmedRow).getByText("Reply.pdf")).toBeDefined();
  expect(
    within(unconfirmedRow).getByText(messages.sharepoint.import.unconfirmed),
  ).toBeDefined();
  const storedRow =
    screen.getByText(messages.sharepoint.import.created).closest("li") ??
    document.body;
  expect(within(storedRow).getByText("Statement of claim.pdf")).toBeDefined();
});

test("picked files can be kept up to date, beside what that lets stella read", async () => {
  const server = mount({
    connection: { status: "connected" },
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Statement of claim.pdf" }),
  );
  expect(screen.getByText(messages.sharepoint.sync.consent)).toBeDefined();
  const keep = screen.getByRole("checkbox", {
    name: messages.sharepoint.sync.keepUpToDate,
  });
  // A member clicks the label; the box answers once React flushed.
  await act(async () => {
    fireEvent.click(keep.closest("label") ?? keep);
    await Promise.resolve();
  });
  expect(keep.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  await waitFor(() => expect(server.imports).toHaveLength(1));
  expect(server.imports.at(0)).toEqual({
    items: [{ driveId: DRIVE.id, itemId: "01CLAIM" }],
    parentId: PARENT_ID,
    mode: SHAREPOINT_FILE_LINK_MODE.synced,
  });
});

test("where the organization allows saving, picked files are kept up to date unless the member unticks it", async () => {
  const server = mount({
    connection: { status: "connected" },
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
    enabledCapabilities: ["files.read", "files.readwrite"],
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Statement of claim.pdf" }),
  );
  const keep = screen.getByRole("checkbox", {
    name: messages.sharepoint.sync.keepUpToDate,
  });
  expect(keep.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(keep.closest("label") ?? keep);
    await Promise.resolve();
  });
  expect(keep.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  await waitFor(() => expect(server.imports).toHaveLength(1));
  expect(server.imports.at(0)).toMatchObject({
    mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
  });
});

test("the ticked default is no change: an untouched dialog closes at once", async () => {
  const server = mount({
    connection: { status: "connected" },
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
    enabledCapabilities: ["files.read", "files.readwrite"],
  });

  await screen.findByRole("button", { name: picker.myOneDrive });
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));

  await waitFor(() => expect(server.closes).toEqual([false]));
});

test("a policy refresh leaves an untouched picker clean", async () => {
  const enabledCapabilities: Microsoft365Capability[] = ["files.read"];
  const server = mount({
    connection: { status: "connected" },
    sync: SHAREPOINT_SYNC_AVAILABILITY.available,
    enabledCapabilities,
  });
  await screen.findByRole("button", { name: picker.myOneDrive });
  const queryKey = sharepointKeys.connection({
    organizationId: "organization-fixture",
    userId: "user",
  });
  enabledCapabilities.push("files.readwrite");
  await act(async () => {
    await server.queryClient.refetchQueries(
      {
        queryKey,
        exact: true,
      },
      { throwOnError: true },
    );
  });
  expect(server.queryClient.getQueryData(queryKey)).toMatchObject({
    enabledCapabilities: ["files.read", "files.readwrite"],
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));
  await waitFor(() => expect(server.closes).toEqual([false]));
});

test("the breadcrumb returns from a folder to its drive's top level", async () => {
  const server = mount({ connection: { status: "connected" } });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(await screen.findByRole("button", { name: "Pleadings" }));
  await screen.findByText(picker.emptyFolder);

  const breadcrumb = screen.getByRole("navigation");
  // The crumb element carries aria-current; its label renders inside it.
  const current = within(breadcrumb)
    .getByText("Pleadings")
    .closest("[aria-current]");
  expect(current?.getAttribute("aria-current")).toBe("page");
  expect(current?.closest("[data-slot='breadcrumb-page']")).toBe(current);
  fireEvent.click(within(breadcrumb).getByRole("button", { name: DRIVE.name }));

  await screen.findByRole("checkbox", { name: "Statement of claim.pdf" });
  expect(
    server.childrenRequests.map((path) => path.slice(path.indexOf("/items/"))),
  ).toEqual(["/items/root/children", "/items/01PLEADINGS/children"]);
});

test("a member who has not connected is offered the connect action instead of the picker", async () => {
  mount({ connection: null });

  expect(await screen.findByText(picker.notConnected)).toBeDefined();
  expect(
    screen.getByRole("button", { name: messages.common.connect }),
  ).toBeDefined();
  expect(screen.queryByRole("button", { name: picker.myOneDrive })).toBeNull();
});

test("an expired Microsoft sign-in offers reconnect", async () => {
  mount({ connection: { status: "reconnect_required" } });

  expect(await screen.findByText(picker.reconnectRequired)).toBeDefined();
  expect(
    screen.getByRole("button", { name: messages.common.reconnect }),
  ).toBeDefined();
});

test("a connection status that cannot be read says so and offers a retry", async () => {
  const server = mount({ connection: "unreadable" });

  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(screen.getByText(messages.common.somethingWentWrong)).toBeDefined();
  expect(screen.queryByText(picker.notConnected)).toBeNull();
  expect(screen.queryByRole("button", { name: picker.myOneDrive })).toBeNull();

  fireEvent.click(retry);
  await waitFor(() => expect(server.connectionReads()).toBe(2));
});

test("asks who will read the files when the organization does, and imports once confirmed", async () => {
  const server = mount({
    connection: { status: "connected" },
    accessPolicy: SHAREPOINT_ACCESS_POLICY.warn,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Statement of claim.pdf" }),
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  const warning = await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  expect(
    await within(warning).findByText(
      messages.sharepoint.accessWarning.audience.allMembers,
    ),
  ).toBeDefined();
  expect(within(warning).getByText(READER.name)).toBeDefined();
  expect(server.imports).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  await waitFor(() => expect(server.imports).toHaveLength(2));
  expect(server.imports.at(1)).toMatchObject({
    items: [{ driveId: DRIVE.id, itemId: "01CLAIM" }],
    confirmAccessWarning: true,
  });
});

test("going back from the question imports nothing", async () => {
  const server = mount({
    connection: { status: "connected" },
    accessPolicy: SHAREPOINT_ACCESS_POLICY.warn,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: picker.myOneDrive }),
  );
  fireEvent.click(await screen.findByRole("button", { name: DRIVE.name }));
  fireEvent.click(
    await screen.findByRole("checkbox", { name: "Statement of claim.pdf" }),
  );
  fireEvent.click(screen.getByRole("button", { name: messages.common.import }));

  await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.back }));

  // Back at the picker, the pick kept.
  const claim = await screen.findByRole("checkbox", {
    name: "Statement of claim.pdf",
  });
  expect(claim.getAttribute("aria-checked")).toBe("true");
  expect(server.imports).toHaveLength(1);
});
