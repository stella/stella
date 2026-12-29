import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  type SharepointSyncConflictDecision,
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
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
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
const {
  SharepointConflictDialog,
  SharepointConflictEntry,
  SharepointEditorNotice,
} = await import("./sharepoint-conflict-dialog");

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

const READER = {
  userId: "colleague",
  name: "Ada Colleague",
  email: "ada@example.test",
  image: null,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Where the member meets the conflict: the editor's prompt or the link's entry. */
const SURFACE = { dialog: "dialog", entry: "entry" } as const;
type Surface = (typeof SURFACE)[keyof typeof SURFACE];

const mount = ({
  open = conflict(),
  resolveRefusal = null,
  resolveResult = SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
  copyRefusal = null,
  copyUnknown = false,
  writeGrant = true,
  accessPolicy = SHAREPOINT_ACCESS_POLICY.off,
  surface = SURFACE.dialog,
  unresolvedTrackedChanges = { base: 0, target: 0 },
}: {
  /** What the comparison could not accept in each version. */
  unresolvedTrackedChanges?: { base: number; target: number };
  open?: ReturnType<typeof conflict> | null;
  resolveRefusal?: { status: number; code: string } | null;
  resolveResult?: (typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT)[keyof typeof SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT];
  copyRefusal?: { status: number; code: string } | null;
  /** The copy's write ends without an answer. */
  copyUnknown?: boolean;
  /** Whether the member's Microsoft grant writes files. */
  writeGrant?: boolean;
  /** Whether the organization asks who will read files from SharePoint. */
  accessPolicy?: SharepointAccessPolicy;
  surface?: Surface;
}) => {
  const writes: Recorded[] = [];
  // A recorded decision closes the conflict for every later read.
  let settled = false;
  const openChanges: boolean[] = [];
  const writeRuns = sharepointWriteRunServer();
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
            capabilities: writeGrant
              ? ["files.read", "files.readwrite"]
              : ["files.read"],
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy,
        });
      }
      if (pathname.endsWith(`/sharepoint/readers/${WORKSPACE_ID}`)) {
        return Response.json({
          policy: accessPolicy,
          visibility: "all_members",
          readers: [READER],
        });
      }
      if (
        request.method === "GET" &&
        pathname.endsWith(`/sharepoint/conflicts/${WORKSPACE_ID}/${ENTITY_ID}`)
      ) {
        return Response.json({
          conflicts: open === null || settled ? [] : [open],
        });
      }
      if (request.method === "POST") {
        const body: unknown = await request.json();
        writes.push({ pathname, body });
        if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${KEPT_ID}`)) {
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
          if (copyUnknown) {
            return writeRuns.start({ status: "unknown" });
          }
          return copyRefusal === null
            ? writeRuns.start({
                status: "completed",
                outcome: "created",
                link: { entityId: KEPT_ID },
              })
            : writeRuns.start({ status: "refused", error: copyRefusal });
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
                unresolvedTrackedChanges,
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
          settled = true;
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
              {surface === SURFACE.dialog ? (
                <SharepointConflictDialog
                  entityId={ENTITY_ID}
                  onOpenChange={(next) => {
                    openChanges.push(next);
                  }}
                  open
                  workspaceId={WORKSPACE_ID}
                />
              ) : (
                <SharepointConflictEntry
                  entityId={ENTITY_ID}
                  workspaceId={WORKSPACE_ID}
                />
              )}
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

test("a copy whose write ended without an answer is reported as not confirmed", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount({ copyUnknown: true });

    await tickCopyBeside();
    fireEvent.click(screen.getByRole("button", { name: copy.keepBoth }));

    await waitFor(() => expect(server.openChanges).toEqual([false]));
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "success", title: copy.keptBoth },
      {
        type: "warning",
        title: messages.sharepoint.save.title,
        description: messages.common.notConfirmed,
      },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

const COPY_BESIDE_BODY = {
  destination: {
    type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
    entityId: ENTITY_ID,
  },
  fileName: "Engagement letter (2).docx",
};

/** Keeps both with the copy beside the original, then meets the question. */
const keepBothAskedWhoReads = async () => {
  await tickCopyBeside();
  fireEvent.click(screen.getByRole("button", { name: copy.keepBoth }));
  const warning = await screen.findByRole("region", {
    name: messages.sharepoint.accessWarning.title,
  });
  expect(await within(warning).findByText(READER.name)).toBeDefined();
};

test("a copy the organization asks about is saved once the member confirms who will read it", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount({ accessPolicy: SHAREPOINT_ACCESS_POLICY.warn });

    await keepBothAskedWhoReads();
    expect(server.openChanges).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: messages.sharepoint.save.title }),
    );

    await waitFor(() => expect(server.openChanges).toEqual([false]));
    expect(server.writes).toEqual([
      {
        pathname: RESOLVE_PATH,
        body: { resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth },
      },
      { pathname: COPY_LINK_PATH, body: COPY_BESIDE_BODY },
      {
        pathname: COPY_LINK_PATH,
        body: { ...COPY_BESIDE_BODY, confirmAccessWarning: true },
      },
    ]);
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "success", title: copy.keptBothSaved },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("declining the question keeps the copy in the matter only", async () => {
  const toasts = spyOn(stellaToast, "add").mockImplementation(() => "toast");
  try {
    const server = mount({ accessPolicy: SHAREPOINT_ACCESS_POLICY.warn });

    await keepBothAskedWhoReads();
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );

    await waitFor(() => expect(server.openChanges).toEqual([false]));
    expect(server.writes.map(({ pathname }) => pathname)).toEqual([
      RESOLVE_PATH,
      COPY_LINK_PATH,
    ]);
    expect(toasts.mock.calls.map(([toast]) => toast)).toEqual([
      { type: "success", title: copy.keptBoth },
    ]);
  } finally {
    toasts.mockRestore();
  }
});

test("from the linked file's section, the question outlasts the settled conflict", async () => {
  const server = mount({
    accessPolicy: SHAREPOINT_ACCESS_POLICY.warn,
    surface: SURFACE.entry,
  });

  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.choose }),
  );
  await keepBothAskedWhoReads();
  fireEvent.click(
    screen.getByRole("button", { name: messages.sharepoint.save.title }),
  );

  await waitFor(() =>
    expect(server.writes.at(-1)).toEqual({
      pathname: COPY_LINK_PATH,
      body: { ...COPY_BESIDE_BODY, confirmAccessWarning: true },
    }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("region", {
        name: messages.sharepoint.accessWarning.title,
      }) === null,
    ).toBe(true),
  );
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

test.each([
  {
    unresolvedTrackedChanges: { base: 1, target: 2 },
    description:
      "3 tracked changes could not be accepted or rejected and are still in the compared versions.",
  },
  {
    unresolvedTrackedChanges: { base: 0, target: 0 },
    description: undefined,
  },
])(
  "a saved comparison names the tracked changes left in it: $unresolvedTrackedChanges",
  async ({ description, unresolvedTrackedChanges }) => {
    const shown = spyOn(stellaToast, "add");
    try {
      mount({ unresolvedTrackedChanges });

      fireEvent.click(
        await screen.findByRole("button", {
          name: messages.fileDetail.compare,
        }),
      );

      await waitFor(() =>
        expect(shown.mock.calls).toEqual([
          [
            {
              type: "success",
              title: "Comparison saved as version 7.",
              description,
            },
          ],
        ]),
      );
    } finally {
      shown.mockRestore();
    }
  },
);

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

const { holdSharepointSave } = await import("./sharepoint-save-underway");
const { sharepointLinkOptions } = await import("../sharepoint-queries");

const mountEditorNotice = (status: string) => {
  let syncedVersionId = "version-before";
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (
        pathname.endsWith(
          `/entities/${WORKSPACE_ID}/entity/${EDITOR_ENTITY_ID}/versions`,
        )
      ) {
        reads.push(pathname);
        return Response.json({
          versions: [],
          currentVersionId: "version-after",
          olderCursor: null,
        });
      }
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
            syncedVersionId,
            status,
            seenAt: "2026-12-01T09:00:00Z",
            observedAt: "2026-12-07T09:00:00Z",
            failureCode: null,
            lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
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
  return {
    reads,
    confirmDelivery: async () => {
      syncedVersionId = "version-after";
      await queryClient.invalidateQueries({
        queryKey: sharepointLinkOptions({
          workspaceId: WORKSPACE_ID,
          entityId: EDITOR_ENTITY_ID,
        }).queryKey,
      });
    },
  };
};

test("a linked file changed in SharePoint is announced while no conflict is open", async () => {
  const server = mountEditorNotice(SHAREPOINT_FILE_LINK_STATUS.remoteAhead);

  expect(await screen.findByText(copy.changedInSharepoint)).toBeDefined();
  expect(screen.queryByText(copy.notice)).toBeNull();
  expect(server.reads).toEqual([]);
});

test("reopening a linked document shows an unsent version until SharePoint confirms it", async () => {
  const server = mountEditorNotice(SHAREPOINT_FILE_LINK_STATUS.inSync);
  const warning = messages.sharepoint.link.status.notInSharepoint;
  expect(await screen.findByText(warning)).toBeDefined();
  const release = await act(() => holdSharepointSave(EDITOR_ENTITY_ID));
  try {
    await waitFor(() => expect(screen.queryAllByText(warning).length).toBe(0));
  } finally {
    act(release);
  }
  expect(await screen.findByText(warning)).toBeDefined();
  await act(server.confirmDelivery);
  await waitFor(() => expect(screen.queryAllByText(warning).length).toBe(0));
  expect(server.reads).toHaveLength(1);
});
