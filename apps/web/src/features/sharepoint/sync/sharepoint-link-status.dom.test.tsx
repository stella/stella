import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_LINK_PUSH_RESULT,
  SHAREPOINT_LINK_SYNC_RESULT,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import { sharepointWriteRunServer } from "./sharepoint-write-run.test-support";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { roleOptions } = await import("@/lib/auth-queries");
const { Menu, MenuTrigger, MenuPopup } = await import("@stll/ui/menu");
const { SharepointSaveMenuItem } = await import("../sharepoint-menu-item");
const { SharepointLinkStatus } = await import("./sharepoint-link-status");
const { SharepointSaveDialogHost } = await import("./sharepoint-save-dialog");
const { holdSharepointSave } = await import("./sharepoint-save-underway");
const { usePdfPublication, usePendingPdf } =
  await import("@/lib/pdf/page-editor/publish-pending-pdf");
const { stellaToast } = await import("@stll/ui/toast");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const VIEWER = "user";
const MEMBER = "member";
const WEB_URL = "https://contoso.sharepoint.com/Engagement%20letter.docx";
const FILE_NAME = "Engagement letter.docx";
const CURRENT_VERSION = "version-current";
const UPLOADED_VERSION = "version-uploaded";

const linkOf = (
  syncUserId: string,
  syncedVersionId: string | null = CURRENT_VERSION,
) => ({
  entityId: ENTITY_ID,
  driveId: "b!engagementLetters",
  itemId: "01LETTER",
  webUrl: WEB_URL,
  mode: SHAREPOINT_FILE_LINK_MODE.synced,
  syncUserId,
  status: SHAREPOINT_FILE_LINK_STATUS.inSync,
  seenAt: "2026-12-01T09:00:00Z",
  observedAt: "2026-12-07T09:00:00Z",
  failureCode: null,
  lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
  syncedVersionId,
});

type Stored =
  | ReturnType<typeof linkOf>
  | (Omit<ReturnType<typeof linkOf>, "mode" | "syncUserId"> & {
      mode: typeof SHAREPOINT_FILE_LINK_MODE.snapshot;
      syncUserId: null;
    })
  | "not-linked";

/** A document imported once, which nothing keeps up to date. */
const snapshotLink = () => ({
  ...linkOf(VIEWER),
  mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
  syncUserId: null,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const mount = (
  stored: Stored,
  {
    currentFileName = FILE_NAME,
    onSelect,
    accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
    granted = ["files.read", "files.readwrite"],
    enabledCapabilities = ["files.read", "files.readwrite"],
    pushResult = SHAREPOINT_LINK_PUSH_RESULT.pushed,
    role = "member",
    currentVersionId = CURRENT_VERSION,
    conflicts = [],
  }: {
    currentFileName?: string | null;
    onSelect?: () => void;
    /** The current version, as the version history reads it. */
    currentVersionId?: string | null;
    /** Refused versions waiting for a decision. */
    conflicts?: unknown[];
    accessPolicy?: SharepointAccessPolicy;
    /** The viewer's own Microsoft grant. */
    granted?: Microsoft365Capability[];
    enabledCapabilities?: Microsoft365Capability[];
    pushResult?: (typeof SHAREPOINT_LINK_PUSH_RESULT)[keyof typeof SHAREPOINT_LINK_PUSH_RESULT];
    /** An external user may read the document but not edit it. */
    role?: "member" | "external";
  } = {},
) => {
  const writes: { method: string; path: string; body: unknown }[] = [];
  let current = stored;
  let linkReads = 0;
  const writeRuns = sharepointWriteRunServer();
  // A link read waits while a test holds it, as a slow network would.
  let linkGate: Promise<undefined> | null = null;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      const ended = writeRuns.read(pathname);
      if (ended !== null) {
        return ended;
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: granted,
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities,
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy,
        });
      }
      if (pathname.endsWith(`/sharepoint/readers/${WORKSPACE_ID}`)) {
        return Response.json({
          policy: accessPolicy,
          visibility: "admins_and_assigned",
          readers: [
            {
              userId: MEMBER,
              name: "Ada Okafor",
              email: "ada@example.test",
              image: null,
            },
          ],
        });
      }
      if (pathname.endsWith(`/workspaces/${WORKSPACE_ID}/members`)) {
        return Response.json([
          {
            userId: MEMBER,
            user: {
              name: "Ada Okafor",
              email: "ada@example.test",
              image: null,
            },
          },
        ]);
      }
      if (
        pathname.endsWith(`/sharepoint/conflicts/${WORKSPACE_ID}/${ENTITY_ID}`)
      ) {
        return Response.json({ conflicts });
      }
      if (pathname.includes(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        if (request.method === "GET") {
          linkReads += 1;
          await linkGate;
          return Response.json({
            link: current === "not-linked" ? null : current,
          });
        }
        const body =
          request.method === "PATCH" || pathname.endsWith("/push")
            ? await request.json()
            : null;
        writes.push({ method: request.method, path: pathname, body });
        if (
          accessPolicy === SHAREPOINT_ACCESS_POLICY.warn &&
          current !== "not-linked" &&
          current.mode === SHAREPOINT_FILE_LINK_MODE.snapshot &&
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
        if (pathname.endsWith("/push")) {
          if (pushResult !== SHAREPOINT_LINK_PUSH_RESULT.superseded) {
            current = linkOf(VIEWER, currentVersionId);
          }
          return writeRuns.start({
            status: "completed",
            outcome: pushResult,
            link: current,
          });
        }
        current = linkOf(VIEWER);
        return pathname.endsWith("/sync")
          ? Response.json({
              result: SHAREPOINT_LINK_SYNC_RESULT.inSync,
              versionNumber: null,
              link: current,
            })
          : Response.json({ link: current });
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
  queryClient.setQueryData(sessionOptions.queryKey, {
    user: { ...MEMBER_SESSION.user, id: VIEWER },
    session: {
      ...MEMBER_SESSION.session,
      userId: VIEWER,
      activeOrganizationId: "organization-fixture",
    },
  });
  queryClient.setQueryData(roleOptions.queryKey, role);
  const tree = (shownVersionId: string | null) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization-fixture",
              email: "lawyer@example.test",
              id: VIEWER,
              image: null,
              name: "Lawyer",
              preferredName: null,
              timezoneId: "Europe/Prague",
              wordEditShortcut: null,
            }}
          >
            {onSelect ? (
              <Menu>
                <MenuTrigger>{messages.common.actions}</MenuTrigger>
                <MenuPopup>
                  <SharepointSaveMenuItem
                    workspaceId={WORKSPACE_ID}
                    entityId={ENTITY_ID}
                    currentFileName={FILE_NAME}
                    onSelect={onSelect}
                  />
                </MenuPopup>
              </Menu>
            ) : (
              <SharepointSaveDialogHost>
                <SharepointLinkStatus
                  currentFileName={currentFileName}
                  currentVersionId={shownVersionId}
                  entityId={ENTITY_ID}
                  workspaceId={WORKSPACE_ID}
                />
              </SharepointSaveDialogHost>
            )}
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree(currentVersionId));
  return {
    view,
    writes,
    linkReads: () => linkReads,
    queryClient,
    /** Shows another current version, as the version history would. */
    showVersion: (versionId: string) => view.rerender(tree(versionId)),
    /** Makes SharePoint's file hold another version. */
    syncTo: (versionId: string) => {
      if (current === "not-linked") {
        throw new Error("The document has no link");
      }
      current = { ...current, syncedVersionId: versionId };
    },
    holdLinkReads: () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      linkGate = promise;
      return () => {
        linkGate = null;
        resolve(undefined);
      };
    },
  };
};

const link = messages.sharepoint.link;

test("a document the viewer keeps up to date says so and checks for changes on request", async () => {
  const server = mount(linkOf(VIEWER));

  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(
    screen.getByRole("link", { name: link.open }).getAttribute("href"),
  ).toBe(WEB_URL);
  // The viewer already keeps it: nothing asks them to agree again.
  expect(screen.queryByText(messages.sharepoint.sync.consent)).toBeNull();

  fireEvent.click(await screen.findByRole("button", { name: link.checkNow }));

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    method: "POST",
    path: expect.stringMatching(/\/sync$/u),
  });
});

test("another member's link names them and can be taken over, beside what that lets stella read", async () => {
  const server = mount(linkOf(MEMBER));

  expect(
    await screen.findByText("Ada Okafor keeps this document up to date."),
  ).toBeDefined();
  expect(screen.getByText(messages.sharepoint.sync.consent)).toBeDefined();

  fireEvent.click(await screen.findByRole("button", { name: link.takeOver }));

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)).toMatchObject({
    method: "PATCH",
    body: {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      keptBy: SHAREPOINT_LINK_KEEPER.caller,
    },
  });
  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
});

test("the row menu reads the link only when opened and offers the unlinked file", async () => {
  let selected = false;
  const server = mount("not-linked", {
    onSelect: () => {
      selected = true;
    },
  });
  expect(server.linkReads()).toBe(0);
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: messages.sharepoint.save.title,
    }),
  );
  expect(server.linkReads()).toBe(1);
  expect(selected).toBe(true);
});

test("the row menu omits Save to SharePoint for an existing link", async () => {
  const server = mount(linkOf(VIEWER), { onSelect: () => {} });
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.actions }),
  );
  await waitFor(() => expect(server.linkReads()).toBe(1));
  await waitFor(() => expect(server.queryClient.isFetching()).toBe(0));
  expect(
    screen.queryByRole("menuitem", { name: messages.sharepoint.save.title }),
  ).toBeNull();
});

test("a published document without a link offers to save it to SharePoint", async () => {
  mount("not-linked");

  fireEvent.click(
    await screen.findByRole("button", { name: messages.sharepoint.save.title }),
  );

  expect(
    await screen.findByRole("dialog", { name: messages.sharepoint.save.title }),
  ).toBeDefined();
});

test("a document without a link or a published version shows nothing", async () => {
  const server = mount("not-linked", { currentFileName: null });

  await waitFor(() => expect(server.linkReads()).toBe(1));
  expect(server.view.container.textContent).toBe("");
});

test("keeping a document up to date asks who will read it when the organization does", async () => {
  const server = mount(snapshotLink(), {
    accessPolicy: SHAREPOINT_ACCESS_POLICY.warn,
  });

  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.sharepoint.sync.keepUpToDate,
    }),
  );

  const warning = await screen.findByRole("alertdialog", {
    name: messages.sharepoint.accessWarning.title,
  });
  expect(await within(warning).findByText("Ada Okafor")).toBeDefined();
  // The refusal is the question, not a failure.
  expect(screen.queryByText(messages.errors.actionFailed)).toBeNull();

  fireEvent.click(
    within(warning).getByRole("button", {
      name: messages.sharepoint.sync.keepUpToDate,
    }),
  );

  await waitFor(() => expect(server.writes).toHaveLength(2));
  expect(server.writes.at(1)).toMatchObject({
    method: "PATCH",
    body: {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      confirmAccessWarning: true,
    },
  });
  expect(await screen.findByText(link.keeping.viewer)).toBeDefined();
});

// A current version SharePoint's file does not hold.
const notInSharepoint = link.status.notInSharepoint;

test("a version uploaded here says it is not in SharePoint yet, and sends it on request", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount(linkOf(VIEWER), {
      currentVersionId: UPLOADED_VERSION,
    });

    expect(await screen.findByText(notInSharepoint)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: link.send }));

    await waitFor(() => expect(toasts.mock.calls).toHaveLength(1));
    expect(await screen.findByText(link.status.inSync)).toBeDefined();
    expect(server.writes).toEqual([
      {
        method: "POST",
        path: `/v1/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}/push`,
        body: { versionId: UPLOADED_VERSION },
      },
    ]);
    expect(screen.queryByRole("button", { name: link.send })).toBeNull();
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "success", title: link.sent },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("Send current version uses the PDF published for this request", async () => {
  const source = {
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
    propertyId: "property",
    fileName: "Lease.pdf",
    versionId: UPLOADED_VERSION,
    fieldId: "uploaded-field",
  };
  const receipt = {
    fieldId: "published-field",
    versionId: "published-version",
  };
  const published: string[] = [];

  const server = mount(linkOf(VIEWER), {
    currentFileName: source.fileName,
    currentVersionId: source.versionId,
  });
  renderHook(
    () => {
      const publication = usePdfPublication({
        source,
        onSaved: (saved) => {
          published.push(saved.versionId);
        },
      });
      usePendingPdf({
        publication,
        dirty: true,
        savedFieldId: { current: source.fieldId },
        flush: async () => {
          publication.receive(await Promise.resolve(receipt));
          return true;
        },
      });
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={server.queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
  fireEvent.click(await screen.findByRole("button", { name: link.send }));
  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)?.body).toEqual({ versionId: receipt.versionId });
  expect(published).toEqual([receipt.versionId]);
});

test("a superseded send warns and leaves the unsent version available", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    mount(linkOf(VIEWER), {
      currentVersionId: UPLOADED_VERSION,
      pushResult: SHAREPOINT_LINK_PUSH_RESULT.superseded,
    });

    fireEvent.click(await screen.findByRole("button", { name: link.send }));

    await waitFor(() => expect(toasts.mock.calls).toHaveLength(1));
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "warning", title: messages.sharepoint.conflict.notSavedTitle },
    ]);
    expect(await screen.findByText(notInSharepoint)).toBeDefined();
    expect(screen.getByRole("button", { name: link.send })).toBeDefined();
  } finally {
    toasts.mockRestore();
  }
});

test("an earlier grant cannot offer send after the organization disables writes", async () => {
  mount(linkOf(VIEWER), {
    currentVersionId: UPLOADED_VERSION,
    enabledCapabilities: ["files.read"],
  });

  expect(await screen.findByText(notInSharepoint)).toBeDefined();
  expect(screen.queryByRole("button", { name: link.send })).toBeNull();
});

test("another member's link offers the send too", async () => {
  mount(linkOf(MEMBER), { currentVersionId: UPLOADED_VERSION });

  expect(await screen.findByText(notInSharepoint)).toBeDefined();
  expect(screen.getByRole("button", { name: link.send })).toBeDefined();
});

test("a viewer without the grant to write files sees the status without the send", async () => {
  mount(linkOf(VIEWER), {
    currentVersionId: UPLOADED_VERSION,
    granted: ["files.read"],
  });

  expect(await screen.findByText(notInSharepoint)).toBeDefined();
  expect(screen.queryByRole("button", { name: link.send })).toBeNull();
});

test("someone who cannot edit the document sees the status without the send", async () => {
  mount(linkOf(MEMBER), {
    currentVersionId: UPLOADED_VERSION,
    role: "external",
  });

  expect(await screen.findByText(notInSharepoint)).toBeDefined();
  expect(screen.queryByRole("button", { name: link.send })).toBeNull();
});

test("a refused version waiting for a decision speaks first", async () => {
  mount(linkOf(VIEWER), {
    currentVersionId: UPLOADED_VERSION,
    conflicts: [
      {
        id: "conflict",
        reason: "remote_changed",
        status: "open",
        resolution: null,
        localVersionId: "version-refused",
        remoteVersionId: CURRENT_VERSION,
        filePropertyId: "property-file",
        userId: VIEWER,
        createdAt: "2026-12-01T09:00:00Z",
        decisions: [],
      },
    ],
  });

  expect(
    await screen.findByText(messages.sharepoint.conflict.notice),
  ).toBeDefined();
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(screen.queryByText(notInSharepoint)).toBeNull();
});

test("a version this tab is still saving and sending does not read as missing", async () => {
  const server = mount(linkOf(VIEWER));
  expect(await screen.findByText(link.status.inSync)).toBeDefined();

  const release = holdSharepointSave(ENTITY_ID);
  act(() => server.showVersion(UPLOADED_VERSION));
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(screen.queryByText(notInSharepoint)).toBeNull();

  // The save ended without reaching SharePoint: now it says so.
  act(() => release());
  expect(await screen.findByText(notInSharepoint)).toBeDefined();
});

test("a pulled version shown before the link is read again does not read as missing", async () => {
  const server = mount(linkOf(VIEWER));
  expect(await screen.findByText(link.status.inSync)).toBeDefined();

  // A pull makes SharePoint's file the current version on both sides; the
  // version history lands first.
  server.syncTo(UPLOADED_VERSION);
  const release = server.holdLinkReads();
  await act(async () => {
    void server.queryClient.invalidateQueries();
  });
  await waitFor(() => expect(server.linkReads()).toBe(2));
  act(() => server.showVersion(UPLOADED_VERSION));
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(screen.queryByText(notInSharepoint)).toBeNull();

  await act(async () => release());
  await waitFor(() => expect(server.queryClient.isFetching()).toBe(0));
  expect(screen.getByText(link.status.inSync)).toBeDefined();
  expect(screen.queryByText(notInSharepoint)).toBeNull();
});
