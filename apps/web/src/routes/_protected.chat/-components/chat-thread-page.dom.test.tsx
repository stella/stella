import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { EventType } from "@tanstack/ai";
import { normalizeApprovalSchema } from "@tanstack/ai/client";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import type { ResourceType } from "@stll/api-contract";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";
import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import { chatDictationModels } from "@/__fixtures__/chat-dictation-models";
import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import type { WebApiRoutes } from "@/lib/api-contract";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
// Match Vite's worker asset import without replacing the page or its runtime.
plugin({
  name: "worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const previousFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: previousFetch.preconnect,
});
const requests: Request[] = [];
const sends: unknown[] = [];
const unexpected: string[] = [];

const PAYLOADLESS_APPROVAL = normalizeApprovalSchema(undefined);

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider, notifyManager } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { CHAT_THREAD_PARTICIPANT_ROLES, CHAT_THREAD_SHARE_REFUSAL_CODE } =
  await import("@stll/api-contract/chat-thread-shares");
const {
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} = await import("@stll/api-contract/chat-queue");
const { CHAT_TOOL_EXECUTOR_METADATA_KEY } =
  await import("@stll/api-contract/chat");
const { CHAT_CONTINUATION_REJECTED_ERROR_CODE } =
  await import("@stll/api-contract");
const { detached } = await import("@/lib/detached");
const { storageOwner } = await import("@/lib/account/user-scoped-storage");
const { chatAcceptedByServer, markChatStartedHere } =
  await import("@/features/chat/chat-started-here");
const { useChatWebSearchPreferenceStore } =
  await import("@/lib/chat-web-search-store");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { localAgentsSettings } =
  await import("@/__fixtures__/local-agents-settings");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext, getAnalytics } =
  await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { roleOptions } = await import("@/lib/auth-queries");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { chatThreadOptions } = await import("@/features/chat/queries");
const { expectedChatThread, isChatThreadGone, watchChatThreadRead } =
  await import("@/features/chat/chat-thread-presence");
const { createDocumentDraftTabId, isCreateDocumentDraftPayload } =
  await import("@/components/chat/create-document-draft.logic");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { setThreadActiveSkill, useThreadActiveSkillStore } =
  await import("@/features/chat/thread-active-skill-store");
const { toSafeId } = await import("@/lib/safe-id");
const { skillsOptions } = await import("@/lib/knowledge/queries");
const { RESOURCE_TYPE } = await import("@stll/api-contract");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { captureSessionQueryOwner } =
  await import("@/lib/account/auth-query-owner");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationResourceQueryActions, WORKSPACE_REALTIME_QUERY_ACTION } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { entityReferenceHref } =
  await import("@/components/references/reference.logic");
const { ChromeHeaderActionsSlot } = await import("@/lib/chrome-header-actions");
const { ChatThreadPage } = await import("./chat-thread.page");

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const threadRef = {
  scope: "global",
  threadId: toChatThreadId("00000000-0000-7000-8000-00000000c0de"),
} as const;
const builder = { skillName: "playbook-builder" };

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];
type OlderPageResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["older"]["get"]["response"][200];
const savedThread = {
  access: { type: "owner" as const, sharing: "private" as const },
  authorship: { type: "owner" as const },
  activeSkill: builder,
  activeTurnId: null,
  activeTurnSteering: "not_steerable",
  activeTurnApprovals: null,
  attachedFiles: { fileCount: 0, files: [] },
  context: EMPTY_CHAT_CONTEXT,
  contextMatterIds: [],
  forkProvenance: { type: "none" },
  lastActivityAt: null,
  messages: [],
  model: null,
  olderCursor: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "chat",
  threadExists: true,
  threadRevision: "2026-10-10T12:00:00.000Z",
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
} satisfies ThreadResponse;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  __resetChatRequestStateForTests();
  useThreadActiveSkillStore.setState({ skills: {} });
  useChatDraftStore.setState({ draftsByThreadKey: {} });
  globalThis.fetch = previousFetch;
  requests.length = 0;
  sends.length = 0;
  forks.length = 0;
  backgroundReads.length = 0;
  threadReads.clear();
  openedRouter = null;
  unexpected.length = 0;
  // Where the page remembers that a chat was shared with the reader.
  browserStorage("session")?.clear();
});
afterAll(async () => {
  // Drain scheduled React work before removing the DOM.
  await unregisterDomEnvironment();
});

const ANSWER = "Which clauses should the playbook cover?";

const evictBuilder = () => {
  setThreadActiveSkill(threadRef, builder);
  for (let index = 0; index < 51; index += 1) {
    setThreadActiveSkill(
      { scope: "global", threadId: toChatThreadId(`newer-${index}`) },
      builder,
    );
  }
  expect(
    useThreadActiveSkillStore.getState().skills[getChatThreadKey(threadRef)],
  ).toBeUndefined();
};

type SkillsResponse = WebApiRoutes["skills"]["get"]["response"][200];
const installedSkill = {
  updatedBy: null,
  id: toSafeId<"agentSkill">("00000000-0000-7000-8000-0000000051c1"),
  scope: "team",
  origin: "authored",
  slug: "summarise-lease",
  name: "Summarise a lease",
  description: "Summarise the key terms of a lease.",
  version: null,
  license: null,
  compatibility: null,
  sourceUrl: null,
  contentHash: "hash",
  copyVersion: "copy-1",
  publication: "published",
  enabled: true,
  icon: "cap",
  invocation: "auto",
  boundClientId: null,
  boundWorkspaceId: null,
  command: "summarise-lease",
  body: "Summarise the key terms of this lease.",
  userId: user.id,
  createdAt: "2026-01-01T00:00:00.000Z",
  usage: {
    uses: 0,
    people: 0,
    weekly: Array.from({ length: 13 }, () => 0),
    allTime: { uses: 0, lastUsedAt: null },
  },
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const satisfies SkillsResponse["installed"][number];

type QueueResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["queue"]["get"]["response"][200];

type ServeOptions = {
  aiAvailable?: boolean;
  thread?: ThreadResponse;
  /** A different release may answer with a meter outside the installed contract. */
  meterResponse?: { context: unknown };
  /** Holds the answer of the skills read until it settles. */
  skillsHeld?: Promise<null>;
  installed?: SkillsResponse["installed"];
  /** Whether the reader has lost the thread: its read then answers 404. */
  threadGone?: () => boolean;
  /** Who queued each message waiting in the chat, in queue order. */
  queuedBy?: readonly string[];
  /** What holds the chat's queue as each read of it asks; nothing unless set. */
  queueHold?: () => QueueResponse["hold"];
  /** Whether a send waits for the member's computer instead of starting. */
  holdSend?: () => void;
  /** The refusal every send answers with, as the API sends it. */
  refuseSend?: Record<string, unknown> & { status: number };
  /** When an answer breaks off after its first words; it finishes unless set. */
  answerBreaks?: Promise<undefined>;
  /** What the read of the page before the newest answers. */
  older?: OlderPageResponse;
  /** What a kept rewrite's read answers, as the API sends it. */
  rewrite?: unknown;
};

/** Each read of the chat's background work, by its path. */
const backgroundReads: string[] = [];
const threadReads = new Set<string>();

/** Each kept rewrite the page read, by its path. */
const rewriteReads: string[] = [];

/** Each fork the page asked for, by its body. */
const forks: unknown[] = [];
/** The memory router of the page last opened, to read where it went. */
let openedRouter: { state: { location: { pathname: string } } } | null = null;

/** The server: the saved builder thread, which never records a turn. */
const serveSavedBuilder = ({
  aiAvailable = true,
  thread = savedThread,
  meterResponse,
  installed = [],
  skillsHeld,
  threadGone = () => false,
  queuedBy = [],
  queueHold = () => null,
  holdSend,
  refuseSend,
  older,
  rewrite,
  answerBreaks,
}: ServeOptions = {}) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith(`/chat/threads/${threadRef.threadId}/messages`)) {
        requests.push(request);
        return threadGone()
          ? Response.json(
              { code: "not_found", message: "Chat thread not found" },
              { status: 404 },
            )
          : Response.json({ ...thread, ...meterResponse });
      }
      if (
        older !== undefined &&
        pathname.endsWith(`/chat/threads/${threadRef.threadId}/messages/older`)
      ) {
        return Response.json(older);
      }
      if (
        pathname.endsWith(`/chat/threads/${threadRef.threadId}/fork`) &&
        request.method === "POST"
      ) {
        const body: unknown = await request.json();
        forks.push(body);
        const newThreadId =
          typeof body === "object" &&
          body !== null &&
          "newThreadId" in body &&
          typeof body.newThreadId === "string"
            ? body.newThreadId
            : "missing";
        return Response.json({ threadId: newThreadId });
      }
      if (pathname.endsWith("/chat/tool-grants")) {
        return Response.json({ grants: [] });
      }
      // The API is on another origin than the page (the test setup's
      // default), so a chat file shows from the storage link it answers.
      const storedFile =
        /\/user-files\/(?<fileId>[^/]+)\/(?:content|thumbnail)$/u.exec(pathname)
          ?.groups?.["fileId"];
      if (
        storedFile !== undefined &&
        new URL(request.url).searchParams.get("delivery") === "link"
      ) {
        return Response.json({
          url: `https://documents.example.test/${storedFile}.png`,
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      }
      if (
        rewrite !== undefined &&
        pathname.includes(`/chat/threads/${threadRef.threadId}/messages/`) &&
        pathname.includes("/rewrites/")
      ) {
        rewriteReads.push(pathname);
        return Response.json(rewrite);
      }
      // An owner's chat with answers asks for its recap; it has none.
      if (pathname.endsWith(`/chat/threads/${threadRef.threadId}/recap`)) {
        return Response.json({ recap: null });
      }
      if (pathname.endsWith("/chat") && request.method === "POST") {
        const body: unknown = await request.json();
        sends.push(body);
        if (holdSend !== undefined) {
          holdSend();
          return Response.json({ queued: true }, { status: 202 });
        }
        if (refuseSend !== undefined) {
          const { status, ...refusal } = refuseSend;
          return Response.json(refusal, { status });
        }
        if (
          typeof body !== "object" ||
          body === null ||
          !("runId" in body) ||
          typeof body.runId !== "string"
        ) {
          throw new TypeError("Expected the page to send a chat runId");
        }
        const answerId = `answer-${sends.length}`;
        await answerBreaks;
        const events = [
          {
            type: EventType.RUN_STARTED,
            runId: body.runId,
            threadId: threadRef.threadId,
            timestamp: 1_791_633_600_000,
          },
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: answerId,
            role: "assistant",
            timestamp: 1_791_633_600_000,
          },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: answerId,
            delta: ANSWER,
            timestamp: 1_791_633_600_000,
          },
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: answerId,
            timestamp: 1_791_633_600_000,
          },
          answerBreaks === undefined
            ? {
                type: EventType.RUN_FINISHED,
                runId: body.runId,
                threadId: threadRef.threadId,
                timestamp: 1_791_633_600_000,
                finishReason: "stop",
              }
            : {
                type: EventType.RUN_ERROR,
                runId: body.runId,
                threadId: threadRef.threadId,
                timestamp: 1_791_633_600_000,
                message: "unknown",
                code: "unknown",
              },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      }
      if (
        pathname.endsWith(
          `/chat/threads/${threadRef.threadId}/suggested-prompts`,
        )
      ) {
        threadReads.add("suggested-prompts");
        return Response.json({
          prompts: [],
          absence: { type: "not_for_this_chat" },
        } satisfies WebApiRoutes["chat"]["threads"][":threadId"]["suggested-prompts"]["post"]["response"][200]);
      }
      if (pathname.endsWith("/organization-settings/letterhead")) {
        return Response.json({
          configured: false,
          revision: "none",
        } satisfies WebApiRoutes["organization-settings"]["letterhead"]["get"]["response"][200]);
      }
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(
          aiAvailable ? aiAvailableResponse() : aiUnavailableResponse(),
        );
      }
      if (pathname.endsWith("/skills")) {
        await skillsHeld;
        return Response.json({
          builtIn: [],
          installed,
          canManageTeam: false,
          limit: 100,
          nextCursor: null,
        } satisfies SkillsResponse);
      }
      if (pathname.endsWith("/mcp/connections")) {
        return Response.json({
          connections: [],
        } satisfies WebApiRoutes["mcp"]["connections"]["get"]["response"][200]);
      }
      if (pathname.endsWith("/mcp/connectors")) {
        return Response.json({
          canManageCustomConnectors: false,
          connectors: [],
          nativeTools: [],
        } satisfies WebApiRoutes["mcp"]["connectors"]["get"]["response"][200]);
      }
      if (pathname.endsWith("/chat/skill-availability")) {
        return Response.json({
          unavailable: [],
          unavailableHere: [],
          catalogIds: installed.map(({ id }) => id),
        });
      }
      // The composer's where chip: this member runs no turns on a computer.
      if (pathname.endsWith("/chat/local-runners")) {
        return Response.json({ status: "hidden", maxApprovals: "full_auto" });
      }
      // Nothing of this chat runs in the background on a computer.
      if (
        pathname.endsWith(
          `/chat/threads/${threadRef.threadId}/background-tasks`,
        )
      ) {
        backgroundReads.push(pathname);
        return Response.json({
          count: 0,
          stop: "unavailable",
        } satisfies WebApiRoutes["chat"]["threads"][":threadId"]["background-tasks"]["get"]["response"][200]);
      }
      // Nobody has commented on the chat.
      if (
        pathname.endsWith(`/chat/threads/${threadRef.threadId}/comments`) &&
        request.method === "GET"
      ) {
        return Response.json({ items: [], nextCursor: null });
      }
      // The open chat keeps itself read.
      if (
        pathname.endsWith(`/chat/threads/${threadRef.threadId}/read-state`) &&
        request.method === "PATCH"
      ) {
        return Response.json({ readState: "read" });
      }
      // The organization, whose member list names who queued each message.
      if (pathname.endsWith("/api/auth/organization/get-full-organization")) {
        return Response.json({
          id: user.activeOrganizationId,
          invitations: [],
          members: [
            {
              id: "membership-reader",
              organizationId: user.activeOrganizationId,
              role: "member",
              userId: user.id,
              user: { email: user.email, image: null, name: user.name },
            },
          ],
        });
      }
      if (pathname.startsWith("/api/auth/")) {
        return Response.json(null);
      }
      // What waits in the chat's queue: nothing, unless the test queues it.
      if (
        pathname.endsWith(`/chat/threads/${threadRef.threadId}/queue`) &&
        request.method === "GET"
      ) {
        threadReads.add("queue");
        return Response.json({
          hold: queueHold(),
          items: queuedBy.map((senderUserId, index) => ({
            attachmentCount: 0,
            createdAt: "2026-10-10T12:00:02.000Z",
            id: `00000000-0000-7000-8000-0000000000e${index}`,
            position: index + 1,
            preview: `Queued by ${senderUserId}`,
            refusalCode: null,
            revision: 0,
            runTarget: null,
            senderUserId,
            sendMode: "raw-override",
          })),
        });
      }
      const dictation = chatDictationModels(pathname, request);
      if (dictation !== undefined) {
        return dictation;
      }
      unexpected.push(pathname);
      return Response.json(
        { message: `Unexpected page test request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
};

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
  // The signed-in layout reads these before any page draws.
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    localAgentsSettings("enabled"),
  );
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { workspaces: [], features: { timeBilling: false } },
  );
  return client;
};

const draftPrompt = (text: string) => {
  useChatDraftStore
    .getState()
    .insertInlineContent(getChatThreadKey(threadRef), [{ type: "text", text }]);
};

/**
 * The mounted thread page after its availability read settles. The owner's
 * page is ready once its composer shows; a reader's, once the line that
 * stands in for the composer does.
 */
const openThreadPage = async (
  client: InstanceType<typeof QueryClient>,
  { ready = "composer" }: { ready?: "composer" | "reader" | "ended" } = {},
) => {
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat/$threadId",
    component: () => (
      <ChatEditorProvider>
        {/* The shell's header, which the page publishes its actions into. */}
        <header>
          <ChromeHeaderActionsSlot />
        </header>
        <ChatThreadPage threadRef={threadRef} />
      </ChatEditorProvider>
    ),
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({
      initialEntries: [`/chat/${threadRef.threadId}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  openedRouter = appRouter;
  const ui = testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <AIAvailabilityProvider>
                <router.RouterProvider router={appRouter} />
              </AIAvailabilityProvider>
              {/* Where a refused send says why, with its way out. */}
              <ToastProvider closeLabel="Close notification" />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  if (ready === "composer") {
    await ui.findByRole("textbox");
  } else if (ready === "ended") {
    await testing.waitFor(() =>
      expect(
        ui.container.querySelector("[data-chat-thread-gone]") !== null,
      ).toBe(true),
    );
  } else {
    await testing.waitFor(() =>
      expect(
        ui.container.querySelector("[data-chat-reader-footer]") !== null,
      ).toBe(true),
    );
  }
  await testing.waitFor(() =>
    expect(
      client.getQueryState(
        aiAvailabilityOptions({
          organizationId: user.activeOrganizationId,
          userId: user.id,
        }).queryKey,
      )?.status,
    ).toBe("success"),
  );
  return ui;
};

const send = async (ui: ReturnType<typeof testing.render>, count: number) => {
  await testing.waitFor(() =>
    expect(
      isDisabledControl(
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      ),
    ).toBe(false),
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.sendPrompt }),
    );
  });
  await testing.waitFor(() => {
    expect(unexpected).toEqual([]);
    expect(sends).toHaveLength(count);
  });
};

/** The key the page reads a thread under before it knows the skill. */
const pageThreadKey = chatThreadOptions({
  activeOrganizationId: user.activeOrganizationId,
  key: threadRef,
  context: { allowMissingThread: true },
}).queryKey;

test("reopening an evicted builder on the thread page restores its skill for the next send", async () => {
  evictBuilder();
  serveSavedBuilder();
  const client = createClient();
  draftPrompt("Continue building the playbook");

  const ui = await openThreadPage(client);
  const plainThread: unknown = client.getQueryData(pageThreadKey);
  expect(plainThread).toMatchObject({
    activeSkill: builder,
    threadExists: true,
  });
  expect(requests).toHaveLength(1);
  expect(
    useThreadActiveSkillStore.getState().skills[getChatThreadKey(threadRef)],
  ).toBeUndefined();

  await send(ui, 1);
  expect(sends.at(0)).toMatchObject({
    forwardedProps: { activeSkill: builder, threadId: threadRef.threadId },
  });
  expect(unexpected).toEqual([]);
});

// The builder's chat runs under the thread entry the page reads, so the
// two live and go together: once that entry is dropped, a reopened page
// shows the server's thread, not the chat of the entry that was dropped.
test("an evicted builder's chat lives and goes with the thread entry the page reads", async () => {
  evictBuilder();
  serveSavedBuilder();
  const client = createClient();
  draftPrompt("Continue building the playbook");

  const firstVisit = await openThreadPage(client);
  await send(firstVisit, 1);
  await testing.waitFor(() =>
    expect(firstVisit.queryByText(ANSWER) === null).toBe(false),
  );
  expect(
    client
      .getQueryCache()
      .find({ queryKey: pageThreadKey, exact: true })
      ?.getObserversCount(),
  ).toBeGreaterThan(0);
  firstVisit.unmount();

  // The server never saved that turn, so the thread it serves is empty.
  client.removeQueries({ queryKey: pageThreadKey, exact: true });
  const readsBefore = requests.length;
  draftPrompt("Start over");
  const secondVisit = await openThreadPage(client);
  expect(requests).toHaveLength(readsBefore + 1);
  expect(secondVisit.queryByText(ANSWER)).toBeNull();

  await send(secondVisit, 2);
  expect(sends.at(1)).toMatchObject({
    forwardedProps: { activeSkill: builder, threadId: threadRef.threadId },
  });
  expect(unexpected).toEqual([]);
});

test("unavailable AI blocks sending and preserves the draft until availability recovers", async () => {
  serveSavedBuilder({ aiAvailable: false });
  const client = createClient();
  const prompt = "Summarise the indemnity clause";
  draftPrompt(prompt);

  const ui = await openThreadPage(client);
  const textbox = ui.getByRole("textbox");
  expect(textbox.textContent).toBe(prompt);

  const sendButton = ui.getByRole("button", { name: messages.chat.sendPrompt });
  expect(sendButton.getAttribute("aria-disabled")).toBe("true");
  expect(textbox.getAttribute("contenteditable")).toBe("true");
  await testing.act(async () => {
    testing.fireEvent.click(sendButton);
    testing.fireEvent.keyDown(textbox, { key: "Enter" });
  });
  expect(ui.queryByRole("dialog")).toBeNull();
  expect(sends).toEqual([]);
  expect(unexpected).toEqual([]);
  expect(textbox.textContent).toBe(prompt);
  expect(
    useChatDraftStore.getState().getDraft(getChatThreadKey(threadRef))?.doc
      .content,
  ).toEqual([{ type: "paragraph", content: [{ type: "text", text: prompt }] }]);

  serveSavedBuilder();
  await testing.act(async () => {
    await client.invalidateQueries({
      queryKey: aiAvailabilityOptions({
        organizationId: user.activeOrganizationId,
        userId: user.id,
      }).queryKey,
      exact: true,
    });
  });
  expect(ui.getByRole("textbox")).toBe(textbox);
  expect(textbox.textContent).toBe(prompt);
  await send(ui, 1);
  expect(sends.at(0)).toMatchObject({
    messages: [{ content: `<p>${prompt}</p>`, role: "user" }],
  });
  expect(unexpected).toEqual([]);
});

const builderCopy = messages.knowledge.agentSkills.builtIn.playbookBuilder;
const openingPrompts = Object.values(builderCopy.openingPrompts);

test("an empty chat with an active skill introduces that skill in place of the general prompts", async () => {
  serveSavedBuilder({ installed: [installedSkill] });
  const client = createClient();
  const ui = await openThreadPage(client);

  expect(ui.getByRole("heading", { name: builderCopy.name }).textContent).toBe(
    builderCopy.name,
  );
  expect(ui.getByText(builderCopy.description)).toBeDefined();
  expect(openingPrompts).toHaveLength(3);
  for (const prompt of openingPrompts) {
    expect(
      ui.getByRole("button", { name: new RegExp(prompt.name, "u") }),
    ).toBeDefined();
  }
  // The general prompts come from the skills list; wait for it to load.
  await testing.waitFor(() =>
    expect(
      client.getQueryState(
        skillsOptions(user.activeOrganizationId, user.id).queryKey,
      )?.status,
    ).toBe("success"),
  );
  expect(ui.queryByText(installedSkill.name)).toBeNull();

  const [first] = openingPrompts;
  if (first === undefined) {
    throw new Error("Expected an opening prompt");
  }
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: new RegExp(first.name, "u") }),
    );
  });
  expect(ui.getByRole("textbox").textContent).toBe(first.body);
  expect(sends).toEqual([]);
  expect(unexpected).toEqual([]);
});

test("an empty chat without a skill keeps the general prompts", async () => {
  serveSavedBuilder({
    installed: [installedSkill],
    thread: { ...savedThread, activeSkill: null },
  });
  const ui = await openThreadPage(createClient());

  expect(await ui.findByText(installedSkill.name)).toBeDefined();
  expect(ui.queryByRole("heading", { name: builderCopy.name })).toBeNull();
  expect(
    ui.getByRole("heading", { name: messages.chat.threadGreeting }),
  ).toBeDefined();
  expect(
    ui.getByRole("textbox", { name: messages.chat.placeholder }),
  ).toBeDefined();
  for (const prompt of openingPrompts) {
    expect(ui.queryByText(prompt.name)).toBeNull();
  }
  expect(unexpected).toEqual([]);
});

test("an empty chat shows what stands below its suggestions only once they are read", async () => {
  const skills = Promise.withResolvers<null>();
  serveSavedBuilder({
    installed: [installedSkill],
    skillsHeld: skills.promise,
    thread: { ...savedThread, activeSkill: null },
  });
  const ui = await openThreadPage(createClient());

  expect(ui.getByRole("textbox")).toBeDefined();
  expect(ui.queryByText(installedSkill.name)).toBeNull();
  expect(ui.queryByText(messages.guides.nudge.body)).toBeNull();

  skills.resolve(null);
  expect(await ui.findByText(installedSkill.name)).toBeDefined();
  expect(ui.getByText(messages.guides.nudge.body)).toBeDefined();
  expect(unexpected).toEqual([]);
});

test("a chat with messages offers New chat once, in the page header, and not again under the composer", async () => {
  serveSavedBuilder({ thread: { ...savedThread, activeSkill: null } });
  const ui = await openThreadPage(createClient());
  draftPrompt("Which clauses does the lease cover?");
  await send(ui, 1);
  await ui.findByText(ANSWER);

  const header = ui.container.querySelector("header");
  if (header === null) {
    throw new Error("Expected the shell header to render");
  }
  await testing.waitFor(() =>
    expect(
      testing.within(header).queryAllByRole("link", {
        name: messages.chat.newChat,
      }).length,
    ).toBe(1),
  );
  expect(
    ui.queryAllByRole("button", { name: messages.chat.newChat }).length,
  ).toBe(0);
  expect(unexpected).toEqual([]);
});

test("a chat whose comments and people cannot be read stays readable and answers", async () => {
  serveSavedBuilder({ thread: { ...savedThread, activeSkill: null } });
  const served = globalThis.fetch;
  const refused: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const read = /\/chat\/threads\/[^/]+\/(comments|people)$/u.exec(
        new URL(request.url).pathname,
      );
      if (read?.[1] === undefined) {
        return await served(request);
      }
      refused.push(read[1]);
      // A refusal the reads do not try again.
      return Response.json({ message: "Refused" }, { status: 409 });
    },
    { preconnect: previousFetch.preconnect },
  );
  const ui = await openThreadPage(createClient());
  draftPrompt("Which clauses does the lease cover?");
  await send(ui, 1);
  await ui.findByText(ANSWER);
  await ui.findByText(messages.tasks.commentsLoadFailed);

  // Opening the box asks whom it can name; that read fails too.
  const [comment] = await ui.findAllByRole("button", {
    name: messages.folio.comment,
  });
  if (comment === undefined) {
    throw new Error("Expected a comment button");
  }
  await testing.act(async () => {
    testing.fireEvent.click(comment);
  });
  await testing.waitFor(() => expect(refused).toContain("people"));
  ui.getByText(ANSWER);
  ui.getByText(messages.chat.comments.onlyPeople);
  expect(unexpected).toEqual([]);
});

test("the chat header has no history button of its own: the title's switcher reaches the history", async () => {
  serveSavedBuilder({ thread: { ...savedThread, activeSkill: null } });
  const ui = await openThreadPage(createClient());

  const header = ui.container.querySelector("header");
  if (header === null) {
    throw new Error("Expected the shell header to render");
  }
  // The header's actions have landed once its New chat shows.
  await testing.waitFor(() =>
    expect(header.textContent.includes(messages.chat.newChat)).toBe(true),
  );
  expect(header.querySelector('a[href="/chat/history"]')).toBeNull();
  expect(
    testing.within(header).queryAllByRole("button", {
      name: messages.common.history,
    }).length,
  ).toBe(0);
  expect(unexpected).toEqual([]);
});

const QUESTION_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000c1",
);
const ANSWER_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000c2",
);

const OWNER_PERSON = {
  type: "member" as const,
  id: "00000000-0000-7000-8000-0000000000b1",
  name: "Klára Dvořáková",
  image: null,
};

/** The chat as someone it was shared with reads it: a question and its answer. */
const sharedThread = (via: "member" | "matter") =>
  ({
    ...savedThread,
    access: {
      type: "participant" as const,
      role: "view" as const,
      owner: OWNER_PERSON,
      via,
    },
    activeSkill: null,
    // A shared thread names its owner and who asked each question.
    authorship: {
      type: "members" as const,
      owner: OWNER_PERSON,
      authors: [
        {
          messageId: QUESTION_ID,
          author: OWNER_PERSON,
          edit: null,
          rewrite: null,
        },
        {
          messageId: ANSWER_ID,
          author: OWNER_PERSON,
          edit: null,
          rewrite: null,
        },
      ],
    },
    lastActivityAt: "2026-10-10T12:00:01.000Z",
    messages: [
      {
        createdAt: "2026-10-10T12:00:00.000Z",
        edited: false,
        id: QUESTION_ID,
        revision: 0,
        parts: [
          { content: "Which clauses does the lease cover?", type: "text" },
        ],
        role: "user",
      },
      {
        createdAt: "2026-10-10T12:00:01.000Z",
        edited: false,
        id: ANSWER_ID,
        revision: 0,
        parts: [{ content: ANSWER, type: "text" }],
        role: "assistant",
      },
    ],
  }) satisfies ThreadResponse;

const { source: _estimate, ...legacyContext } = savedThread.context;
for (const [scenario, context] of Object.entries({
  "a missing source": legacyContext,
  "an unfamiliar source": { ...legacyContext, source: "future-meter" },
  "a zero trigger": { ...savedThread.context, triggerTokens: 0 },
  "an incomplete estimate": { ...savedThread.context, breakdown: null },
  "an incomplete harness report": {
    source: "harness",
    reported: { usedTokens: 25 },
  },
})) {
  test(`context meter keeps the conversation usable with ${scenario}`, async () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    try {
      serveSavedBuilder({
        thread: {
          ...savedThread,
          activeSkill: null,
          messages: sharedThread("member").messages,
        },
        meterResponse: { context },
      });
      const client = createClient();
      const ui = await openThreadPage(client);
      await ui.findByText(ANSWER);
      expect(client.getQueryData(pageThreadKey)?.context).toBeNull();
      expect(
        ui.getByRole("status", {
          name: messages.chat.contextMeter.triggerLabel.replace(
            "{percent}",
            "0",
          ),
        }).dataset["source"],
      ).toBeUndefined();
      const prompt = "Which obligations survive termination?";
      draftPrompt(prompt);
      await send(ui, 1);
      expect(sends.at(0)).toMatchObject({
        messages: [{ content: `<p>${prompt}</p>`, role: "user" }],
      });
      expect(
        capture.mock.calls.some(
          ([, options]) =>
            options.fingerprintKey === "chat-context-meter:invalid-response",
        ),
      ).toBe(true);
      expect(JSON.stringify(capture.mock.calls)).not.toContain("future-meter");
    } finally {
      capture.mockRestore();
    }
  });
}

for (const { context, display, percent } of [
  {
    context: {
      ...savedThread.context,
      estimatedTokens: 16_000,
      breakdown: {
        ...savedThread.context.breakdown,
        conversationTokens: 16_000,
      },
    },
    display: "estimate",
    percent: 25,
  },
  {
    context: {
      source: "harness",
      reported: { usedTokens: 6000, windowTokens: 10_000 },
    },
    display: "reported",
    percent: 60,
  },
] as const satisfies readonly {
  context: ThreadResponse["context"];
  display: string;
  percent: number;
}[]) {
  test(`context meter renders the ${display} usage with additive fields`, async () => {
    serveSavedBuilder({
      thread: { ...savedThread, activeSkill: null, context },
      meterResponse: { context: { ...context, additionalInfo: "newer API" } },
    });
    const client = createClient();
    const ui = await openThreadPage(client);
    const meter = await ui.findByRole("button", {
      name: messages.chat.contextMeter.triggerLabel.replace("{percent}", () =>
        String(percent),
      ),
    });
    expect(meter.dataset["source"]).toBe(display);
    deepStrictEqual(client.getQueryData(pageThreadKey)?.context, context);
  });
}

/** Every control on the page that would change the chat, by its name. */
const OWNER_ONLY_CONTROLS = [
  messages.chat.sendPrompt,
  messages.chat.stopResponse,
  messages.chat.editMessage,
  messages.common.regenerate,
  messages.chat.share.action,
  messages.chat.share.shared,
];

test("a reader of a shared chat reads it with no control that would change it", async () => {
  serveSavedBuilder({ thread: sharedThread("member") });
  const ui = await openThreadPage(createClient(), { ready: "reader" });
  await ui.findByText(ANSWER);

  expect(ui.queryAllByRole("textbox").length).toBe(0);
  const offered = OWNER_ONLY_CONTROLS.filter(
    (name) => ui.queryAllByRole("button", { name }).length > 0,
  );
  expect(offered).toEqual([]);
  expect(ui.container.textContent).toContain(
    messages.chat.share.readerFooter.replace("{name}", () => OWNER_PERSON.name),
  );
  const header = ui.container.querySelector("header");
  if (header === null) {
    throw new Error("Expected the shell header to render");
  }
  expect(header.textContent).toContain(messages.folio.viewOnly);
  expect(
    testing.within(header).queryAllByRole("button", {
      name: messages.chat.share.leave,
    }).length,
  ).toBe(1);
  expect(sends).toEqual([]);
  expect(unexpected).toEqual([]);
});

const computerAwayHold = {
  reason: CHAT_QUEUE_HOLD_REASON.computerAway,
  refusalCode: null,
  queuedMessageId: null,
  turnId: null,
} satisfies QueueResponse["hold"];

const expiredHold = {
  reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
  refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
  queuedMessageId: toSafeId<"chatMessage">(
    "00000000-0000-7000-8000-0000000000e0",
  ),
  turnId: null,
} satisfies QueueResponse["hold"];

/** The chat's first message waits in its queue: no message is stored yet. */
const waitingFirstMessage = { ...savedThread, activeSkill: null };

for (const { hold, notice, name } of [
  {
    name: "waits for the computer",
    hold: computerAwayHold,
    notice: messages.chat.queue.heldComputerAway,
  },
  {
    name: "waited 3 days in vain",
    hold: expiredHold,
    notice: messages.chat.queue.heldComputerAwayExpired,
  },
]) {
  test(`a chat opened while its first message ${name} shows that message, not the new-chat screen`, async () => {
    serveSavedBuilder({
      installed: [installedSkill],
      thread: waitingFirstMessage,
      queuedBy: [user.id],
      queueHold: () => hold,
    });
    const ui = await openThreadPage(createClient());

    expect(await ui.findByText(`Queued by ${user.id}`)).toBeTruthy();
    expect(ui.getByText(notice)).toBeTruthy();
    expect(
      ui.getByRole("button", { name: messages.chat.queue.resume }),
    ).toBeTruthy();
    // What an empty chat offers (see "keeps the general prompts").
    expect(ui.queryByText(installedSkill.name)).toBeNull();
    expect(unexpected).toEqual([]);
  });
}

test("a first message the server holds shows as waiting without a reload", async () => {
  const queuedBy: string[] = [];
  let hold: QueueResponse["hold"] = null;
  const stored = { ...waitingFirstMessage, threadExists: false };
  const thread: ThreadResponse = stored;
  serveSavedBuilder({
    thread,
    queuedBy,
    queueHold: () => hold,
    holdSend: () => {
      queuedBy.push(user.id);
      hold = computerAwayHold;
      thread.threadExists = true;
    },
  });
  draftPrompt("Run later");
  markChatStartedHere(threadRef.threadId);
  const ui = await openThreadPage(createClient());
  expect(ui.queryByText(`Queued by ${user.id}`)).toBeNull();

  await send(ui, 1);

  expect(await ui.findByText(`Queued by ${user.id}`)).toBeTruthy();
  expect(ui.getByText(messages.chat.queue.heldComputerAway)).toBeTruthy();
  expect(unexpected).toEqual([]);
});

/** The same chat for someone it was shared with to co-work in. */
const coworkThread = () =>
  ({
    ...sharedThread("member"),
    access: { ...sharedThread("member").access, role: "cowork" as const },
  }) satisfies ThreadResponse;

const OTHER_COWORKER_ID = "00000000-0000-7000-8000-0000000000b2";

test("a co-worker sends as themselves and acts only on their own queued message", async () => {
  serveSavedBuilder({
    thread: coworkThread(),
    queuedBy: [user.id, OTHER_COWORKER_ID],
  });
  const ui = await openThreadPage(createClient());
  await ui.findByText(`Queued by ${OTHER_COWORKER_ID}`);

  expect(threadReads).toEqual(new Set(["queue"]));
  // The composer is theirs, and says whom the message goes in as.
  expect(ui.getAllByRole("textbox").length).toBeGreaterThan(0);
  const notice = ui.container.querySelector(
    "[data-chat-shared-context-notice]",
  );
  expect(notice?.textContent).toContain(
    messages.chat.share.sendsAs.replace("{name}", () => user.name),
  );
  expect(notice?.textContent).toContain(
    messages.chat.share.personalContextOffShort,
  );
  // What that leaves out opens under the line from its info button.
  expect(notice?.textContent).not.toContain(
    messages.chat.share.personalContextOff,
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", {
        name: messages.chat.share.personalContextDetails,
      }),
    );
  });
  expect(notice?.textContent).toContain(messages.chat.share.personalContextOff);
  // The notice is laid out in the composer's tray, after the composer box,
  // in flow: the tray's veil backs it and the transcript clears it, so the
  // queued messages above can never run under it.
  const tray = ui.container.querySelector("[data-composer-tray]");
  const box = ui.getAllByRole("textbox").at(0);
  if (tray === null || notice === null || box === undefined) {
    throw new Error("Expected the composer tray, its box and the notice");
  }
  const inTrayOrder = [...tray.querySelectorAll("*")];
  expect(inTrayOrder.indexOf(box)).toBeGreaterThan(-1);
  expect(inTrayOrder.indexOf(box)).toBeLessThan(inTrayOrder.indexOf(notice));
  const queued = ui.getByText(`Queued by ${OTHER_COWORKER_ID}`);
  expect(tray.contains(queued)).toBe(false);
  // Its placeholder offers no "/" menu: the skills are the owner's.
  expect(ui.container.innerHTML).toContain(
    messages.chat.share.coworkPlaceholder,
  );
  expect(ui.container.innerHTML).not.toContain(messages.chat.placeholder);
  // The chat's settings stay its owner's: no share control, no footer.
  expect(
    ui.queryAllByRole("button", { name: messages.chat.share.action }).length,
  ).toBe(0);
  expect(ui.container.querySelector("[data-chat-reader-footer]")).toBeNull();
  const header = ui.container.querySelector("header");
  expect(header?.textContent).toContain(messages.chat.share.roleCowork);
  // Only their own waiting message can be sent now; the other co-worker's
  // shows who queued it and offers nothing.
  expect(
    ui.queryAllByRole("button", { name: messages.chat.sendQueuedMessageNow })
      .length,
  ).toBe(1);
  expect(unexpected).toEqual([]);
});

/** The labels the composer's (+) menu offers, once opened. */
const plusMenuLabels = async (ui: ReturnType<typeof testing.render>) => {
  const trigger = ui.getByRole("button", {
    name: messages.chat.composerMenu.open,
  });
  // The menu opens on a mouse press, as a pointer opens it.
  await testing.act(async () => {
    testing.fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 });
    testing.fireEvent.mouseDown(trigger, { button: 0 });
    testing.fireEvent.click(trigger);
  });
  // The popup renders outside the page's container.
  await testing.screen.findByRole("menu");
  return testing.screen
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
};

test("the thread's skill, model and connectors stay its owner's to choose", async () => {
  // The API runs a co-worker's message on the thread's stored skill and
  // model, so their composer offers neither, nor the connector menu.
  serveSavedBuilder({ thread: coworkThread() });
  const coworker = await openThreadPage(createClient());
  await coworker.findByText(ANSWER);
  const offered = await plusMenuLabels(coworker);
  for (const ownerOnly of [
    messages.chat.landing.skills,
    messages.chat.composerMenu.models,
    messages.chat.composerMenu.mcpServers,
  ]) {
    expect(offered.some((label) => label.includes(ownerOnly))).toBe(false);
  }
  expect(
    offered.some((label) => label.includes(messages.chat.composerMenu.context)),
  ).toBe(true);
  expect(unexpected).toEqual([]);
});

test("a co-worker whose message would bring in a locked matter can continue in their own chat", async () => {
  serveSavedBuilder({
    thread: coworkThread(),
    refuseSend: {
      status: 409,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked,
      message: "Someone in this chat cannot open a matter this message needs.",
      matters: [
        { id: "00000000-0000-7000-8000-00000000d0a9", name: "Harbour lease" },
      ],
    },
  });
  draftPrompt("Compare it with the harbour lease");
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);
  await send(ui, 1);

  // The notice names the matter and says to ask the owner; its action is
  // the same copy a viewer makes.
  await testing.screen.findByText(
    messages.errors.apiCodes.chatShareScopeLockedMatters.replace(
      "{matters}",
      () => "Harbour lease",
    ),
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      testing.screen.getByRole("button", {
        name: messages.chat.share.continueInOwnChat,
      }),
    );
  });
  await testing.waitFor(() => expect(forks).toHaveLength(1));
  await testing.act(async () => stellaToast.dismiss());
  expect(unexpected).toEqual([]);
});

// What a send is refused for can be an earlier attempt of its own, whose
// answer was lost.
test.each([
  { name: "is queued", lost: 0, queuedMessages: 1 },
  {
    name: "whose first attempt was lost is not queued",
    lost: 1,
    queuedMessages: 0,
  },
])(
  "a send refused because a turn runs $name",
  async ({ lost, queuedMessages }) => {
    const words = "Compare it with the harbour lease";
    serveSavedBuilder({ thread: coworkThread() });
    const served = globalThis.fetch;
    let attempts = 0;
    const queued: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (request.method === "POST" && pathname.endsWith("/v1/chat")) {
          attempts += 1;
          if (attempts <= lost) {
            throw new TypeError("Failed to fetch");
          }
          return Response.json(
            {
              code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnRunning,
              message: "A turn of this chat still runs.",
            },
            { status: 409 },
          );
        }
        if (request.method === "POST" && pathname.endsWith("/queue")) {
          queued.push(await request.json());
          return Response.json({
            item: {
              attachmentCount: 0,
              createdAt: "2026-10-10T12:00:06.000Z",
              id: "00000000-0000-7000-8000-0000000000e9",
              position: 1,
              preview: words,
              refusalCode: null,
              revision: 0,
              runTarget: null,
              senderUserId: user.id,
              sendMode: "raw-override",
            },
          });
        }
        return await served(request);
      },
      { preconnect: previousFetch.preconnect },
    );
    draftPrompt(words);
    const ui = await openThreadPage(createClient());
    await ui.findByText(ANSWER);
    await pressWhenEnabled(() =>
      ui.getByRole("button", {
        name: messages.chat.sendPrompt,
      }),
    );

    if (lost === 0) {
      await testing.waitFor(() => expect(queued).toHaveLength(queuedMessages));
    } else {
      // The lost response leaves delivery uncertain even after a conflict.
      await testing.screen.findByText(messages.chat.sendDraftUnknown);
      expect(
        testing.screen.queryByText(messages.errors.api.conflict),
      ).toBeNull();
      // The composer holds the message again.
      await ui.findByText(words);
      expect(queued).toHaveLength(queuedMessages);
    }
    expect(attempts).toBe(lost + 1);
    await testing.act(async () => stellaToast.dismiss());
    expect(unexpected).toEqual([]);
  },
);

test("a message whose every answer is lost may have arrived, as its notice says", async () => {
  const words = "Compare it with the harbour lease";
  serveSavedBuilder({ thread: coworkThread() });
  const served = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname.endsWith("/v1/chat")) {
        throw new TypeError("Failed to fetch");
      }
      return await served(request);
    },
    { preconnect: previousFetch.preconnect },
  );
  draftPrompt(words);
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );

  await testing.screen.findByText(messages.chat.sendDraftUnknown);
  expect(
    testing.screen.queryByText(messages.chat.sendErrorConnectionFailed),
  ).toBeNull();
  await ui.findByText(words);
  await testing.act(async () => stellaToast.dismiss());
  expect(unexpected).toEqual([]);
});

/** The signed-in member as a shared thread names them. */
const SELF_PERSON = {
  type: "member" as const,
  id: user.id,
  name: user.name,
  image: null,
};

/** The shared chat, its one turn sent by `sender`, as `access` reaches it. */
const turnBy = (
  sender: typeof OWNER_PERSON | typeof SELF_PERSON,
  access: "owner" | "cowork",
) =>
  ({
    ...coworkThread(),
    access:
      access === "owner"
        ? { type: "owner" as const, sharing: "shared" as const }
        : coworkThread().access,
    authorship: {
      type: "members" as const,
      owner: access === "owner" ? SELF_PERSON : OWNER_PERSON,
      authors: [
        { messageId: QUESTION_ID, author: sender, edit: null, rewrite: null },
        { messageId: ANSWER_ID, author: sender, edit: null, rewrite: null },
      ],
    },
  }) satisfies ThreadResponse;

/** Editing the owner's message, as its pencil names the edit. */
const EDIT_OWNERS_MESSAGE = messages.chat.share.editOthersMessage.replace(
  "{name}",
  () => OWNER_PERSON.name,
);

/** The rewrite actions the page offers on the chat's one turn. */
const turnActions = async (thread: ThreadResponse) => {
  serveSavedBuilder({ thread });
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);
  const offered = [
    messages.common.regenerate,
    messages.chat.editMessage,
    EDIT_OWNERS_MESSAGE,
  ].filter((name) => ui.queryAllByRole("button", { name }).length > 0);
  expect(unexpected).toEqual([]);
  testing.cleanup();
  return offered;
};

test("any writer may answer again or edit anyone's message, the edit naming whose it is", async () => {
  // On another person's turn, the owner and a co-worker alike get retry and
  // an edit that says it changes someone else's message.
  expect(await turnActions(turnBy(OWNER_PERSON, "owner"))).toEqual([
    messages.common.regenerate,
    EDIT_OWNERS_MESSAGE,
  ]);
  expect(await turnActions(turnBy(OWNER_PERSON, "cowork"))).toEqual([
    messages.common.regenerate,
    EDIT_OWNERS_MESSAGE,
  ]);
  // On their own turn, the plain edit.
  expect(await turnActions(turnBy(SELF_PERSON, "owner"))).toEqual([
    messages.common.regenerate,
    messages.chat.editMessage,
  ]);
  expect(await turnActions(turnBy(SELF_PERSON, "cowork"))).toEqual([
    messages.common.regenerate,
    messages.chat.editMessage,
  ]);
});

/** The owner's question as it stood before the co-worker edited it. */
const ORIGINAL_QUESTION = "Which consents does the lease need?";

const REWRITE_ID = "00000000-0000-7000-8000-0000000000d1";

const COWORKER_PERSON = {
  type: "member" as const,
  id: "00000000-0000-7000-8000-0000000000b2",
  name: "Tomáš Beneš",
  image: null,
};

/** The chat after the co-worker edited the owner's question and it ran. */
const editedByCoworker = (role: "view" | "cowork") =>
  ({
    ...coworkThread(),
    access: { ...coworkThread().access, role },
    authorship: {
      type: "members" as const,
      owner: OWNER_PERSON,
      authors: [
        {
          messageId: QUESTION_ID,
          author: OWNER_PERSON,
          edit: {
            rewriteId: REWRITE_ID,
            editor: COWORKER_PERSON,
            editedAt: "2026-10-10T12:05:00.000Z",
          },
          rewrite: {
            rewriteId: REWRITE_ID,
            kind: "edit" as const,
            editor: COWORKER_PERSON,
            editedAt: "2026-10-10T12:05:00.000Z",
          },
        },
        {
          messageId: ANSWER_ID,
          author: COWORKER_PERSON,
          edit: null,
          rewrite: null,
        },
      ],
    },
  }) satisfies ThreadResponse;

const keptRewrite = {
  rewriteId: REWRITE_ID,
  kind: "edit",
  editor: COWORKER_PERSON,
  editedAt: "2026-10-10T12:05:00.000Z",
  previousRewriteId: null,
  replaced: {
    author: OWNER_PERSON,
    message: {
      id: QUESTION_ID,
      role: "user",
      createdAt: "2026-10-10T12:00:00.000Z",
      parts: [{ type: "text", content: ORIGINAL_QUESTION }],
    },
  },
  removed: [],
};

for (const role of CHAT_THREAD_PARTICIPANT_ROLES) {
  test(`a ${role === "view" ? "reader" : "co-worker"} sees who edited a message and what it said before`, async () => {
    rewriteReads.length = 0;
    serveSavedBuilder({ thread: editedByCoworker(role), rewrite: keptRewrite });
    const ui = await openThreadPage(
      createClient(),
      role === "view" ? { ready: "reader" } : {},
    );
    await ui.findByText(ANSWER);

    const note = await ui.findByText(
      messages.chat.share.editedBy.replace(
        "{name}",
        () => COWORKER_PERSON.name,
      ),
      { exact: false },
    );
    expect(note).toBeDefined();
    // The answer says it answers the co-worker's edit, not the owner.
    expect(ui.container.textContent).toContain(
      messages.chat.share.answeringEdit.replace(
        "{name}",
        () => COWORKER_PERSON.name,
      ),
    );

    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.share.seeOriginalMessage }),
    );
    await ui.findByText(ORIGINAL_QUESTION);
    expect(rewriteReads).toEqual([
      expect.stringContaining(
        `/messages/${QUESTION_ID}/rewrites/${REWRITE_ID}`,
      ),
    ]);
    testing.cleanup();
  });
}

const KEPT_IMAGE = "smlouva-podpis.png";
const KEPT_DOCUMENT = "kupni-smlouva.pdf";

/** The kept rewrite, its original message made of `parts`. */
const keptRewriteOf = (parts: readonly Record<string, unknown>[]) => ({
  ...keptRewrite,
  replaced: {
    ...keptRewrite.replaced,
    message: { ...keptRewrite.replaced.message, parts },
  },
});

const ORIGINALS_WITH_FILES = [
  {
    name: "an image alone",
    parts: [
      {
        type: "image",
        source: {
          type: "url",
          value: "stella://file::file_kept_image",
          mimeType: "image/png",
        },
        metadata: { filename: KEPT_IMAGE },
      },
    ],
    expectedAltTexts: [KEPT_IMAGE],
    expectedTexts: [],
  },
  {
    name: "a document beside its text",
    parts: [
      {
        type: "document",
        source: {
          type: "url",
          value: "stella://file::file_kept_document",
          mimeType: "application/pdf",
        },
        metadata: { filename: KEPT_DOCUMENT },
      },
      { type: "text", content: ORIGINAL_QUESTION },
    ],
    expectedAltTexts: [],
    expectedTexts: [ORIGINAL_QUESTION, KEPT_DOCUMENT],
  },
] as const;

for (const original of ORIGINALS_WITH_FILES) {
  test(`an original message shows its files as the chat did: ${original.name}`, async () => {
    serveSavedBuilder({
      thread: editedByCoworker("cowork"),
      rewrite: keptRewriteOf(original.parts),
    });
    const ui = await openThreadPage(createClient());
    await ui.findByText(ANSWER);

    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.share.seeOriginalMessage }),
    );
    for (const altText of original.expectedAltTexts) {
      expect(await ui.findByAltText(altText)).toBeDefined();
    }
    for (const text of original.expectedTexts) {
      expect(await ui.findByText(text)).toBeDefined();
    }
    expect(unexpected).toEqual([]);
    testing.cleanup();
  });
}

test("a co-worker's message on its way names them, and their composer keeps its placeholder", async () => {
  serveSavedBuilder({ thread: coworkThread() });
  draftPrompt("Which consents are still missing?");
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);
  await send(ui, 1);

  // The sent message shows its sender before any read names it.
  await testing.waitFor(() =>
    expect(
      [...ui.container.querySelectorAll("[data-chat-message-sender]")].some(
        (node) => node.textContent.includes(user.name),
      ),
    ).toBe(true),
  );
  // After a turn of theirs ran, the placeholder is still the co-worker's,
  // with no "/" menu (their queued messages leave it so too, above).
  expect(ui.container.innerHTML).toContain(
    messages.chat.share.coworkPlaceholder,
  );
  expect(ui.container.innerHTML).not.toContain(messages.chat.placeholder);
  expect(unexpected).toEqual([]);
});

test("a viewer sees no composer, queue or notice of a co-worked chat", async () => {
  serveSavedBuilder({
    thread: sharedThread("member"),
    queuedBy: [OTHER_COWORKER_ID],
  });
  const ui = await openThreadPage(createClient(), { ready: "reader" });
  await ui.findByText(ANSWER);

  expect(ui.queryAllByRole("textbox").length).toBe(0);
  expect(ui.queryByText(`Queued by ${OTHER_COWORKER_ID}`)).toBeNull();
  expect(threadReads.size).toBe(0);
  expect(
    ui.container.querySelector("[data-chat-shared-context-notice]"),
  ).toBeNull();
  expect(unexpected).toEqual([]);
});

test("a reader through the chat's matter cannot leave it", async () => {
  serveSavedBuilder({ thread: sharedThread("matter") });
  const ui = await openThreadPage(createClient(), { ready: "reader" });
  await ui.findByText(ANSWER);

  expect(
    ui.queryAllByRole("button", { name: messages.chat.share.leave }).length,
  ).toBe(0);
  expect(ui.queryAllByRole("textbox").length).toBe(0);
  expect(unexpected).toEqual([]);
});

test("a chat's background work is read for its owner only", async () => {
  serveSavedBuilder({ thread: sharedThread("member") });
  const reader = await openThreadPage(createClient(), { ready: "reader" });
  await reader.findByText(ANSWER);
  expect(backgroundReads).toEqual([]);
  reader.unmount();

  serveSavedBuilder({
    thread: { ...sharedThread("member"), access: savedThread.access },
  });
  const owner = await openThreadPage(createClient());
  await owner.findByText(ANSWER);
  await testing.waitFor(() => expect(backgroundReads).toHaveLength(1));
  expect(unexpected).toEqual([]);
});

const answerAttributions = (ui: ReturnType<typeof testing.render>) =>
  [...ui.container.querySelectorAll("[data-chat-answer-attribution]")].map(
    (node) => node.textContent,
  );

test("a shared chat names who wrote each message, a private one names no one", async () => {
  serveSavedBuilder({ thread: sharedThread("member") });
  const shared = await openThreadPage(createClient(), { ready: "reader" });
  await shared.findByText(ANSWER);
  expect(answerAttributions(shared)).toEqual([
    messages.chat.share.answering.replace("{name}", () => OWNER_PERSON.name),
  ]);
  expect(
    [...shared.container.querySelectorAll("[data-chat-message-sender]")].map(
      (node) => node.textContent,
    ),
  ).toEqual([expect.stringContaining(OWNER_PERSON.name)]);
  testing.cleanup();

  // The same transcript, unshared: no names, no avatars, one read.
  requests.length = 0;
  serveSavedBuilder({
    thread: {
      ...sharedThread("member"),
      access: { type: "owner" as const, sharing: "private" as const },
      authorship: { type: "owner" as const },
    },
  });
  const own = await openThreadPage(createClient());
  await own.findByText(ANSWER);
  expect(answerAttributions(own)).toEqual([]);
  expect(
    own.container.querySelectorAll("[data-chat-message-sender]").length,
  ).toBe(0);
  expect(requests).toHaveLength(1);
  expect(unexpected).toEqual([]);
});

test("a chat no longer shared draws on personal context again and still names who wrote its older page", async () => {
  const OLDER_QUESTION_ID = toSafeId<"chatMessage">(
    "00000000-0000-7000-8000-0000000000e1",
  );
  const OLDER_QUESTION = "Who signs for the landlord?";
  serveSavedBuilder({
    thread: {
      ...sharedThread("member"),
      access: { type: "owner" as const, sharing: "private" as const },
      authorship: { type: "owner" as const },
      olderCursor: "older-page",
    },
    older: {
      authorship: {
        type: "members" as const,
        owner: SELF_PERSON,
        authors: [
          {
            messageId: OLDER_QUESTION_ID,
            author: COWORKER_PERSON,
            edit: null,
            rewrite: null,
          },
        ],
      },
      messages: [
        {
          createdAt: "2026-10-10T11:00:00.000Z",
          edited: false,
          id: OLDER_QUESTION_ID,
          revision: 0,
          parts: [{ content: OLDER_QUESTION, type: "text" }],
          role: "user",
        },
      ],
      olderCursor: null,
    },
  });
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);
  const loadEarlier = ui.queryByRole("button", {
    name: messages.chat.loadEarlierMessages,
  });
  if (loadEarlier !== null) {
    await testing.act(async () => {
      testing.fireEvent.click(loadEarlier);
    });
  }
  await ui.findByText(OLDER_QUESTION, { selector: "[data-chat-turn-id] *" });

  expect(
    [...ui.container.querySelectorAll("[data-chat-message-sender]")].map(
      (node) => node.textContent,
    ),
  ).toEqual([
    expect.stringContaining(COWORKER_PERSON.name),
    expect.stringContaining(SELF_PERSON.name),
  ]);
  expect(
    ui.container.querySelector("[data-chat-shared-context-notice]"),
  ).toBeNull();
  expect(unexpected).toEqual([]);
});

test("a reader continues a shared chat in a private copy of their own", async () => {
  serveSavedBuilder({ thread: sharedThread("matter") });
  const ui = await openThreadPage(createClient(), { ready: "reader" });
  await ui.findByText(ANSWER);

  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.share.continueInOwnChat }),
    );
  });

  await testing.waitFor(() => expect(forks).toHaveLength(1));
  const [fork] = forks;
  // The whole chat is copied: no message bounds the fork.
  expect(fork).not.toHaveProperty("upToMessageId");
  expect(fork).toHaveProperty("newThreadId");
  const newThreadId =
    typeof fork === "object" && fork !== null && "newThreadId" in fork
      ? fork.newThreadId
      : null;
  await testing.waitFor(() =>
    expect(openedRouter?.state.location.pathname).toBe(
      `/chat/${String(newThreadId)}`,
    ),
  );
  expect(unexpected).toEqual([]);
});

test("a reader whose share ends is told so in place of the chat", async () => {
  let gone = false;
  serveSavedBuilder({
    thread: sharedThread("member"),
    threadGone: () => gone,
  });
  const client = createClient();
  const ui = await openThreadPage(client, { ready: "reader" });
  await ui.findByText(ANSWER);

  gone = true;
  await testing.act(async () => {
    await client.refetchQueries({
      predicate: (query) => query.queryKey.includes(threadRef.threadId),
    });
  });

  await ui.findByText(messages.chat.noLongerAvailable);
  expect(ui.queryAllByRole("textbox").length).toBe(0);
  expect(ui.queryByText(ANSWER)).toBeNull();

  // Reloading the same tab (fresh QueryClient, same sessionStorage) still
  // announces that sharing ended instead of opening an empty draft.
  testing.cleanup();
  const reloadedUi = await openThreadPage(createClient(), { ready: "ended" });
  await reloadedUi.findByText(messages.chat.noLongerAvailable);
  expect(reloadedUi.queryAllByRole("textbox").length).toBe(0);
  expect(reloadedUi.queryByText(ANSWER)).toBeNull();
  expect(unexpected).toEqual([]);
});

test("a link to a deleted chat stores nothing, with web search on by preference", async () => {
  useChatWebSearchPreferenceStore.setState({ enabledPreference: true });
  serveSavedBuilder({ threadGone: () => true });
  const ui = await openThreadPage(createClient(), { ready: "ended" });
  await ui.findByText(messages.chat.noLongerAvailable);
  expect(ui.queryAllByRole("textbox").length).toBe(0);
  useChatWebSearchPreferenceStore.setState({ enabledPreference: false });
  expect(sends).toEqual([]);
  // A write of the chat's settings would stand here.
  expect(unexpected).toEqual([]);
});

test("a first message refused while its page was reloaded is tried again as the chat's first", async () => {
  const started = CHAT_THREAD_EXPECTATION.new;
  markChatStartedHere(threadRef.threadId);
  // The page is opened anew while the first message is on its way: the chat
  // is there, without a message, until that message is refused.
  let takenBack = false;
  serveSavedBuilder({
    refuseSend: {
      status: 503,
      code: "chat_unavailable",
      message: "Try again",
    },
    threadGone: () => takenBack,
  });
  draftPrompt("Which leases end this year?");
  const ui = await openThreadPage(createClient());
  takenBack = true;
  await send(ui, 1);
  expect(sends.at(0)).toMatchObject({
    forwardedProps: { expectedThread: started },
  });
  testing.cleanup();

  const reloaded = await openThreadPage(createClient());
  expect(reloaded.queryByText(messages.chat.noLongerAvailable)).toBeNull();
  await send(reloaded, 2);
  expect(sends.at(1)).toMatchObject({
    forwardedProps: { expectedThread: started },
  });
  useChatDraftStore.getState().clearDraft(getChatThreadKey(threadRef));
  chatAcceptedByServer(threadRef.threadId, storageOwner());
  await testing.act(async () => stellaToast.dismiss());
});

test.each([
  { name: "their own", open: () => undefined },
  { name: "a co-worker's", open: coworkThread },
])(
  "a message to $name chat that is gone stays with its sender, in place of the chat",
  async ({ open }) => {
    let gone = false;
    const thread = open();
    serveSavedBuilder({
      ...(thread === undefined ? {} : { thread }),
      refuseSend: {
        status: 404,
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        message: "Chat thread not found",
      },
      threadGone: () => gone,
    });
    const words = "Compare it with the harbour lease";
    const lease = new File(["lease"], "lease.txt", { type: "text/plain" });
    useChatDraftStore.getState().setDraft(getChatThreadKey(threadRef), {
      attachments: [
        {
          type: "file",
          file: lease,
          filename: lease.name,
          id: "lease",
          mimeType: lease.type,
        },
      ],
      doc: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: words }] },
        ],
      },
      updatedAt: 1,
    });
    const ui = await openThreadPage(createClient());

    gone = true;
    await send(ui, 1);

    await ui.findByText(messages.chat.noLongerAvailable);
    await ui.findByText(words);
    await ui.findByText(
      messages.inspector.fileParts.download.replace(
        "{fileName}",
        () => lease.name,
      ),
    );
    expect(ui.queryAllByRole("textbox").length).toBe(0);
    expect(sends).toHaveLength(1);
    expect(sends.at(0)).toMatchObject({
      forwardedProps: { expectedThread: CHAT_THREAD_EXPECTATION.stored },
    });
    useChatDraftStore.getState().clearDraft(getChatThreadKey(threadRef));
    await testing.act(async () => stellaToast.dismiss());
    expect(unexpected).toEqual([]);
  },
);

test("a chat closed to its member during an answer gives way to the notice, with what they typed", async () => {
  let gone = false;
  const answer = Promise.withResolvers<undefined>();
  serveSavedBuilder({
    answerBreaks: answer.promise,
    threadGone: () => gone,
  });
  draftPrompt("Which leases end this year?");
  const ui = await openThreadPage(createClient());
  await send(ui, 1);
  const words = "And which of them can be renewed?";
  await testing.act(async () => draftPrompt(words));

  gone = true;
  answer.resolve(undefined);

  await ui.findByText(messages.chat.noLongerAvailable);
  await ui.findByText(words);
  expect(ui.queryAllByRole("textbox").length).toBe(0);
  expect(ui.queryByText(ANSWER)).toBeNull();
  expect(sends).toHaveLength(1);
  useChatDraftStore.getState().clearDraft(getChatThreadKey(threadRef));
  await testing.act(async () => stellaToast.dismiss());
  expect(unexpected).toEqual([]);
});

// The page waits on the AI's availability (and a model being picked, and the
// draft) before it sends. A thread read landing in that wait rebuilds the
// idle runtime the send began on; the turn must still run in the chat the
// page shows, not in the runtime the read replaced.
test("a send a thread refresh overtakes runs its turn in the chat the page shows", async () => {
  serveSavedBuilder();
  const served = globalThis.fetch;
  let stored: ThreadResponse = savedThread;
  let holdAvailability = false;
  const availability = Promise.withResolvers<undefined>();
  const encoder = new TextEncoder();
  const answers: {
    controller: ReadableStreamDefaultController<Uint8Array>;
    runId: string;
  }[] = [];
  const event = (payload: Record<string, unknown>) =>
    encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith(`/chat/threads/${threadRef.threadId}/messages`)) {
        requests.push(request);
        return Response.json(stored);
      }
      if (
        holdAvailability &&
        pathname.endsWith("/organization-settings/ai-availability")
      ) {
        await availability.promise;
      }
      if (pathname.endsWith("/chat") && request.method === "POST") {
        const body: unknown = await request.json();
        sends.push(body);
        if (
          typeof body !== "object" ||
          body === null ||
          !("runId" in body) ||
          typeof body.runId !== "string"
        ) {
          throw new TypeError("Expected the page to send a chat runId");
        }
        const { runId } = body;
        // The answer starts and runs on until the test ends it.
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              answers.push({ controller, runId });
              controller.enqueue(
                event({
                  type: EventType.RUN_STARTED,
                  runId,
                  threadId: threadRef.threadId,
                  timestamp: 1_791_633_600_000,
                }),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return await served(request);
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = createClient();
  const prompt = "Keep answering until I stop you";
  draftPrompt(prompt);
  const ui = await openThreadPage(client);
  const sendButton = ui.getByRole("button", { name: messages.chat.sendPrompt });
  await testing.waitFor(() =>
    expect(isDisabledControl(sendButton)).toBe(false),
  );

  // The availability the send checks is due for a read, which the server
  // has yet to answer when the thread's refresh lands.
  await client.invalidateQueries({
    queryKey: aiAvailabilityOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    refetchType: "none",
  });
  holdAvailability = true;
  await testing.act(async () => {
    testing.fireEvent.click(sendButton);
  });
  expect(sends).toEqual([]);
  stored = {
    ...savedThread,
    lastActivityAt: "2026-10-10T12:00:05.000Z",
    threadRevision: "2026-10-10T12:00:05.000Z",
  };
  await testing.act(async () => {
    await client.refetchQueries({ queryKey: pageThreadKey, exact: true });
  });
  await testing.act(async () => {
    availability.resolve(undefined);
  });

  await testing.waitFor(() => expect(sends).toHaveLength(1));
  await ui.findByRole("button", { name: messages.chat.stopResponse });
  expect(ui.getByRole("log").textContent).toContain(prompt);

  // The answer ends, and the chat that showed the turn settles it.
  await testing.act(async () => {
    for (const { controller, runId } of answers) {
      controller.enqueue(
        event({
          type: EventType.RUN_FINISHED,
          runId,
          threadId: threadRef.threadId,
          timestamp: 1_791_633_600_000,
          finishReason: "stop",
        }),
      );
      controller.close();
    }
  });
  await testing.waitFor(() =>
    expect(
      ui.queryByRole("button", { name: messages.chat.stopResponse }) === null,
    ).toBe(true),
  );
  expect(unexpected).toEqual([]);
});

/** The run a turn that waits on the member's approval paused. */
const ASKING_RUN_ID = "run-asking";
const ASKED_QUESTION_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000d1",
);
const FIRST_ASK_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000d2",
);
const NEXT_ASK_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000d3",
);

/** An answer whose search, run by the turn's agent harness, waits on the
 *  member's approval, as the server stores it: the call asks, and the
 *  answer's resume snapshot holds it. */
const askingAnswer = (id: typeof FIRST_ASK_ID, toolCallId: string) => {
  const approvalId = engineApprovalId(toolCallId);
  return {
    createdAt: "2026-10-10T12:00:01.000Z",
    edited: false,
    id,
    revision: 0,
    role: "assistant" as const,
    parts: [
      {
        type: "tool-call" as const,
        id: toolCallId,
        name: "web_search" as const,
        arguments: "{}",
        state: "approval-requested" as const,
        input: {},
        approval: { id: engineApprovalId(toolCallId), needsApproval: true },
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" as const },
      },
    ],
    metadata: {
      resumeSnapshot: {
        resumeState: { threadId: threadRef.threadId, runId: ASKING_RUN_ID },
        pendingInterrupts: [
          {
            id: approvalId,
            reason: "tool_call",
            toolCallId,
            metadata: {
              kind: "approval",
              toolName: "web_search",
              input: {},
              "tanstack:interruptBinding": {
                v: 1,
                kind: "tool-approval",
                interruptId: approvalId,
                interruptedRunId: ASKING_RUN_ID,
                generation: 0,
                toolName: "web_search",
                toolCallId,
                originalArgs: {},
                inputSchemaHash: "server-owned",
                // The payloadless approval the API describes every approval
                // its tools ask for with, which the page binds as a server
                // tool approval.
                approvalSchemaHash: PAYLOADLESS_APPROVAL.approvalSchemaHash,
                responseSchemaHash: PAYLOADLESS_APPROVAL.responseSchemaHash,
              },
            },
          },
        ],
      },
    },
  };
};

/** The question the asking turns answer. */
const askedQuestion = {
  createdAt: "2026-10-10T12:00:00.000Z",
  edited: false,
  id: ASKED_QUESTION_ID,
  revision: 0,
  parts: [
    { content: "Find the latest rulings on the lease", type: "text" as const },
  ],
  role: "user" as const,
};

/** The chat while its turn waits on the member to approve its first search. */
const waitingOnFirstSearch = {
  ...savedThread,
  activeSkill: null,
  // The paused turn is the thread's active one, and takes a message mid-turn.
  activeTurnId: toSafeId<"chatTurn">("00000000-0000-7000-8000-0000000000f1"),
  activeTurnSteering: "steerable",
  activeTurnApprovals: null,
  lastActivityAt: "2026-10-10T12:00:01.000Z",
  threadRevision: "2026-10-10T12:00:01.000Z",
  messages: [askedQuestion, askingAnswer(FIRST_ASK_ID, "search-first")],
} satisfies ThreadResponse;

/** The same chat once its first search was approved elsewhere: the turn went
 *  on and now waits on the member to approve its next one. */
const waitingOnNextSearch = {
  ...waitingOnFirstSearch,
  lastActivityAt: "2026-10-10T12:00:05.000Z",
  threadRevision: "2026-10-10T12:00:05.000Z",
  messages: [
    askedQuestion,
    {
      ...askingAnswer(FIRST_ASK_ID, "search-first"),
      metadata: {},
      parts: [
        {
          type: "tool-call" as const,
          id: "search-first",
          name: "web_search" as const,
          arguments: "{}",
          state: "approval-responded" as const,
          input: {},
          approval: {
            id: engineApprovalId("search-first"),
            needsApproval: true,
            approved: true,
          },
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" as const },
        },
      ],
    },
    askingAnswer(NEXT_ASK_ID, "search-next"),
  ],
} satisfies ThreadResponse;

/** The approvals the continuations the page posted answer, and how. */
const answeredApprovals = () =>
  sends.flatMap((body) =>
    typeof body === "object" &&
    body !== null &&
    "resume" in body &&
    Array.isArray(body.resume)
      ? body.resume.map((answer: unknown) => answer)
      : [],
  );

/**
 * The page's server, the thread read as `stored()` answers it, and the
 * writes `held` answers kept unanswered until the test releases them. A
 * thread read answers what was stored when it arrived; `readAnswered` holds
 * that answer back until it settles.
 */
const serveHeld = ({
  held,
  readAnswered,
  stored,
}: {
  held: (request: Request, pathname: string) => Promise<Response | null>;
  readAnswered?: () => Promise<unknown>;
  stored: () => ThreadResponse;
}) => {
  serveSavedBuilder();
  const served = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith(`/chat/threads/${threadRef.threadId}/messages`)) {
        requests.push(request);
        const answer = stored();
        await readAnswered?.();
        return Response.json(answer);
      }
      // A page that opens on the paused turn reads where it stands: its
      // transcript, which waits on the member.
      if (pathname.endsWith("/resume")) {
        const { activeTurnId, messages: shown } = stored();
        const paused = shown.at(-1)?.metadata;
        return Response.json({
          type: "transcript",
          turnId: activeTurnId,
          ...(paused !== undefined && "resumeSnapshot" in paused
            ? { resumeSnapshot: paused.resumeSnapshot }
            : {}),
        });
      }
      return (await held(request, pathname)) ?? (await served(request));
    },
    { preconnect: previousFetch.preconnect },
  );
};

/** The thread's refresh landing: the page reads it again. */
const refreshThread = async (client: InstanceType<typeof QueryClient>) => {
  await testing.act(async () => {
    await client.refetchQueries({ queryKey: pageThreadKey, exact: true });
  });
};

/** Once the page shows the message `id`. */
const showsMessage = async (
  ui: ReturnType<typeof testing.render>,
  id: string,
) => {
  await testing.waitFor(() =>
    expect(
      ui.container.querySelector(`[data-chat-message-id="${id}"]`) !== null,
    ).toBe(true),
  );
};

// A message sent while the turn waits on an approval is queued, and the shown
// approval is declined so the turn goes on and takes it. The queue write is
// awaited first; a thread read landing in it may rebuild the runtime with an
// approval the replaced one never held. The page declines the approval it
// shows, through the runtime that holds it.
test("a steer a thread refresh overtakes declines the approval the page shows", async () => {
  let stored: ThreadResponse = waitingOnFirstSearch;
  const queueWrite = Promise.withResolvers<undefined>();
  const steered: unknown[] = [];
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      // The message handed to the turn once declining the wait resumed it.
      if (pathname.endsWith("/steer") && request.method === "POST") {
        steered.push(await request.json());
        return Response.json({ steer: { type: "queued" } });
      }
      if (
        !pathname.endsWith(`/chat/threads/${threadRef.threadId}/queue`) ||
        request.method !== "POST"
      ) {
        return null;
      }
      await queueWrite.promise;
      return Response.json({
        item: {
          attachmentCount: 0,
          createdAt: "2026-10-10T12:00:06.000Z",
          id: "00000000-0000-7000-8000-0000000000e9",
          position: 1,
          preview: "Only rulings from this year",
          refusalCode: null,
          revision: 0,
          runTarget: null,
          senderUserId: user.id,
          sendMode: "raw-override",
        },
      });
    },
  });
  const client = createClient();
  draftPrompt("Only rulings from this year");
  const ui = await openThreadPage(client);
  await ui.findByRole("button", { name: messages.chat.approval.deny });
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  stored = waitingOnNextSearch;
  await refreshThread(client);
  await showsMessage(ui, NEXT_ASK_ID);
  await testing.act(async () => {
    queueWrite.resolve(undefined);
  });

  // The approval the page shows is declined, and only it.
  await testing.waitFor(() =>
    expect(answeredApprovals()).toEqual([
      {
        interruptId: "approval_search-next",
        payload: { approved: false },
        status: "resolved",
      },
    ]),
  );
  // The turn it resumed is handed the message.
  await testing.waitFor(() =>
    expect(steered).toMatchObject([
      {
        inputId: "00000000-0000-7000-8000-0000000000e9",
        source: { type: "queued", revision: 0 },
      },
    ]),
  );
  expect(unexpected).toEqual([]);
});

/**
 * What a click on `control` runs as the page last rendered it: a click that
 * lands before the page renders a newer state runs this handler, and so does
 * any action the page kept from that render.
 */
const renderedClick = (control: HTMLElement): (() => void) => {
  const props: unknown = Object.entries(control).find(([key]) =>
    key.startsWith("__reactProps$"),
  )?.[1];
  if (
    typeof props !== "object" ||
    props === null ||
    !("onClick" in props) ||
    typeof props.onClick !== "function"
  ) {
    throw new Error("Expected a control the page handles clicks on");
  }
  const { onClick } = props;
  return () => {
    Reflect.apply(onClick, control, []);
  };
};

const NEXT_QUESTION_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000c3",
);
const NEXT_ANSWER_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000c4",
);
const NEXT_ANSWER = "The second lease runs until 2030.";

/** The member's chat: a question and its answer. */
const answeredOnce = {
  ...savedThread,
  activeSkill: null,
  lastActivityAt: "2026-10-10T12:00:01.000Z",
  threadRevision: "2026-10-10T12:00:01.000Z",
  messages: sharedThread("member").messages,
} satisfies ThreadResponse;

/** The same chat after the member asked again from another device. */
const answeredTwice = {
  ...answeredOnce,
  lastActivityAt: "2026-10-10T12:00:05.000Z",
  threadRevision: "2026-10-10T12:00:05.000Z",
  messages: [
    ...answeredOnce.messages,
    {
      createdAt: "2026-10-10T12:00:04.000Z",
      edited: false,
      id: NEXT_QUESTION_ID,
      revision: 0,
      parts: [{ content: "And the second lease?", type: "text" }],
      role: "user",
    },
    {
      createdAt: "2026-10-10T12:00:05.000Z",
      edited: false,
      id: NEXT_ANSWER_ID,
      revision: 0,
      parts: [{ content: NEXT_ANSWER, type: "text" }],
      role: "assistant",
    },
  ],
} satisfies ThreadResponse;

test("the list of questions is a named landmark before the conversation and follows its scrolling", async () => {
  serveSavedBuilder({ thread: answeredTwice });
  const ui = await openThreadPage(createClient());
  await ui.findByText(NEXT_ANSWER);
  const list = ui.getByRole("navigation", {
    name: messages.chat.questionsInChat,
  });
  const log = ui.getByRole("log");
  expect(list.compareDocumentPosition(log)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

  const viewport = log.querySelector("[data-slot=scroll-area-viewport]");
  if (viewport === null) {
    throw new TypeError("Expected the chat to scroll its messages");
  }
  // happy-dom lays nothing out: each turn is 1000 px tall in a 500 px view.
  Object.defineProperty(list, "clientHeight", { value: 100 });
  Object.defineProperty(viewport, "clientHeight", { value: 500 });
  Object.defineProperty(viewport, "scrollHeight", { value: 2000 });
  const turns = log.querySelectorAll("[data-chat-turn-id]");
  expect(turns).toHaveLength(2);
  for (const [index, turn] of turns.entries()) {
    turn.getBoundingClientRect = () =>
      new DOMRect(0, index * 1000 - viewport.scrollTop, 100, 1000);
  }
  for (const [scrollTop, id] of [
    [0, QUESTION_ID],
    [1200, NEXT_QUESTION_ID],
    [300, QUESTION_ID],
    [1500, NEXT_QUESTION_ID],
  ] as const) {
    await testing.act(async () => {
      viewport.scrollTop = scrollTop;
      testing.fireEvent.scroll(viewport);
    });
    expect(
      [...list.querySelectorAll<HTMLElement>("[aria-current=location]")].map(
        (link) => link.dataset["turnLink"],
      ),
    ).toEqual([id]);
  }
  expect(unexpected).toEqual([]);
});

// Retry regenerates the latest answer of the chat it runs on. A retry of an
// answer a thread refresh has since followed with a newer one retries
// nothing: it never regenerates the newer answer in its place.
test("a retry of an answer a thread refresh followed regenerates nothing", async () => {
  let stored: ThreadResponse = answeredOnce;
  serveHeld({ stored: () => stored, held: async () => null });
  const client = createClient();
  const ui = await openThreadPage(client);
  await ui.findByText(ANSWER);
  const retryFirst = renderedClick(
    ui.getByRole("button", { name: messages.common.regenerate }),
  );

  stored = answeredTwice;
  await refreshThread(client);
  await ui.findByText(NEXT_ANSWER);
  await testing.act(async () => {
    retryFirst();
  });
  expect(sends).toEqual([]);
  expect(ui.getByRole("log").textContent).toContain(NEXT_ANSWER);

  // The newer answer's own retry regenerates it.
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.common.regenerate }),
    );
  });
  await testing.waitFor(() => expect(sends).toHaveLength(1));
  expect(unexpected).toEqual([]);
});

// Allowing a tool for the rest of the chat stores the grant before the step
// is approved. A thread read landing in that write may show the step already
// answered elsewhere and the turn waiting on its next one: the chat the page
// shows no longer asks that step, so the approval is not sent anywhere, no
// turn goes on where the page does not show it, and the chat shows no error.
test("an approval a thread refresh overtakes goes to the chat the page shows", async () => {
  let stored: ThreadResponse = waitingOnFirstSearch;
  const grantWrite = Promise.withResolvers<undefined>();
  const grants: unknown[] = [];
  let grantReads = 0;
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      if (!pathname.endsWith("/chat/tool-grants")) {
        return null;
      }
      if (request.method === "GET") {
        grantReads += 1;
        return Response.json({ grants: [] });
      }
      grants.push(await request.json());
      await grantWrite.promise;
      return Response.json({ grants: [] });
    },
  });
  const client = createClient();
  const ui = await openThreadPage(client);
  await testing.act(async () => {
    testing.fireEvent.click(
      await ui.findByRole("button", {
        name: messages.chat.approval.allowInConversation,
      }),
    );
  });
  await testing.waitFor(() => expect(grants).toHaveLength(1));

  stored = waitingOnNextSearch;
  await refreshThread(client);
  await showsMessage(ui, NEXT_ASK_ID);
  // Every chat error the page shows from here on, however briefly.
  let showedError = false;
  const errors = new MutationObserver(() => {
    showedError ||= ui.container.textContent.includes(messages.chat.sendError);
  });
  errors.observe(ui.container, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  const readsBefore = grantReads;
  await testing.act(async () => {
    grantWrite.resolve(undefined);
  });
  // The page reads the stored grants again, then answers the step.
  await testing.waitFor(() => expect(grantReads).toBe(readsBefore + 1));

  // The step the turn waits on now still asks the member, and their answer
  // to it is the only one any turn hears.
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.approval.deny }),
    );
  });
  await testing.waitFor(() => expect(answeredApprovals()).not.toEqual([]));
  expect(answeredApprovals()).toEqual([
    {
      interruptId: "approval_search-next",
      payload: { approved: false },
      status: "resolved",
    },
  ]);
  errors.disconnect();
  expect(showedError).toBe(false);
  expect(unexpected).toEqual([]);
});

const CARD_ASK_ID = toSafeId<"chatMessage">(
  "00000000-0000-7000-8000-0000000000d4",
);

/** The interrupt a call the browser answers pauses its turn with, as the
 *  answer's resume snapshot stores it. */
const clientToolPause = (
  toolName: string,
  toolCallId: string,
  input: Record<string, unknown>,
) => {
  const interruptId = `client_tool_${toolCallId}`;
  return {
    resumeSnapshot: {
      resumeState: { threadId: threadRef.threadId, runId: ASKING_RUN_ID },
      pendingInterrupts: [
        {
          id: interruptId,
          reason: "tanstack:client_tool_execution",
          message: `Client tool ${toolName} is ready to run`,
          toolCallId,
          responseSchema: {},
          metadata: {
            kind: "client_tool",
            toolName,
            input,
            "tanstack:interruptBinding": {
              v: 1,
              kind: "client-tool-execution",
              interruptId,
              interruptedRunId: ASKING_RUN_ID,
              generation: 0,
              toolName,
              toolCallId,
              outputSchemaHash: "server-owned",
              responseSchemaHash: "server-owned",
            },
          },
        },
      ],
    },
  };
};

/** The chat whose turn waits on the member to answer `call` in its card. */
const waitingOnCard = (
  call: ThreadResponse["messages"][number]["parts"][number],
  pause: NonNullable<ThreadResponse["messages"][number]["metadata"]>,
) =>
  ({
    ...savedThread,
    activeSkill: null,
    lastActivityAt: "2026-10-10T12:00:01.000Z",
    threadRevision: "2026-10-10T12:00:01.000Z",
    messages: [
      askedQuestion,
      {
        createdAt: "2026-10-10T12:00:01.000Z",
        edited: false,
        id: CARD_ASK_ID,
        revision: 0,
        role: "assistant",
        parts: [call],
        metadata: pause,
      },
    ],
  }) satisfies ThreadResponse;

/** The same chat once the server stored the member's decision as the call's
 *  output: the turn waits on the page to continue it. */
const decidedOnCard = (
  call: ThreadResponse["messages"][number]["parts"][number],
  pause: NonNullable<ThreadResponse["messages"][number]["metadata"]>,
) =>
  ({
    ...waitingOnCard(call, pause),
    lastActivityAt: "2026-10-10T12:00:05.000Z",
    threadRevision: "2026-10-10T12:00:05.000Z",
  }) satisfies ThreadResponse;

/** The continuations the page posted that carry `toolCallId`'s result. */
const continuationsOf = (toolCallId: string) =>
  sends.filter((body) =>
    JSON.stringify(body).includes(`"toolCallId":"${toolCallId}"`),
  );

const SECRET_CALL_ID = "secret-call";
const secretInput = {
  purpose: "Authenticate the sample connector",
  kind: "token",
  target: { type: "mcp-connector", connectorSlug: "sample-connector" },
} as const;
const secretDeclined = {
  status: "declined",
  target: secretInput.target,
} as const;
const secretPause = clientToolPause(
  "request_secret",
  SECRET_CALL_ID,
  secretInput,
);

// Private input is two steps: the server stores the member's decision and
// answers a receipt, then the page continues the turn with it. A thread read
// landing in the first step shows the decision stored and rebuilds the
// runtime; the turn goes on in the chat the page shows.
test("private input a thread refresh overtakes continues in the chat the page shows", async () => {
  let stored: ThreadResponse = waitingOnCard(
    {
      type: "tool-call",
      id: SECRET_CALL_ID,
      name: "request_secret",
      arguments: JSON.stringify(secretInput),
      state: "input-complete",
      input: secretInput,
    },
    secretPause,
  );
  const decisionWrite = Promise.withResolvers<undefined>();
  const decisions: unknown[] = [];
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      if (pathname.endsWith("/saved-secret")) {
        return Response.json({
          available: false,
          connector: {
            connectionId: "sample-connection",
            displayName: "Sample connector",
            host: "sample.test",
            responseDisposition: "normal",
          },
        });
      }
      if (
        !pathname.endsWith(`/secrets/${SECRET_CALL_ID}`) ||
        request.method !== "POST"
      ) {
        return null;
      }
      decisions.push(await request.json());
      await decisionWrite.promise;
      return Response.json(secretDeclined);
    },
  });
  const client = createClient();
  const ui = await openThreadPage(client);
  await testing.act(async () => {
    testing.fireEvent.click(
      await ui.findByRole("button", { name: messages.common.decline }),
    );
  });
  await testing.waitFor(() => expect(decisions).toHaveLength(1));

  stored = decidedOnCard(
    {
      type: "tool-call",
      id: SECRET_CALL_ID,
      name: "request_secret",
      arguments: JSON.stringify(secretInput),
      state: "complete",
      input: secretInput,
      output: secretDeclined,
    },
    secretPause,
  );
  await refreshThread(client);
  await ui.findByText(messages.chat.requestSecret.declined);
  await testing.act(async () => {
    decisionWrite.resolve(undefined);
  });

  await testing.waitFor(() =>
    expect(continuationsOf(SECRET_CALL_ID)).toHaveLength(1),
  );
  await ui.findByText(ANSWER);
  expect(unexpected).toEqual([]);
});

const CONNECTOR_CALL_ID = "connector-call";
const connectorInput = {
  connectorSlug: "sample-connector",
  purpose: "Search the sample source for the cited decision",
} as const;
const connectorDeclined = {
  status: "declined",
  connectorSlug: connectorInput.connectorSlug,
} as const;
const connectorPause = clientToolPause(
  "connect_connector",
  CONNECTOR_CALL_ID,
  connectorInput,
);

// Connecting a connector is two steps the same way: the server stores the
// decision and answers a receipt, then the page continues the turn with it.
test("a connector decision a thread refresh overtakes continues in the chat the page shows", async () => {
  let stored: ThreadResponse = waitingOnCard(
    {
      type: "tool-call",
      id: CONNECTOR_CALL_ID,
      name: "connect_connector",
      arguments: JSON.stringify(connectorInput),
      state: "input-complete",
      input: connectorInput,
    },
    connectorPause,
  );
  const decisionWrite = Promise.withResolvers<undefined>();
  const decisions: unknown[] = [];
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      if (
        !pathname.endsWith(`/connectors/${CONNECTOR_CALL_ID}`) ||
        request.method !== "POST"
      ) {
        return null;
      }
      decisions.push(await request.json());
      await decisionWrite.promise;
      return Response.json(connectorDeclined);
    },
  });
  const client = createClient();
  const ui = await openThreadPage(client);
  await testing.act(async () => {
    testing.fireEvent.click(
      await ui.findByRole("button", { name: messages.common.notNow }),
    );
  });
  await testing.waitFor(() => expect(decisions).toHaveLength(1));

  stored = decidedOnCard(
    {
      type: "tool-call",
      id: CONNECTOR_CALL_ID,
      name: "connect_connector",
      arguments: JSON.stringify(connectorInput),
      state: "complete",
      input: connectorInput,
      output: connectorDeclined,
    },
    connectorPause,
  );
  await refreshThread(client);
  await ui.findByText(messages.common.notConnected);
  await testing.act(async () => {
    decisionWrite.resolve(undefined);
  });

  await testing.waitFor(() =>
    expect(continuationsOf(CONNECTOR_CALL_ID)).toHaveLength(1),
  );
  await ui.findByText(ANSWER);
  expect(unexpected).toEqual([]);
});

const DRAFT_CALL_ID = "draft-call";
const draftInput = {
  name: "Lease summary",
  source: "# Lease summary\n\nThe lease runs until 2030.",
} as const;
const draftCall = {
  type: "tool-call",
  id: DRAFT_CALL_ID,
  name: "create-document",
  arguments: JSON.stringify(draftInput),
  state: "input-complete",
  input: draftInput,
} as const;
/** A draft the turn ended on: the page compiles it and continues the turn
 *  with its result. */
const draftPause = {};

// A document draft the turn waits on is compiled on the page and its result
// continues the turn; a refused continuation is tried again after a pause. A
// thread read landing in that pause rebuilds the idle runtime, and the next
// try goes on in the chat the page shows.
test("a document draft a thread refresh overtakes goes on in the chat the page shows", async () => {
  let stored: ThreadResponse = waitingOnCard(draftCall, draftPause);
  const client = createClient();
  const tries: unknown[] = [];
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      if (
        !pathname.endsWith("/v1/chat") ||
        request.method !== "POST" ||
        tries.length > 0
      ) {
        return null;
      }
      tries.push(await request.json());
      // The thread is read again as the first try is refused.
      stored = {
        ...waitingOnCard(draftCall, draftPause),
        lastActivityAt: "2026-10-10T12:00:05.000Z",
        threadRevision: "2026-10-10T12:00:05.000Z",
      };
      detached(
        client.refetchQueries({ queryKey: pageThreadKey, exact: true }),
        "chat-thread-page.draft-refresh",
      );
      return Response.json(
        {
          code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          message: "Chat continuation does not match its awaited interaction",
        },
        { status: 400 },
      );
    },
  });
  const ui = await openThreadPage(client);
  await testing.waitFor(() => expect(tries).toHaveLength(1));

  // The next try continues the turn where the page shows it.
  await ui.findByText(ANSWER);
  expect(continuationsOf(DRAFT_CALL_ID)).toHaveLength(1);
  expect(unexpected).toEqual([]);
});

/** The chat beside the draft the page opened. */
const draftChatThreadId = () => {
  const tab = useInspectorTabsStore
    .getState()
    .tabs.find(({ id }) => id === createDocumentDraftTabId(DRAFT_CALL_ID));
  return tab?.type === "view" && isCreateDocumentDraftPayload(tab.payload)
    ? tab.payload.chatThreadId
    : panic("The draft is not open");
};

test("the chat beside a draft the answer opens is there to start, and stays the server's once it holds it", async () => {
  const stored = waitingOnCard(draftCall, draftPause);
  serveHeld({
    stored: () => stored,
    held: async () => await Promise.resolve(null),
  });
  const ui = await openThreadPage(createClient());
  await ui.findByText(ANSWER);

  const threadId = draftChatThreadId();
  // The draft's chat is read and the server has none.
  watchChatThreadRead(threadId)({ messages: [], threadExists: false });
  expect(isChatThreadGone(threadId)).toBe(false);
  expect(expectedChatThread(threadId)).toBe(CHAT_THREAD_EXPECTATION.new);

  // The server has one, started here before or on another device.
  watchChatThreadRead(threadId)({ messages: [{}], threadExists: true });
  expect(expectedChatThread(threadId)).toBe(CHAT_THREAD_EXPECTATION.stored);
  expect(unexpected).toEqual([]);
});

const SAVE_MATTER_ID = toSafeId<"workspace">(
  "00000000-0000-7000-8000-0000000000f1",
);
const SAVED_FILE_NAME = "Lease summary (filed).docx";
const DRAFT_NOTE = "The summary is ready to file.";
const readyDraftCall = {
  ...draftCall,
  state: "complete",
  output: {
    success: true,
    destination: "draft",
    fileName: "Lease summary.docx",
  },
} as const;

// A draft is saved to a matter in steps: the page compiles it, reads the
// matter's file column and uploads it, then shows the call saved. A thread
// read landing during the upload rebuilds the idle runtime; the page shows
// the saved document in the chat it shows then.
test("a document saved while a thread refresh overtakes it shows saved in the chat the page shows", async () => {
  let stored: ThreadResponse = waitingOnCard(readyDraftCall, {});
  const upload = Promise.withResolvers<undefined>();
  const uploads: string[] = [];
  serveHeld({
    stored: () => stored,
    held: async (_request, pathname) => {
      // The saved file's bytes, which the page reads ahead for its editor.
      if (pathname.startsWith(`/v1/files/${SAVE_MATTER_ID}/`)) {
        return Response.json({ message: "Not read here" }, { status: 404 });
      }
      if (!pathname.endsWith("/upload-generated-document")) {
        return null;
      }
      uploads.push(pathname);
      await upload.promise;
      return Response.json({
        entityId: "00000000-0000-7000-8000-0000000000f2",
        fieldId: "00000000-0000-7000-8000-0000000000f3",
        fileName: SAVED_FILE_NAME,
      });
    },
  });
  const client = createClient();
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    {
      workspaces: [
        {
          client: null,
          clientId: null,
          color: null,
          defaultViewId: null,
          id: SAVE_MATTER_ID,
          lastActivityAt: new Date("2026-10-10T12:00:00.000Z"),
          name: "Lease review",
          reference: "M-0001",
          status: "active",
        },
      ],
      features: { timeBilling: false },
    },
  );
  client.setQueryData(propertiesOptions(SAVE_MATTER_ID).queryKey, [
    {
      id: toSafeId<"property">("00000000-0000-7000-8000-0000000000f4"),
      name: "Document",
      createdAt: "2026-10-10T12:00:00.000Z",
      workspaceId: SAVE_MATTER_ID,
      status: "fresh",
      kinds: null,
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    },
  ]);
  const ui = await openThreadPage(client);
  testing.fireEvent.click(
    await ui.findByRole("button", { name: "Lease review" }),
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.createDocument.continue }),
    );
  });
  await testing.waitFor(() => expect(uploads).toHaveLength(1));

  // The answer as stored now leads its draft with a note.
  const waiting = waitingOnCard(readyDraftCall, {});
  stored = {
    ...waiting,
    lastActivityAt: "2026-10-10T12:00:05.000Z",
    threadRevision: "2026-10-10T12:00:05.000Z",
    messages: waiting.messages.map((message) =>
      message.id === CARD_ASK_ID
        ? {
            ...message,
            parts: [
              { type: "text" as const, content: DRAFT_NOTE },
              ...message.parts,
            ],
          }
        : message,
    ),
  };
  await refreshThread(client);
  await ui.findByText(DRAFT_NOTE);
  await testing.act(async () => {
    upload.resolve(undefined);
  });

  await ui.findByText(SAVED_FILE_NAME);
  expect(unexpected).toEqual([]);
});

const SAVED_ENTITY_ID = "00000000-0000-7000-8000-0000000000f2";
const savedHref = entityReferenceHref({
  entityId: SAVED_ENTITY_ID,
  matterId: SAVE_MATTER_ID,
});
/** The draft once saved to the matter, as the server stores its output. */
const savedDraftCall = {
  ...draftCall,
  state: "complete",
  output: {
    success: true,
    fileName: SAVED_FILE_NAME,
    entityId: SAVED_ENTITY_ID,
    fieldId: "00000000-0000-7000-8000-0000000000f3",
    workspaceId: SAVE_MATTER_ID,
    entityRef: SAVED_ENTITY_ID,
    matterRef: SAVE_MATTER_ID,
    href: savedHref,
    mention: `[${SAVED_FILE_NAME}](${savedHref})`,
  },
} as const;

/** The chat as stored once its answer leads `call` with a note, at `at`. */
const withDraftNote = (
  call: ThreadResponse["messages"][number]["parts"][number],
  at: string,
): ThreadResponse => {
  const waiting = waitingOnCard(call, {});
  return {
    ...waiting,
    lastActivityAt: at,
    threadRevision: at,
    messages: waiting.messages.map((message) =>
      message.id === CARD_ASK_ID
        ? {
            ...message,
            parts: [
              { type: "text" as const, content: DRAFT_NOTE },
              ...message.parts,
            ],
          }
        : message,
    ),
  };
};

/** The page with a matter to save the draft to, the draft's card open. */
const openSaveableDraft = async (client: InstanceType<typeof QueryClient>) => {
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    {
      workspaces: [
        {
          client: null,
          clientId: null,
          color: null,
          defaultViewId: null,
          id: SAVE_MATTER_ID,
          lastActivityAt: new Date("2026-10-10T12:00:00.000Z"),
          name: "Lease review",
          reference: "M-0001",
          status: "active",
        },
      ],
      features: { timeBilling: false },
    },
  );
  client.setQueryData(propertiesOptions(SAVE_MATTER_ID).queryKey, [
    {
      id: toSafeId<"property">("00000000-0000-7000-8000-0000000000f4"),
      name: "Document",
      createdAt: "2026-10-10T12:00:00.000Z",
      workspaceId: SAVE_MATTER_ID,
      status: "fresh",
      kinds: null,
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
    },
  ]);
  const ui = await openThreadPage(client);
  testing.fireEvent.click(
    await ui.findByRole("button", { name: "Lease review" }),
  );
  return ui;
};

/**
 * Settles once the page's thread read holding `revision` has been handed to
 * the page: the cache hears of the read first and queues the page's update,
 * so this settles from the same queue, after it.
 */
const pageDelivered = async (
  client: InstanceType<typeof QueryClient>,
  revision: string,
) =>
  await new Promise<void>((resolve) => {
    const stop = client.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        JSON.stringify(event.query.queryKey) ===
          JSON.stringify(pageThreadKey) &&
        client.getQueryData(pageThreadKey)?.threadRevision === revision
      ) {
        stop();
        notifyManager.schedule(resolve);
      }
    });
  });

/** Whether the answer that made the draft shows it saved, as its file. */
const answerShowsSaved = (ui: ReturnType<typeof testing.render>) => {
  const answer = ui.container.querySelector(
    `[data-chat-message-id="${CARD_ASK_ID}"]`,
  );
  return (
    answer instanceof HTMLElement &&
    testing.within(answer).queryByText(SAVED_FILE_NAME) !== null
  );
};

// The save above, with a thread read that set out before the upload ended
// and lands after it: that read holds the answer as stored before the save.
// It never takes the saved document off the page, and a read after the save
// shows the thread as stored then.
test("a thread read older than a saved document never takes it off the page", async () => {
  let stored: ThreadResponse = waitingOnCard(readyDraftCall, {});
  const upload = Promise.withResolvers<undefined>();
  const uploads: string[] = [];
  let heldRead: Promise<undefined> | null = null;
  serveHeld({
    stored: () => stored,
    readAnswered: async () => await heldRead,
    held: async (_request, pathname) => {
      if (pathname.startsWith(`/v1/files/${SAVE_MATTER_ID}/`)) {
        return Response.json({ message: "Not read here" }, { status: 404 });
      }
      if (!pathname.endsWith("/upload-generated-document")) {
        return null;
      }
      uploads.push(pathname);
      await upload.promise;
      return Response.json({
        entityId: SAVED_ENTITY_ID,
        fieldId: "00000000-0000-7000-8000-0000000000f3",
        fileName: SAVED_FILE_NAME,
      });
    },
  });
  const client = createClient();
  const ui = await openSaveableDraft(client);
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("button", { name: messages.chat.createDocument.continue }),
    );
  });
  await testing.waitFor(() => expect(uploads).toHaveLength(1));

  // The answer as stored now leads its draft with a note, and a thread read
  // sets out while the upload still runs.
  stored = withDraftNote(readyDraftCall, "2026-10-10T12:00:05.000Z");
  const read = Promise.withResolvers<undefined>();
  heldRead = read.promise;
  const readsBefore = requests.length;
  const olderRead = client.refetchQueries({
    queryKey: pageThreadKey,
    exact: true,
  });
  await testing.waitFor(() =>
    expect(requests.length).toBeGreaterThan(readsBefore),
  );
  heldRead = null;

  await testing.act(async () => {
    upload.resolve(undefined);
  });
  await testing.waitFor(() => expect(answerShowsSaved(ui)).toBe(true));

  // The older read lands after the save, and the page renders it.
  await testing.act(async () => {
    const delivered = pageDelivered(client, "2026-10-10T12:00:05.000Z");
    read.resolve(undefined);
    await olderRead;
    await delivered;
  });
  expect(answerShowsSaved(ui)).toBe(true);

  // A read after the save shows the note and the saved document.
  stored = withDraftNote(savedDraftCall, "2026-10-10T12:00:06.000Z");
  await refreshThread(client);
  await ui.findByText(DRAFT_NOTE);
  expect(answerShowsSaved(ui)).toBe(true);
  expect(unexpected).toEqual([]);
});

// A draft its turn paused on is compiled on the page and its result resumes
// the turn. The server refuses the first continuation; the page tries again
// and the turn goes on.
test("a paused draft whose continuation the server refuses is tried again", async () => {
  const stored = waitingOnCard(
    draftCall,
    clientToolPause("create-document", DRAFT_CALL_ID, { ...draftInput }),
  );
  const tries: unknown[] = [];
  serveHeld({
    stored: () => stored,
    held: async (request, pathname) => {
      if (
        !pathname.endsWith("/v1/chat") ||
        request.method !== "POST" ||
        tries.length > 0
      ) {
        return null;
      }
      tries.push(await request.json());
      return Response.json(
        {
          code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          message: "Chat continuation does not match its awaited interaction",
        },
        { status: 400 },
      );
    },
  });
  const ui = await openThreadPage(createClient());
  await testing.waitFor(() => expect(tries).toHaveLength(1));

  await ui.findByText(ANSWER);
  expect(continuationsOf(DRAFT_CALL_ID)).toHaveLength(1);
  expect(unexpected).toEqual([]);
});

/** A live event of the organization, and the thread read it starts. */
const threadReadAfterChange = async (
  client: InstanceType<typeof QueryClient>,
  resource: ResourceType,
) => {
  client.setQueryData(sessionOptions.queryKey, {
    user: { ...MEMBER_SESSION.user, id: user.id },
    session: {
      ...MEMBER_SESSION.session,
      activeOrganizationId: user.activeOrganizationId,
    },
  });
  const reads = requests.length;
  await testing.act(async () => {
    applyWorkspaceRealtimeQueryActions(
      client,
      organizationResourceQueryActions({
        queryClient: client,
        organizationId: user.activeOrganizationId,
        resources: [resource],
        owner: captureSessionQueryOwner(client),
      }).map((action) => ({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        ...action,
      })),
    );
    await testing.waitFor(() => expect(requests).toHaveLength(reads + 1));
  });
  await testing.waitFor(() =>
    expect(client.isFetching({ queryKey: pageThreadKey, exact: true })).toBe(0),
  );
};

test("a chat read again keeps the text being typed, the older page and the place", async () => {
  const OLDER_QUESTION = "Who signs for the landlord?";
  serveSavedBuilder({
    thread: { ...turnBy(SELF_PERSON, "owner"), olderCursor: "older-page" },
    older: {
      authorship: { type: "owner" as const },
      messages: [
        {
          createdAt: "2026-10-10T11:00:00.000Z",
          edited: false,
          id: toSafeId<"chatMessage">("00000000-0000-7000-8000-0000000000e1"),
          revision: 0,
          parts: [{ content: OLDER_QUESTION, type: "text" }],
          role: "user",
        },
      ],
      olderCursor: null,
    },
  });
  const client = createClient();
  const prompt = "And who signs for the tenant?";
  draftPrompt(prompt);
  const ui = await openThreadPage(client);
  await ui.findByText(ANSWER);
  const loadEarlier = ui.queryByRole("button", {
    name: messages.chat.loadEarlierMessages,
  });
  if (loadEarlier !== null) {
    await testing.act(async () => {
      testing.fireEvent.click(loadEarlier);
    });
  }
  await ui.findByText(OLDER_QUESTION, { selector: "[data-chat-turn-id] *" });
  const textbox = ui.getByRole("textbox");
  const viewport = ui
    .getByRole("log")
    .querySelector("[data-slot=scroll-area-viewport]");
  if (viewport === null) {
    throw new TypeError("Expected the chat to scroll its messages");
  }
  viewport.scrollTop = 40;

  await threadReadAfterChange(client, RESOURCE_TYPE.CHAT_THREAD);

  expect(ui.getByRole("textbox")).toBe(textbox);
  expect(textbox.textContent).toBe(prompt);
  ui.getByText(OLDER_QUESTION, { selector: "[data-chat-turn-id] *" });
  ui.getByText(ANSWER);
  expect(viewport.isConnected).toBe(true);
  expect(viewport.scrollTop).toBe(40);
  expect(unexpected).toEqual([]);
});

test("a chat read again while it answers keeps the answer going", async () => {
  serveSavedBuilder();
  const served = globalThis.fetch;
  const encoder = new TextEncoder();
  const answer = Promise.withResolvers<{
    controller: ReadableStreamDefaultController<Uint8Array>;
    runId: string;
  }>();
  const messageId = "answer-under-way";
  const timestamp = 1_791_633_600_000;
  const event = (payload: Record<string, unknown>) =>
    encoder.encode(`data: ${JSON.stringify({ timestamp, ...payload })}\n\n`);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        !new URL(request.url).pathname.endsWith("/chat") ||
        request.method !== "POST"
      ) {
        return await served(request);
      }
      const body: unknown = await request.json();
      sends.push(body);
      if (
        typeof body !== "object" ||
        body === null ||
        !("runId" in body) ||
        typeof body.runId !== "string"
      ) {
        throw new TypeError("Expected the page to send a chat runId");
      }
      const { runId } = body;
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => answer.resolve({ controller, runId }),
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = createClient();
  draftPrompt("Draft the notice clause");
  const ui = await openThreadPage(client);
  await send(ui, 1);
  const { controller, runId } = await answer.promise;
  await testing.act(async () => {
    controller.enqueue(
      event({
        type: EventType.RUN_STARTED,
        runId,
        threadId: threadRef.threadId,
      }),
    );
    controller.enqueue(
      event({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      }),
    );
    controller.enqueue(
      event({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "Either party may",
      }),
    );
  });
  await testing.waitFor(() =>
    expect(ui.getByRole("log").textContent).toContain("Either party may"),
  );

  await threadReadAfterChange(client, RESOURCE_TYPE.CHAT_THREAD);

  // The stored thread does not hold the turn yet; the page still does.
  expect(ui.getByRole("log").textContent).toContain("Either party may");
  ui.getByRole("button", { name: messages.chat.stopResponse });
  await testing.act(async () => {
    controller.enqueue(
      event({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: " end the lease.",
      }),
    );
  });
  await testing.waitFor(() =>
    expect(ui.getByRole("log").textContent).toContain(
      "Either party may end the lease.",
    ),
  );
  await testing.act(async () => {
    controller.enqueue(event({ type: EventType.TEXT_MESSAGE_END, messageId }));
    controller.enqueue(
      event({
        type: EventType.RUN_FINISHED,
        runId,
        threadId: threadRef.threadId,
        finishReason: "stop",
      }),
    );
    controller.close();
  });
  await testing.waitFor(() =>
    expect(
      ui.queryByRole("button", { name: messages.chat.stopResponse }) === null,
    ).toBe(true),
  );
  expect(sends).toHaveLength(1);
  expect(unexpected).toEqual([]);
});
