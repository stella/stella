import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  type SharepointSyncConflictDecision,
} from "@stll/api-contract/sharepoint";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { SharepointConflictDialog, SharepointEditorNotice } =
  await import("./sharepoint-conflict-dialog");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "entity-letter";
const CONFLICT_ID = "conflict-1";
const KEPT_ID = "entity-letter-copy";
const KEPT_FILE_NAME = "Engagement letter.docx";

const conflict = (
  overrides: Partial<{
    reason: string;
    remoteVersionId: string | null;
    filePropertyId: string | null;
    decisions: SharepointSyncConflictDecision[];
  }> = {},
) => ({
  id: CONFLICT_ID,
  reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
  status: "open",
  resolution: null,
  localVersionId: "version-refused",
  remoteVersionId: "version-sharepoint",
  filePropertyId: "property-file",
  userId: "user",
  createdAt: "2026-12-01T09:00:00Z",
  decisions: Object.values(SHAREPOINT_SYNC_CONFLICT_DECISION),
  ...overrides,
});

type Recorded = { pathname: string; body: unknown };

const mount = ({
  open = conflict(),
  resolveRefusal = null,
  resolveResult = SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
  copyRefusal = null,
  writeGrant = true,
}: {
  open?: ReturnType<typeof conflict> | null;
  resolveRefusal?: { status: number; code: string } | null;
  resolveResult?: (typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT)[keyof typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT];
  copyRefusal?: { status: number; code: string } | null;
  /** Whether the member's Microsoft grant writes files. */
  writeGrant?: boolean;
}) => {
  const writes: Recorded[] = [];
  const openChanges: boolean[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: writeGrant
              ? ["files.read", "files.readwrite"]
              : ["files.read"],
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
        });
      }
      if (
        request.method === "GET" &&
        pathname.endsWith(`/sharepoint/conflicts/${WORKSPACE_ID}/${ENTITY_ID}`)
      ) {
        return Response.json({ conflicts: open === null ? [] : [open] });
      }
      if (request.method === "POST") {
        const body: unknown = await request.json();
        writes.push({ pathname, body });
        if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${KEPT_ID}`)) {
          return copyRefusal === null
            ? Response.json({ link: { entityId: KEPT_ID } })
            : Response.json(
                { code: copyRefusal.code, message: "Refused" },
                { status: copyRefusal.status },
              );
        }
        if (pathname.endsWith("/compare")) {
          return Response.json({
            results: [
              {
                status: "created",
                baseVersionId: "version-sharepoint",
                targetVersionId: "version-refused",
                redlineVersionId: "version-redline",
                file: { versionNumber: 7 },
                changes: [],
              },
            ],
          });
        }
        if (pathname.endsWith(`/${CONFLICT_ID}/resolve`)) {
          if (resolveRefusal !== null) {
            return Response.json(
              { code: resolveRefusal.code, message: "Refused" },
              { status: resolveRefusal.status },
            );
          }
          const keptBoth =
            typeof body === "object" &&
            body !== null &&
            "resolution" in body &&
            body.resolution === SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth;
          return Response.json({
            result: resolveResult,
            conflict: { ...open, status: "resolved", decisions: [] },
            keptDocument: keptBoth
              ? { entityId: KEPT_ID, fileName: KEPT_FILE_NAME }
              : null,
          });
        }
      }
      return Response.json(
        { message: `Unexpected request: ${request.method} ${pathname}` },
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
              <SharepointConflictDialog
                entityId={ENTITY_ID}
                onOpenChange={(next) => {
                  openChanges.push(next);
                }}
                open
                workspaceId={WORKSPACE_ID}
              />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { writes, openChanges };
};

const copy = messages.sharepoint.conflict;

test("keeping both records the decision and closes the dialog", async () => {
  const server = mount({});

  expect(await screen.findByText(copy.changed)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: copy.keepBoth }));

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.writes).toEqual([
    {
      pathname: RESOLVE_PATH,
      body: { resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth },
    },
  ]);
});

/** A member clicks the label; the box answers once React flushed. */
const tickCopyBeside = async () => {
  const box = await screen.findByRole("checkbox", {
    name: copy.saveCopyBeside,
  });
  await act(async () => {
    fireEvent.click(box.closest("label") ?? box);
    await Promise.resolve();
  });
  expect(box.getAttribute("aria-checked")).toBe("true");
};

const RESOLVE_PATH = `/v1/sharepoint/conflicts/${WORKSPACE_ID}/${ENTITY_ID}/${CONFLICT_ID}/resolve`;
const COPY_LINK_PATH = `/v1/sharepoint/links/${WORKSPACE_ID}/${KEPT_ID}`;

test("keeping both can also save the copy beside the original file", async () => {
  const server = mount({});

  await tickCopyBeside();
  fireEvent.click(screen.getByRole("button", { name: copy.keepBoth }));

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.writes).toEqual([
    {
      pathname: RESOLVE_PATH,
      body: { resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth },
    },
    {
      pathname: COPY_LINK_PATH,
      body: {
        destination: {
          type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
          entityId: ENTITY_ID,
        },
        fileName: "Engagement letter (2).docx",
      },
    },
  ]);
});

test("a copy SharePoint refuses leaves the decision recorded", async () => {
  const server = mount({
    copyRefusal: { status: 409, code: SHAREPOINT_REFUSAL_CODE.nameTaken },
  });

  await tickCopyBeside();
  fireEvent.click(screen.getByRole("button", { name: copy.keepBoth }));

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.writes.map(({ pathname }) => pathname)).toEqual([
    RESOLVE_PATH,
    COPY_LINK_PATH,
  ]);
});

test("without the file write grant, keeping both offers no SharePoint copy", async () => {
  mount({ writeGrant: false });

  expect(
    await screen.findByRole("button", { name: copy.keepBoth }),
  ).toBeDefined();
  expect(
    screen.queryByRole("checkbox", { name: copy.saveCopyBeside }),
  ).toBeNull();
});

test("comparing saves SharePoint's version against the refused one before deciding", async () => {
  const server = mount({});

  fireEvent.click(
    await screen.findByRole("button", { name: messages.fileDetail.compare }),
  );

  await waitFor(() => expect(server.openChanges).toEqual([false]));
  expect(server.writes.map(({ pathname }) => pathname)).toEqual([
    `/v1/documents/${WORKSPACE_ID}/document/${ENTITY_ID}/compare`,
    `/v1/sharepoint/conflicts/${WORKSPACE_ID}/${ENTITY_ID}/${CONFLICT_ID}/resolve`,
  ]);
  expect(server.writes.at(0)?.body).toMatchObject({
    filePropertyId: "property-file",
    selection: {
      type: "versions",
      baseVersionId: "version-sharepoint",
      targetVersionIds: ["version-refused"],
    },
    output: { type: "version" },
  });
  expect(server.writes.at(1)?.body).toEqual({
    resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.compared,
  });
});

test("offers only the decisions the API takes now", async () => {
  mount({
    open: conflict({
      decisions: [
        SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
        SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
      ],
    }),
  });

  expect(
    await screen.findByRole("button", { name: copy.dismiss }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.fileDetail.compare }),
  ).toBeNull();
});

test("a locked file offers what needs no comparison", async () => {
  mount({
    open: conflict({
      reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked,
      remoteVersionId: null,
      filePropertyId: null,
      decisions: [
        SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
        SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
      ],
    }),
  });

  expect(await screen.findByText(copy.locked)).toBeDefined();
  expect(screen.getByRole("button", { name: copy.keepBoth })).toBeDefined();
  expect(screen.getByRole("button", { name: copy.dismiss })).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.fileDetail.compare }),
  ).toBeNull();
});

test("a decision another member took first is not reported as this one", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount({
      resolveResult: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved,
    });

    fireEvent.click(await screen.findByRole("button", { name: copy.keepBoth }));

    await waitFor(() => expect(server.openChanges).toEqual([false]));
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "info", title: copy.nothingOpen },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("a refused decision keeps the dialog open", async () => {
  const server = mount({
    resolveRefusal: {
      status: 409,
      code: SHAREPOINT_REFUSAL_CODE.conflictVersionDeleted,
    },
  });

  fireEvent.click(await screen.findByRole("button", { name: copy.dismiss }));

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.openChanges).toEqual([]);
  expect(screen.getByRole("button", { name: copy.dismiss })).toBeDefined();
});

test("a conflict settled elsewhere leaves nothing to decide", async () => {
  mount({ open: null });

  expect(await screen.findByText(copy.nothingOpen)).toBeDefined();
});

const EDITOR_ENTITY_ID = "019a0000-0000-7000-8000-000000000003";

const mountEditorNotice = (status: string) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.Read.All",
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
        });
      }
      if (
        pathname.endsWith(
          `/sharepoint/links/${WORKSPACE_ID}/${EDITOR_ENTITY_ID}`,
        )
      ) {
        return Response.json({
          link: {
            entityId: EDITOR_ENTITY_ID,
            driveId: "b!engagementLetters",
            itemId: "01LETTER",
            webUrl: "https://contoso.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: "user",
            status,
            seenAt: "2026-12-01T09:00:00Z",
            observedAt: "2026-12-07T09:00:00Z",
            failureCode: null,
          },
        });
      }
      if (
        pathname.endsWith(
          `/sharepoint/conflicts/${WORKSPACE_ID}/${EDITOR_ENTITY_ID}`,
        )
      ) {
        return Response.json({ conflicts: [] });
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
  queryClient.setQueryData(roleOptions.queryKey, "member");
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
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
            <TooltipProvider>
              <SharepointEditorNotice
                conflictPrompt={{ open: false, onOpenChange: () => {} }}
                entityId={EDITOR_ENTITY_ID}
                workspaceId={WORKSPACE_ID}
              />
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test("a linked file changed in SharePoint is announced while no conflict is open", async () => {
  mountEditorNotice(SHAREPOINT_FILE_LINK_STATUS.remoteAhead);

  expect(await screen.findByText(copy.changedInSharepoint)).toBeDefined();
  expect(screen.queryByText(copy.notice)).toBeNull();
});
