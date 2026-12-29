import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RouteComponent } from "@tanstack/react-router";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { detached } from "@/lib/detached";
import type { Notification } from "@/lib/notifications/notification-queries";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { RouterProvider, useNavigate, useSearch } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { Popover, PopoverTrigger } = await import("@stll/ui/popover");
const { useInspectorCommandStore } =
  await import("@/components/inspector/inspector-command-store");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { notificationsOptions } =
  await import("@/lib/notifications/notification-queries");
const { NotificationBell, NotificationPanel } =
  await import("@/components/notification-bell");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
const { useDevStore } = await import("@/lib/dev-store");
const { toSafeId } = await import("@/lib/safe-id");
const {
  createMatterViewTestRouter,
  seedTestMatterTrees,
  TEST_FILES_VIEW_ID,
  TEST_MATTER_ID,
} = await import("@/lib/workspaces/matter-view-test-router");

const DOCUMENT_ID = "019a0000-0000-7000-8000-000000000801";
const FILE_FIELD_ID = "019a0000-0000-7000-8000-000000000802";
const FILE_PROPERTY_ID = "019a0000-0000-7000-8000-000000000803";
const DOCUMENT_NAME = "Lease agreement.pdf";
// Every character that would end or split a path segment or a query value.
const RESERVED = "a/b?c&d=e#f %+";

beforeEach(() => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname.endsWith("/organization-settings")) {
          return Response.json({
            declaredFeatureIds: [CALLER_FEATURE.legalLists.id],
            deploymentFeatures: { legalLists: true, invoiceLinks: false },
            capabilities: {
              [CALLER_FEATURE.legalLists.id]: { status: "enabled" },
            },
          });
        }
        if (pathname.includes(`/entities/${TEST_MATTER_ID}/entity/`)) {
          return Response.json({
            id: DOCUMENT_ID,
            name: DOCUMENT_NAME,
            kind: "document",
            fields: [
              {
                id: FILE_FIELD_ID,
                propertyId: FILE_PROPERTY_ID,
                content: {
                  type: "file",
                  fileName: DOCUMENT_NAME,
                  mimeType: "application/pdf",
                  pdfFileId: null,
                },
              },
            ],
          });
        }
        throw new TypeError(`Unexpected notification request: ${pathname}`);
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  cleanup();
  useInspectorTabsStore.setState({
    activeId: null,
    minimized: false,
    tabs: [],
  });
  useInspectorCommandStore.setState(useInspectorCommandStore.getInitialState());
  mock.restore();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Takes the reveal out of the address once it has it, as the file tree does. */
const FilesPage = () => {
  const navigate = useNavigate();
  const reveal = useSearch({ strict: false, select: (s) => s.reveal });
  useExternalSyncEffect(() => {
    if (reveal !== undefined) {
      detached(
        navigate({ to: ".", search: {}, replace: true }),
        "files-page.clear-reveal",
      );
    }
  }, [navigate, reveal]);
  return null;
};

type MentionTarget = Pick<Notification, "entityId" | "entityType"> &
  Partial<
    Pick<
      Notification,
      | "commentId"
      | "documentComment"
      | "item"
      | "muteState"
      | "unreadEventCount"
    >
  > & {
    kind?: NonNullable<Notification["kind"]>;
    metadata?: Notification["metadata"];
    viewPage?: RouteComponent;
    workspaceId: string | null;
  };

const showMention = async ({
  commentId = null,
  documentComment = null,
  entityId,
  entityType,
  item = { status: "available", name: null },
  kind = NOTIFICATION_KIND.MENTION,
  metadata = { actorName: "Radek Hovorka" },
  muteState = null,
  unreadEventCount = 1,
  viewPage,
  workspaceId,
}: MentionTarget) => {
  const mention = {
    id: toSafeId<"notification">("019a0000-0000-7000-8000-000000000804"),
    kind,
    metadata,
    documentComment,
    entityType,
    entityId,
    commentId,
    workspaceId:
      workspaceId === null ? null : toSafeId<"workspace">(workspaceId),
    readAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    item,
    muteState,
    unreadEventCount,
  } satisfies Notification;
  const onMute = mock((_task: object) => undefined);
  const onRead = mock((_notification: Notification) => undefined);
  const OpenPanel = () => (
    <Popover defaultOpen>
      <PopoverTrigger>{messages.notifications.title}</PopoverTrigger>
      <NotificationPanel
        hasOlder={false}
        isFetchingOlder={false}
        items={[mention]}
        listError={null}
        onLoadOlder={() => undefined}
        onMarkAllRead={() => undefined}
        onMute={onMute}
        onRead={onRead}
        onRetry={() => undefined}
        placement="toolbar"
        unreadCount={1}
      />
    </Popover>
  );
  const router = await showNotifications(OpenPanel, viewPage);
  return { mention, onMute, onRead, router };
};

const showNotifications = async (
  Content: RouteComponent,
  viewPage?: RouteComponent,
) => {
  const OpenPanel = () => (
    <AuthenticatedUserProvider
      user={{
        activeOrganizationId: "organization_notifications",
        email: "lucie.vavrova@example.test",
        id: "user_notifications",
        image: null,
        name: "Lucie Vávrová",
        preferredName: null,
        timezoneId: "UTC",
        wordEditShortcut: null,
      }}
    >
      <Content />
    </AuthenticatedUserProvider>
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  seedTestMatterTrees(queryClient);
  const router = await createMatterViewTestRouter("/chat", OpenPanel, viewPage);
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <RouterProvider router={router} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return router;
};

test.each([
  {
    field: "kind",
    kind: "future_event",
    entityType: NOTIFICATION_ENTITY_TYPE.TASK,
  },
  {
    field: "item type",
    kind: NOTIFICATION_KIND.MENTION,
    entityType: "future_item",
  },
])(
  "an unknown $field stays readable beside known notifications",
  async ({ kind, entityType }) => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const known = {
      id: "019a0000-0000-7000-8000-000000000804",
      kind: NOTIFICATION_KIND.ANNOUNCEMENT,
      metadata: { title: "Office hours" },
      entityType: null,
      entityId: null,
      workspaceId: null,
      commentId: null,
      documentComment: null,
      item: { status: "none" },
      createdAt: "2026-12-01T09:00:00.000Z",
      readAt: null,
      muteState: null,
      unreadEventCount: 1,
    };
    const other = {
      ...known,
      id: "019a0000-0000-7000-8000-000000000805",
      kind,
      entityType,
      entityId: DOCUMENT_ID,
      workspaceId: TEST_MATTER_ID,
      metadata: { actorName: "Unrecognized actor" },
      item: { status: "available", name: "Unrecognized item" },
      muteState: "unmuted",
      unreadEventCount: 3,
    };
    let read = false;
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          const path = new URL(req.url).pathname;
          if (path.endsWith("/notifications")) {
            return Response.json({
              items: [
                known,
                { ...other, readAt: read ? known.createdAt : null },
              ],
              unreadCount: read ? 1 : 2,
              nextCursor: null,
              limit: 20,
            });
          }
          if (
            req.method === "PATCH" &&
            path.endsWith(`/notifications/${other.id}/read`)
          ) {
            read = true;
            return Response.json({ unreadCount: 1 });
          }
          throw new TypeError(`Unexpected request: ${path}`);
        },
        { preconnect: () => undefined },
      ),
    );
    const router = await showNotifications(() => (
      <NotificationBell placement="toolbar" />
    ));
    fireEvent.click(
      await screen.findByRole("button", { name: "2 unread notifications" }),
    );
    await screen.findByText("Office hours");
    const row = await screen.findByRole("button", {
      name: new RegExp(messages.notifications.cannotOpen, "u"),
    });
    expect(
      screen.getAllByRole("img", { name: messages.common.unread }),
    ).toHaveLength(2);
    expect(screen.queryByText("Unrecognized item")).toBeNull();
    expect(
      screen.queryByRole("button", { name: messages.notifications.mute.mute }),
    ).toBeNull();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toEqual(
      new Error(
        `Unsupported notification fields: ${kind === "future_event" ? "kind" : "entityType"}`,
      ),
    );
    fireEvent.click(row);
    await screen.findByRole("button", { name: "1 unread notification" });
    expect(read).toBe(true);
    expect(router.state.location.pathname).toBe("/chat");
  },
);

test("unsupported fields are reported once per value and visit across list refreshes", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const load = async (client: InstanceType<typeof QueryClient>) =>
    await client.infiniteQuery({
      ...notificationsOptions({ organizationId: "org", userId: "member" }),
      staleTime: 0,
    });
  const first = new QueryClient();
  const next = new QueryClient();
  let kinds = ["future_event", "future_event"];
  let entityType: string | null = null;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          items: kinds.map((kind, index) => ({
            id: String(index),
            kind,
            entityType,
            entityId: null,
          })),
          unreadCount: kinds.length,
          nextCursor: null,
          limit: 20,
        }),
      { preconnect: () => undefined },
    ),
  );
  await load(first);
  expect(capture).toHaveBeenCalledTimes(1);
  kinds = ["future_event"];
  expect((await load(first)).pages[0]?.items).toHaveLength(1);
  expect(capture).toHaveBeenCalledTimes(1);
  kinds.push("other_event");
  await load(first);
  expect(capture).toHaveBeenCalledTimes(2);
  entityType = "future_item";
  await load(first);
  await load(first);
  expect(capture).toHaveBeenCalledTimes(3);
  kinds = ["future_event"];
  entityType = null;
  await load(next);
  expect(capture.mock.calls.map(([error]) => error)).toEqual([
    new Error("Unsupported notification fields: kind"),
    new Error("Unsupported notification fields: kind"),
    new Error("Unsupported notification fields: entityType"),
    new Error("Unsupported notification fields: kind"),
  ]);
  first.clear();
  next.clear();
});

describe("following a mention", () => {
  test("on a document opens that document in the inspector over its matter", async () => {
    const { mention, onRead, router } = await showMention({
      entityId: DOCUMENT_ID,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      workspaceId: TEST_MATTER_ID,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: /Radek Hovorka/u }),
    );

    await waitFor(() =>
      expect(useInspectorTabsStore.getState().tabs).toMatchObject([
        {
          type: "pdf",
          id: FILE_FIELD_ID,
          entityId: DOCUMENT_ID,
          label: DOCUMENT_NAME,
          workspaceId: TEST_MATTER_ID,
        },
      ]),
    );
    expect(useInspectorTabsStore.getState().activeId).toBe(FILE_FIELD_ID);
    expect(router.state.location.pathname).toBe(
      `/workspaces/${TEST_MATTER_ID}/${TEST_FILES_VIEW_ID}`,
    );
    expect(router.state.location.search).toEqual({ reveal: DOCUMENT_ID });
    expect(onRead.mock.calls).toEqual([[mention]]);
  });

  test("in a document's comment opens the commented file at that comment", async () => {
    const { router } = await showMention({
      documentComment: {
        date: "2026-12-01T09:00:00Z",
        paraId: "5A3B1C2D",
        propertyId: FILE_PROPERTY_ID,
      },
      entityId: DOCUMENT_ID,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      viewPage: FilesPage,
      workspaceId: TEST_MATTER_ID,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: /Radek Hovorka/u }),
    );

    await waitFor(() =>
      expect(
        useInspectorCommandStore.getState().pendingDocxComment,
      ).toMatchObject({
        commentKey: "5A3B1C2D@2026-12-01T09:00:00Z",
        tabId: FILE_FIELD_ID,
      }),
    );
    expect(router.state.location.search).toEqual({});
    expect(useInspectorTabsStore.getState().activeId).toBe(FILE_FIELD_ID);
  });

  test("a newer route wins while a document mention is resolving", async () => {
    const { router, onRead, mention } = await showMention({
      entityId: DOCUMENT_ID,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      workspaceId: TEST_MATTER_ID,
    });
    const button = await screen.findByRole("button", {
      name: /Radek Hovorka/u,
    });
    await act(async () => {
      fireEvent.click(button);
      await router.navigate({
        to: "/workspaces/$workspaceId/$viewId",
        params: { workspaceId: TEST_MATTER_ID, viewId: TEST_FILES_VIEW_ID },
      });
    });
    expect(onRead.mock.calls).toEqual([[mention]]);
    expect(router.state.location.pathname).toBe(
      `/workspaces/${TEST_MATTER_ID}/${TEST_FILES_VIEW_ID}`,
    );
    expect(router.state.location.search).toEqual({});
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  test("on a document keeps reserved characters inside the revealed id", async () => {
    const { router } = await showMention({
      entityId: RESERVED,
      entityType: NOTIFICATION_ENTITY_TYPE.DOCUMENT,
      workspaceId: TEST_MATTER_ID,
    });

    fireEvent.click(
      await screen.findByRole("button", { name: /Radek Hovorka/u }),
    );

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        `/workspaces/${TEST_MATTER_ID}/${TEST_FILES_VIEW_ID}`,
      ),
    );
    const { hash, searchParams } = new URL(
      router.state.location.href,
      "http://localhost:3000",
    );
    expect([...searchParams]).toEqual([["reveal", RESERVED]]);
    expect(hash).toBe("");
    // Let the open finish before the environment is torn down.
    await waitFor(() =>
      expect(useInspectorTabsStore.getState().tabs).toHaveLength(1),
    );
  });

  test("on a chat comment links to its chat, at the comment", async () => {
    const commentId = toSafeId<"comment">(
      "019a0000-0000-7000-8000-000000000806",
    );
    await showMention({
      commentId,
      entityId: DOCUMENT_ID,
      entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
      workspaceId: TEST_MATTER_ID,
    });
    const link = (await screen.findByText("Radek Hovorka")).closest("a");
    const { pathname, search } = new URL(
      link?.getAttribute("href") ?? "",
      "http://localhost:3000",
    );
    expect(pathname).toBe(`/chat/workspaces/${TEST_MATTER_ID}/${DOCUMENT_ID}`);
    expect(search).toBe(`?comment=${commentId}`);
  });

  test("on a kept draft names who deleted, until when it is kept, and links to the matter's saved drafts", async () => {
    await showMention({
      entityId: DOCUMENT_ID,
      entityType: NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT,
      kind: NOTIFICATION_KIND.DRAFT_KEPT,
      metadata: {
        actorName: "Radek Hovorka",
        keptUntil: Date.parse("2026-12-31T09:00:00.000Z"),
      },
      workspaceId: TEST_MATTER_ID,
    });
    const link = (await screen.findByText("Radek Hovorka")).closest("a");
    expect(link?.textContent).toContain(
      "Radek Hovorka deleted the document or version you were editing. Your saved draft is kept until Dec 31, 2026.",
    );
    const { pathname } = new URL(
      link?.getAttribute("href") ?? "",
      "http://localhost:3000",
    );
    expect(pathname).toBe(`/workspaces/${TEST_MATTER_ID}/saved-drafts`);
  });

  test("on a list item links to its matter's Lists, reserved characters escaped", async () => {
    for (const workspaceId of [TEST_MATTER_ID, RESERVED]) {
      await showMention({
        entityId: DOCUMENT_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.ENTITY,
        workspaceId,
      });

      // The row is plain text until Lists is admitted, then remounts as a link.
      const readHref = () =>
        screen.getByText("Radek Hovorka").closest("a")?.getAttribute("href");
      await waitFor(() => expect(readHref()).toBeString());
      const { hash, pathname, search } = new URL(
        readHref() ?? "",
        "http://localhost:3000",
      );
      expect(
        pathname.split("/").map((part) => decodeURIComponent(part)),
      ).toEqual(["", "workspaces", workspaceId, "lists"]);
      expect({ hash, search }).toEqual({ hash: "", search: "" });
      cleanup();
    }
  });
});

describe("news of an Inbox item", () => {
  const readHref = () =>
    screen.getByText("Radek Hovorka").closest("a")?.getAttribute("href");

  test("opens the Inbox where the Inbox is on, and can be marked as read either way", async () => {
    try {
      for (const inboxPreview of [true, false]) {
        useDevStore.setState({ inboxPreview });
        for (const workspaceId of [TEST_MATTER_ID, null]) {
          const { onRead } = await showMention({
            entityId: DOCUMENT_ID,
            entityType: NOTIFICATION_ENTITY_TYPE.SIGNAL,
            item: { status: "available", name: null },
            kind: NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON,
            workspaceId,
          });
          await screen.findByText("Radek Hovorka");
          expect(readHref()).toBe(inboxPreview ? "/inbox" : undefined);
          fireEvent.click(screen.getByText("Radek Hovorka"));
          expect(onRead).toHaveBeenCalledTimes(1);
          cleanup();
        }
      }
    } finally {
      useDevStore.setState(useDevStore.getInitialState());
    }
  });

  test.each([
    [NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON, "passed an item on to you"],
    [NOTIFICATION_KIND.REQUEST_ACCEPTED, "accepted your request"],
    [NOTIFICATION_KIND.REQUEST_DECLINED, "declined your request"],
    [NOTIFICATION_KIND.REQUEST_REOPENED, "reopened your request"],
  ] as const)(
    "of kind %s names the person and what they did",
    async (kind, words) => {
      await showMention({
        entityId: DOCUMENT_ID,
        entityType: NOTIFICATION_ENTITY_TYPE.SIGNAL,
        item: { status: "available", name: null },
        kind,
        workspaceId: null,
      });
      await screen.findByText("Radek Hovorka");
      expect(document.body.textContent).toContain(`Radek Hovorka ${words}`);
    },
  );
});

test("an email that was not filed names its sender and links to its matter's list of such emails", async () => {
  await showMention({
    entityId: DOCUMENT_ID,
    entityType: NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP,
    item: { status: "available", name: null },
    kind: NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED,
    workspaceId: TEST_MATTER_ID,
  });
  const link = (await screen.findByText("Radek Hovorka")).closest("a");
  expect(link?.textContent).toContain(
    "An email from Radek Hovorka was not filed",
  );
  expect(link?.getAttribute("href")).toBe(
    `/workspaces/${TEST_MATTER_ID}/${TEST_FILES_VIEW_ID}#unfiled-emails`,
  );
});

describe("an item's row", () => {
  const TASK = {
    entityId: DOCUMENT_ID,
    entityType: NOTIFICATION_ENTITY_TYPE.TASK,
    workspaceId: TEST_MATTER_ID,
  } as const;

  test("leads with the item's name and says how much is new", async () => {
    await showMention({
      ...TASK,
      item: { status: "available", name: "Draft the lease" },
      unreadEventCount: 3,
    });
    const row = await screen.findByRole("link", { name: /Draft the lease/u });
    expect(row.textContent).toMatch(
      /Draft the lease.+Radek Hovorka mentioned you.+3 new$/u,
    );
  });

  test("a modified click reads the task notification and leaves navigation to the browser", async () => {
    const { mention, onRead } = await showMention(TASK);
    const link = await screen.findByRole("link", { name: /Radek Hovorka/u });
    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    expect(onRead.mock.calls).toEqual([[mention]]);
  });

  test("middle click reads the task notification, right click leaves it unread", async () => {
    const { mention, onRead } = await showMention(TASK);
    const link = await screen.findByRole("link", { name: /Radek Hovorka/u });
    const click = (button: number) =>
      fireEvent(
        link,
        new MouseEvent("auxclick", { bubbles: true, cancelable: true, button }),
      );
    click(2);
    expect(onRead).not.toHaveBeenCalled();
    expect(click(1)).toBe(true);
    expect(onRead.mock.calls).toEqual([[mention]]);
    expect(useInspectorTabsStore.getState().tabs).toEqual([]);
  });

  test("on a task opens it at the comment, and reads what the row showed", async () => {
    const commentId = toSafeId<"comment">(
      "019a0000-0000-7000-8000-000000000805",
    );
    const { mention, onRead } = await showMention({ ...TASK, commentId });
    const link = await screen.findByRole("link", { name: /Radek Hovorka/u });
    const address = new URL(
      link.getAttribute("href") ?? "",
      "https://example.com",
    );
    expect(address.pathname).toBe(`/workspaces/${TEST_MATTER_ID}`);
    expect(address.searchParams.get("task")).toBe(TASK.entityId);
    expect(address.searchParams.get("comment")).toBe(commentId);
    fireEvent.click(link);
    expect(useInspectorTabsStore.getState().activeId).toBe(TASK.entityId);
    expect(
      useInspectorCommandStore.getState().pendingCommentFocus,
    ).toMatchObject({
      tabId: TASK.entityId,
      commentId,
    });
    expect(onRead.mock.calls).toEqual([[mention]]);
  });

  test.each([
    NOTIFICATION_ENTITY_TYPE.TASK,
    NOTIFICATION_ENTITY_TYPE.DOCUMENT,
    NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
  ])(
    "for a %s that cannot be opened any more says only so and leads nowhere",
    async (entityType) => {
      const { onRead, router } = await showMention({
        ...TASK,
        entityType,
        item: { status: "unavailable" },
        metadata: {},
      });
      const { pathname } = router.state.location;
      const row = await screen.findByRole("button", {
        name: new RegExp(messages.notifications.cannotOpen, "u"),
      });
      expect(row.textContent).toStartWith(messages.notifications.cannotOpen);
      expect(row.textContent).not.toContain("mentioned");
      expect(row.closest("a")).toBeNull();
      fireEvent.click(row);
      expect(onRead).toHaveBeenCalledTimes(1);
      expect(router.state.location.pathname).toBe(pathname);
      expect(useInspectorTabsStore.getState().tabs).toEqual([]);
    },
  );

  test("silences its task, or takes that back, without opening or reading it", async () => {
    const { mute, unmute } = messages.notifications.mute;
    for (const [muteState, name, asked] of [
      ["unmuted", mute, "muted"],
      ["muted", unmute, "unmuted"],
    ] as const) {
      const { onMute, onRead } = await showMention({ ...TASK, muteState });
      fireEvent.click(await screen.findByRole("button", { name }));
      expect(onMute.mock.calls).toEqual([
        [
          {
            muteState: asked,
            taskId: TASK.entityId,
            workspaceId: TASK.workspaceId,
          },
        ],
      ]);
      expect(onRead).not.toHaveBeenCalled();
      expect(useInspectorTabsStore.getState().tabs).toEqual([]);
      cleanup();
    }
  });

  test("offers no mute where the item cannot be muted", async () => {
    await showMention(TASK);
    await screen.findByRole("link", { name: /Radek Hovorka/u });
    expect(
      screen.queryByRole("button", { name: messages.notifications.mute.mute }),
    ).toBeNull();
  });
});
