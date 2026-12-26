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

import { NOTIFICATION_ENTITY_TYPE } from "@stll/api-contract/notifications";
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
const { NotificationPanel } = await import("@/components/notification-bell");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { CALLER_FEATURE } =
  await import("@/lib/organization/feature-access/surfaces");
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

type MentionTarget = Pick<Notification, "entityId" | "entityType"> & {
  commentId?: Notification["commentId"];
  documentComment?: Notification["documentComment"];
  viewPage?: RouteComponent;
  workspaceId: string;
};

const showMention = async ({
  commentId = null,
  documentComment = null,
  entityId,
  entityType,
  viewPage,
  workspaceId,
}: MentionTarget) => {
  const mention = {
    id: toSafeId<"notification">("019a0000-0000-7000-8000-000000000804"),
    kind: "mention",
    metadata: { actorName: "Radek Hovorka" },
    documentComment,
    entityType,
    entityId,
    commentId,
    workspaceId: toSafeId<"workspace">(workspaceId),
    readAt: null,
    createdAt: "2026-12-01T09:00:00.000Z",
  } satisfies Notification;
  const onRead = mock((_notification: Notification) => undefined);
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
      <Popover defaultOpen>
        <PopoverTrigger>{messages.notifications.title}</PopoverTrigger>
        <NotificationPanel
          hasOlder={false}
          isFetchingOlder={false}
          items={[mention]}
          listError={null}
          onLoadOlder={() => undefined}
          onMarkAllRead={() => undefined}
          onRead={onRead}
          onRetry={() => undefined}
          placement="toolbar"
          unreadCount={1}
        />
      </Popover>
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
  return { mention, onRead, router };
};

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
