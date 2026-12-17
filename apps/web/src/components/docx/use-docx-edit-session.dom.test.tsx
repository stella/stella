import { type Ref, useImperativeHandle } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});

// The history blocker needs a router; the unload guard is not under test.
const router = await import("@tanstack/react-router");
await mock.module("@tanstack/react-router", () => ({
  ...router,
  useBlocker: () => undefined,
}));

const originalFetch = globalThis.fetch;
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useSharepointPushAfterPublish } =
  await import("@/features/sharepoint/sync/use-sharepoint-push-after-publish");
const { useDocxEditSession } = await import("./use-docx-session-finish");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";
const ENTITY_ID = "019a0000-0000-7000-8000-000000000003";
const FINALIZED = {
  outcome: "finalized",
  entityId: ENTITY_ID,
  fieldId: "019a0000-0000-7000-8000-000000000004",
  versionId: "019a0000-0000-7000-8000-000000000005",
  versionNumber: 3,
} as const;
const DOWNLOAD_URL = "https://files.example.test/engagement-letter.docx";

type EditSession = ReturnType<typeof useDocxEditSession>;

/** The browser editor's wiring: the push hook beside the edit session. */
const Editor = ({
  onClose,
  sessionRef,
}: {
  onClose: () => void;
  sessionRef: Ref<EditSession>;
}) => {
  const sharepoint = useSharepointPushAfterPublish({
    workspaceId: WORKSPACE_ID,
    entityId: ENTITY_ID,
  });
  const editSession = useDocxEditSession({
    entityId: ENTITY_ID,
    fieldId: "019a0000-0000-7000-8000-000000000006",
    finalizedBufferRef: { current: null },
    onClose,
    onSaved: undefined,
    optimisticPreviewRef: { current: null },
    preservedLoadedBufferRef: { current: null },
    previewFile: null,
    propertyId: "019a0000-0000-7000-8000-000000000007",
    sharepoint,
    workspaceId: WORKSPACE_ID,
  });
  useImperativeHandle(sessionRef, () => editSession);
  return null;
};

type FinalizeAnswer = typeof FINALIZED | { outcome: "no_changes" };

/**
 * A synced document whose editor may write its SharePoint file; `finalized`
 * is how the API answers the save.
 */
const mount = (finalized: FinalizeAnswer = FINALIZED) => {
  const pushes: string[] = [];
  const answerFinalize = Promise.withResolvers<undefined>();
  const finalizeSent = Promise.withResolvers<undefined>();
  let holdFinalize = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url === DOWNLOAD_URL) {
        return new Response(new Uint8Array([80, 75, 3, 4]));
      }
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/desktop-edit-sessions/open")) {
        return Response.json({
          sessionId: "019a0000-0000-7000-8000-000000000008",
          sessionToken: "session-token",
          downloadUrl: DOWNLOAD_URL,
          fileName: "Engagement letter.docx",
        });
      }
      if (pathname.endsWith("/finalize")) {
        finalizeSent.resolve(undefined);
        if (holdFinalize) {
          await answerFinalize.promise;
        }
        return Response.json(finalized);
      }
      if (pathname.endsWith("/desktop-edit-sessions/release")) {
        return Response.json({ released: true });
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection: {
            id: "connection",
            status: "connected",
            scope: "Files.ReadWrite.All",
            capabilities: ["files.read", "files.readwrite"],
            accountLabel: "lawyer@example.test",
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "2026-10-01T09:00:00Z",
          },
          enabledCapabilities: ["files.read", "files.readwrite"],
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (pathname.endsWith(`/sharepoint/links/${WORKSPACE_ID}/${ENTITY_ID}`)) {
        return Response.json({
          link: {
            entityId: ENTITY_ID,
            driveId: "b!engagementLetters",
            itemId: "01LETTER",
            webUrl: "https://contoso.sharepoint.com/Engagement%20letter.docx",
            mode: SHAREPOINT_FILE_LINK_MODE.synced,
            syncUserId: "user",
            status: SHAREPOINT_FILE_LINK_STATUS.inSync,
            seenAt: null,
            observedAt: null,
            failureCode: null,
          },
        });
      }
      if (pathname.endsWith("/push")) {
        pushes.push(pathname);
        return Response.json({ result: "pushed", link: null });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onClose = mock(() => {});
  const sessionRef: { current: EditSession | null } = { current: null };
  const editor = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: "organization-fixture",
            email: "lawyer@example.test",
            id: "user",
            image: null,
            name: "Lawyer",
            preferredName: null,
            timezoneId: "Europe/Rome",
            wordEditShortcut: null,
          }}
        >
          <Editor onClose={onClose} sessionRef={sessionRef} />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  /** Opens the edit session; the answer reads the session as it renders. */
  const opened = async () => {
    const editSession = sessionRef.current;
    if (editSession === null) {
      throw new Error("The editor did not render");
    }
    await act(async () => {
      expect(await editSession.open()).toBe(true);
    });
    return () => {
      const current = sessionRef.current;
      if (current === null) {
        throw new Error("The editor did not render");
      }
      return current;
    };
  };
  /**
   * Keeps the finalize unanswered until the returned answer runs, and waits
   * until it was sent: a save on leaving the document unmounts the editor
   * while the answer is on its way.
   */
  const holdFinalizeAnswer = () => {
    holdFinalize = true;
    return {
      sent: async () => await finalizeSent.promise,
      answer: () => answerFinalize.resolve(undefined),
    };
  };
  return { pushes, onClose, editor, queryClient, opened, holdFinalizeAnswer };
};

/** Lets every read and write the push starts settle. */
const settled = async (server: ReturnType<typeof mount>) => {
  await waitFor(() => expect(server.queryClient.isFetching()).toBe(0));
  await waitFor(() => expect(server.queryClient.isMutating()).toBe(0));
};

test("a saved version of a synced document is written to SharePoint once", async () => {
  const server = mount();
  const session = await server.opened();

  await act(async () => {
    expect(await session().finalize()).toBe(true);
  });

  await waitFor(() => expect(server.pushes).toHaveLength(1));
  await settled(server);
  expect(server.pushes).toHaveLength(1);
  expect(server.onClose).toHaveBeenCalledTimes(1);
});

test("the version is still written when the editor closes before the save lands", async () => {
  const server = mount();
  const session = await server.opened();
  const held = server.holdFinalizeAnswer();

  let finishing: Promise<boolean> = Promise.resolve(false);
  act(() => {
    finishing = session().finalize();
  });
  await held.sent();
  server.editor.unmount();
  held.answer();
  expect(await finishing).toBe(true);

  await waitFor(() => expect(server.pushes).toHaveLength(1));
});

test("a save with no changes writes nothing to SharePoint", async () => {
  const server = mount({ outcome: "no_changes" });
  const session = await server.opened();

  await act(async () => {
    await session().finalize();
  });
  await settled(server);

  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});

test("a cancel writes nothing to SharePoint", async () => {
  const server = mount();
  const session = await server.opened();

  await act(async () => {
    await session().cancel();
  });
  await settled(server);

  expect(server.onClose).toHaveBeenCalledTimes(1);
  expect(server.pushes).toEqual([]);
});
