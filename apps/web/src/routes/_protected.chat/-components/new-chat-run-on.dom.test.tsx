import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { EventType } from "@tanstack/ai";
import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import {
  type ChatLastRunOn,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  chatRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf, settledWithin, WaitTimeoutError } from "@stll/test-kit";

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
const { FakeRecorder, FakeTrack } =
  await import("@/__fixtures__/dictation-recorder");
const { Route: LayoutRoute } = await import("../route");
const { Route: MatterNewRoute } =
  await import("../workspaces/$workspaceId/new");
const previousFetch = globalThis.fetch;

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { ChatEditorProvider } =
  await import("@/components/chat-editor-provider");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { roleOptions } = await import("@/lib/auth-queries");
const { localAgentsSettings } =
  await import("@/__fixtures__/local-agents-settings");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { readDraftMatters, readDraftPlace, useChatDraftStore } =
  await import("@/lib/chat-draft-store");
const { setChatAnonymized, useChatAnonymizedStore } =
  await import("@/lib/chat-anonymized-store");
const { chatThreadOptions } = await import("@/features/chat/queries");
const { useChatWebSearchPreferenceStore } =
  await import("@/lib/chat-web-search-store");
const { browserStorage } = await import("@/lib/account/browser-storage");
const { releaseUserStorage, userStorageKey } =
  await import("@/lib/account/user-scoped-storage");
const { installUserScopedStorage } =
  await import("@/lib/account/install-user-scoped-storage");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { toSafeId } = await import("@/lib/safe-id");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { Route: ChatIndexRoute } = await import("../index");
const { newChatSearch } = await import("@/features/chat/lib/chat-skill-link");
const { loadLinkedChat } = await import("@/features/chat/lib/load-linked-chat");
const { Route: NewChatRoute } = await import("../../_protected.chat_.new");
const { ChatThreadPage } = await import("./chat-thread.page");
const desktopBridge = await import("@/lib/desktop-bridge");

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

/** One connected computer whose Codex is ready. */
const READINESS: ChatLocalRunReadiness = {
  status: "enabled",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.9.91",
      connected: true,
      lastSeenAt: "2026-11-03T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: "0.50.0",
          capabilities: ["approvals"],
          approvalModes: ["ask"],
          models: [
            { id: CODEX.model, label: "GPT-5 Codex", reasoningEfforts: [] },
          ],
        },
      ],
    },
  ],
  maxApprovals: "full_auto",
};

/** The same computer, not connected now: its last report still names Codex. */
const OFFLINE: ChatLocalRunReadiness = {
  ...READINESS,
  runners: READINESS.runners.map((runner) => ({ ...runner, connected: false })),
};

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const IN_CLOUD: ChatRunTarget = { kind: "cloud", approvals: "ask" };
const NEW_CLOUD: ChatRunTarget = { kind: "cloud", approvals: "full_auto" };

const LAST_ON_CODEX: ChatLastRunOn = {
  kind: "local",
  harness: "codex",
  model: CODEX.model,
  reasoningEffort: null,
};

const localTarget = ({ folder, ...target }: ChatLocalRunTarget) =>
  folder === undefined ? target : { ...target, folder };
const responseTarget = (target: ChatRunTarget) =>
  target.kind === "local" ? localTarget(target) : target;

/** A thread nobody has written to yet, as the server reads a new chat's draft. */
const draftThread = ({
  start,
  lastRunOn,
  stored,
  exists,
  webSearchAvailable,
  webSearchEnabled,
}: {
  start: ChatRunTarget;
  lastRunOn: ChatLastRunOn | null;
  stored: ChatRunTarget | null;
  exists: boolean;
  webSearchAvailable: boolean;
  webSearchEnabled: boolean;
}): ThreadResponse => ({
  access: { type: "owner" as const, sharing: "private" as const },
  authorship: { type: "owner" as const },
  activeSkill: null,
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
  runTarget: responseTarget(stored ?? start),
  runTargetSource: stored === null ? "available" : "chat",
  lastRunOn,
  threadExists: exists,
  threadRevision: "2026-10-10T12:00:00.000Z",
  usedAnonymization: false,
  webSearchAvailable,
  webSearchEnabled,
});

/** Where browsers kept the last choice before the server did. */
const BROWSER_CHOICES_KEY = "stella.chat.runOnPreference";

const ANSWER = "Done on your computer.";

/**
 * The server: the draft's row stores what the model menu PATCHes, every read
 * of the thread returns it, and a send answers with one short turn.
 */
const serve = ({
  start = IN_CLOUD,
  lastRunOn = null,
  answerReads = async () => await Promise.resolve("read"),
  readiness = READINESS,
  aiAvailability = aiAvailableResponse(),
  webSearchAvailable = false,
  holdTurns = false,
  refusesTurns = false,
}: {
  /** Where the server starts a chat that stores no place. */
  start?: ChatRunTarget | ((threadId: string) => ChatRunTarget);
  /** The member's last choice, as the server keeps it. */
  lastRunOn?: ChatLastRunOn | null;
  /** Holds each read of a chat until it settles, and says how it ends. */
  answerReads?: () => Promise<"read" | "failed">;
  /** The member's computers as the API reads them at each read. */
  readiness?: ChatLocalRunReadiness | Promise<ChatLocalRunReadiness>;
  aiAvailability?: OrganizationAIAvailability;
  webSearchAvailable?: boolean;
  /** Keep each turn's stream open after it starts until `finishTurns`. */
  holdTurns?: boolean;
  /** Refuse each turn before anything of it is stored. */
  refusesTurns?: boolean;
} = {}) => {
  const turnsFinish = Promise.withResolvers<undefined>();
  if (!holdTurns) {
    turnsFinish.resolve(undefined);
  }
  const firstSend = Promise.withResolvers<undefined>();
  const state = {
    /** Settles with the first turn a client asks for. */
    sent: firstSend.promise,
    finishTurns: () => {
      turnsFinish.resolve(undefined);
    },
    stored: null as ChatRunTarget | null,
    /** What the server was told of the last choice, and each read after it. */
    choices: [] as unknown[],
    refusesTurns,
    /** The matters of the chat once the server has its first message. */
    takenWithMatters: null as ThreadResponse["contextMatterIds"] | null,
    /** Whether a write created the draft's row. */
    exists: false,
    webSearchEnabled: false,
    threadIds: new Set<string>(),
    patches: [] as unknown[],
    sends: [] as unknown[],
    unexpected: [] as string[],
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, searchParams } = new URL(request.url);
      const read = /\/chat\/threads\/([^/]+)\/messages$/u.exec(pathname);
      if (read?.[1] !== undefined) {
        state.threadIds.add(read[1]);
        state.choices.push(searchParams.get("placeChoice"));
        if ((await answerReads()) === "failed") {
          return Response.json({ message: "Not read" }, { status: 503 });
        }
        const draft = draftThread({
          start: typeof start === "function" ? start(read[1]) : start,
          lastRunOn,
          stored: state.stored,
          exists: state.exists,
          webSearchAvailable,
          webSearchEnabled: state.webSearchEnabled,
        });
        return Response.json(
          state.takenWithMatters === null
            ? draft
            : ({
                ...draft,
                contextMatterIds: state.takenWithMatters,
                lastActivityAt: "2026-10-10T12:00:00.000Z",
                messages: [
                  {
                    createdAt: "2026-10-10T12:00:00.000Z",
                    edited: false,
                    id: toSafeId<"chatMessage">(
                      "00000000-0000-7000-8000-000000000301",
                    ),
                    parts: [{ content: "Run the tests", type: "text" }],
                    revision: 0,
                    role: "user",
                  },
                  {
                    createdAt: "2026-10-10T12:00:01.000Z",
                    edited: false,
                    id: toSafeId<"chatMessage">(
                      "00000000-0000-7000-8000-000000000302",
                    ),
                    parts: [{ content: ANSWER, type: "text" }],
                    revision: 0,
                    role: "assistant",
                  },
                ],
                threadExists: true,
              } satisfies ThreadResponse),
        );
      }
      // Web search turned on creates the draft's row, with no run target.
      if (
        /\/chat\/threads\/[^/]+$/u.test(pathname) &&
        request.method === "PATCH"
      ) {
        const body = v.parse(
          v.object({ webSearchEnabled: v.boolean() }),
          await request.json(),
        );
        state.exists = true;
        state.webSearchEnabled = body.webSearchEnabled;
        return Response.json({ webSearchEnabled: body.webSearchEnabled });
      }
      if (
        /\/chat\/threads\/[^/]+\/model$/u.test(pathname) &&
        request.method === "PATCH"
      ) {
        const body: unknown = await request.json();
        state.patches.push(body);
        const patch = v.safeParse(
          v.object({ runTarget: v.optional(chatRunTargetSchema) }),
          body,
        );
        if (!patch.success) {
          throw new TypeError("Expected the page to PATCH a run target");
        }
        state.exists = true;
        if (patch.output.runTarget !== undefined) {
          state.stored = patch.output.runTarget;
        }
        return Response.json(body);
      }
      if (pathname.endsWith("/organization-settings/my-chat-run-on")) {
        const body: unknown = await request.json();
        state.choices.push(body);
        return Response.json({ lastRunOn: null });
      }
      if (pathname.endsWith("/chat/local-runners")) {
        return Response.json(await readiness);
      }
      if (pathname.endsWith("/chat") && request.method === "POST") {
        const body: unknown = await request.json();
        state.sends.push(body);
        firstSend.resolve(undefined);
        if (state.refusesTurns) {
          await turnsFinish.promise;
          return Response.json(
            { message: "The message was not stored" },
            { status: 500 },
          );
        }
        const sent = v.safeParse(
          v.object({
            forwardedProps: v.object({
              contextMatterIds: v.array(v.string()),
              runTarget: v.optional(chatRunTargetSchema),
            }),
          }),
          body,
        );
        if (sent.success) {
          state.stored = sent.output.forwardedProps.runTarget ?? state.stored;
          state.takenWithMatters =
            sent.output.forwardedProps.contextMatterIds.map((id) =>
              toSafeId<"workspace">(id),
            );
        }
        const runId =
          typeof body === "object" &&
          body !== null &&
          "runId" in body &&
          typeof body.runId === "string"
            ? body.runId
            : "run";
        const threadId =
          typeof body === "object" &&
          body !== null &&
          "threadId" in body &&
          typeof body.threadId === "string"
            ? body.threadId
            : "thread";
        const at = 1_791_633_600_000;
        const events = [
          { type: EventType.RUN_STARTED, runId, threadId, timestamp: at },
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: "answer-1",
            role: "assistant",
            timestamp: at,
          },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "answer-1",
            delta: ANSWER,
            timestamp: at,
          },
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: "answer-1",
            timestamp: at,
          },
          {
            type: EventType.RUN_FINISHED,
            runId,
            threadId,
            timestamp: at,
            finishReason: "stop",
          },
        ];
        const frame = (event: (typeof events)[number]) =>
          new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
        const [started, ...rest] = events;
        return new Response(
          new ReadableStream<Uint8Array>({
            start: async (controller) => {
              if (started !== undefined) {
                controller.enqueue(frame(started));
              }
              await turnsFinish.promise;
              for (const event of rest) {
                controller.enqueue(frame(event));
              }
              controller.close();
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      // The page's own reads around the composer: no chats, skills or models
      // of stella's that this test picks.
      if (pathname.endsWith("/chat/threads") && request.method === "GET") {
        return Response.json({
          global: [],
          nextCursor: null,
          workspaces: [],
        } satisfies WebApiRoutes["chat"]["threads"]["get"]["response"][200]);
      }
      if (
        pathname.endsWith("/ai/email-skills") &&
        searchParams.get("purpose") === "chat"
      ) {
        return Response.json({
          skills: [
            {
              chat: { id: "a".repeat(64), workspaceId: null },
              installedId: "00000000-0000-7000-8000-00000000eeee",
              name: "Lease review",
              slug: "lease-review",
              description: "Review a lease",
              needs: null,
            },
          ],
        });
      }
      if (pathname.endsWith("/skills")) {
        return Response.json({
          builtIn: [],
          installed: [],
          canManageTeam: false,
          limit: 100,
          nextCursor: null,
        } satisfies WebApiRoutes["skills"]["get"]["response"][200]);
      }
      if (pathname.endsWith("/chat/skill-availability")) {
        return Response.json({
          unavailable: [],
          unavailableHere: [],
          catalogIds: [],
        });
      }
      if (pathname.endsWith("/chat/model-options")) {
        return Response.json({
          options: [],
          defaultValue: null,
          benchmarkOptions: [],
          benchmarkMetadata: {
            benchmarkName: "",
            licence: "",
            publishDate: "",
            sourceUrl: "",
            typicalCallInputTokens: 0,
            typicalCallOutputTokens: 0,
          },
        } satisfies WebApiRoutes["chat"]["model-options"]["get"]["response"][200]);
      }
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailability);
      }
      // The thread page's own reads: nothing granted, queued, suggested or
      // running in the background, and no connectors.
      if (pathname.endsWith("/chat/tool-grants")) {
        return Response.json({ grants: [] });
      }
      if (/\/chat\/threads\/[^/]+\/queue$/u.test(pathname)) {
        return Response.json({ hold: null, items: [] });
      }
      if (/\/chat\/threads\/[^/]+\/suggested-prompts$/u.test(pathname)) {
        return Response.json({ prompts: [] });
      }
      if (/\/chat\/threads\/[^/]+\/comments$/u.test(pathname)) {
        return Response.json({ items: [], nextCursor: null });
      }
      if (/\/chat\/threads\/[^/]+\/background-tasks$/u.test(pathname)) {
        return Response.json({ count: 0 });
      }
      if (/\/chat\/threads\/[^/]+\/read-state$/u.test(pathname)) {
        return Response.json({ readState: "read" });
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
      if (pathname.startsWith("/api/auth/")) {
        return Response.json(null);
      }
      const dictation = chatDictationModels(pathname, request);
      if (dictation !== undefined) {
        return dictation;
      }
      state.unexpected.push(`${request.method} ${pathname}`);
      return Response.json(
        { message: `Unexpected page test request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  return state;
};

const clients: InstanceType<typeof QueryClient>[] = [];
let restoreMic: (() => void) | undefined;
/** Whom the pages of `openNewChat` are opened for, read on each navigation. */
let signedIn = user;

afterEach(async () => {
  signedIn = user;
  await testing.act(async () => stellaToast.dismiss());
  testing.cleanup();
  restoreMic?.();
  restoreMic = undefined;
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  __resetChatRequestStateForTests();
  useChatDraftStore.setState({
    draftMattersByThreadKey: {},
    draftPlaceByThreadKey: {},
    draftsByThreadKey: {},
  });
  browserStorage("local")?.removeItem(userStorageKey(BROWSER_CHOICES_KEY));
  useChatAnonymizedStore.setState({ sendModes: {} });
  useChatWebSearchPreferenceStore.setState({ enabledPreference: false });
  globalThis.fetch = previousFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "member");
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

/** The new-chat page, with the thread route the first send moves to: empty,
 *  unless the test reads the thread page there. */
const openNewChat = async (
  client: InstanceType<typeof QueryClient>,
  {
    showsThread = false,
    matter = false,
    beforeThread,
  }: {
    showsThread?: boolean;
    matter?: boolean;
    beforeThread?: () => Promise<void>;
  } = {},
) => {
  const NewChat = ChatIndexRoute.options.component;
  const NewChatUrl = NewChatRoute.options.component;
  if (NewChat === undefined || NewChatUrl === undefined) {
    throw new Error("A new-chat route renders no component");
  }
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: signedIn }),
    // Above the pages, as the app mounts it.
    component: () => (
      <ToastProvider closeLabel="Close notification">
        <ChatEditorProvider>
          <router.Outlet />
        </ChatEditorProvider>
      </ToastProvider>
    ),
  });
  const Layout = LayoutRoute.options.component;
  const MatterNew = MatterNewRoute.options.component;
  if (!Layout || !MatterNew) {
    throw new Error("Missing chat routes");
  }
  const layout = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat",
    component: Layout,
  });
  const workspaceId = "00000000-0000-7000-8000-00000000aa11";
  const matterNew = router.createRoute({
    getParentRoute: () => layout,
    path: "workspaces/$workspaceId/new",
    component: MatterNew,
  });
  const matterThread = router.createRoute({
    getParentRoute: () => layout,
    path: "workspaces/$workspaceId/$threadId",
    component: () => {
      const threadId = matterThread.useParams({
        select: (params) => toChatThreadId(params.threadId),
      });
      return (
        <ChatThreadPage
          threadRef={{ scope: "workspace", threadId, workspaceId }}
          workspaceId={workspaceId}
        />
      );
    },
  });
  const index = router.createRoute({
    getParentRoute: () => layout,
    path: "/",
    component: NewChat,
  });
  const thread = router.createRoute({
    getParentRoute: () => layout,
    path: "$threadId",
    beforeLoad: async () => {
      await beforeThread?.();
    },
    component: () => {
      const threadId = thread.useParams({
        select: (params) => toChatThreadId(params.threadId),
      });
      return showsThread ? (
        <ChatThreadPage threadRef={{ scope: "global", threadId }} />
      ) : null;
    },
  });
  const elsewhere = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/elsewhere",
    component: () => null,
  });
  const newChatUrl = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat/new",
    validateSearch: newChatSearch,
    beforeLoad: loadLinkedChat,
    component: NewChatUrl,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([
        layout.addChildren([index, thread, matterNew, matterThread]),
        newChatUrl,
        elsewhere,
      ]),
    ]),
    history: router.createMemoryHistory({
      initialEntries: [
        matter ? `/chat/workspaces/${workspaceId}/new` : "/chat",
      ],
    }),
    isServer: false,
  });
  await appRouter.load();
  const ui = testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <AIAvailabilityProvider>
                <router.RouterProvider router={appRouter} />
              </AIAvailabilityProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  await ui.findByRole("textbox");
  return { ui, appRouter };
};

/**
 * `/chat/new`, which every New chat control on a thread opens (the header's,
 * the composer's (+) menu, `/new`): it redirects to a fresh id that the
 * thread page shows as a chat the server holds no row for.
 */
const openNewChatUrl = async (
  client: InstanceType<typeof QueryClient>,
  startUrl = "/chat/new",
) => {
  const Redirect = NewChatRoute.options.component;
  if (Redirect === undefined) {
    throw new Error("The /chat/new route renders no component");
  }
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const newChat = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat/new",
    validateSearch: newChatSearch,
    beforeLoad: loadLinkedChat,
    component: Redirect,
  });
  const thread = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/chat/$threadId",
    component: () => {
      const threadId = thread.useParams({
        select: (params) => toChatThreadId(params.threadId),
      });
      return (
        <ChatEditorProvider>
          <ChatThreadPage threadRef={{ scope: "global", threadId }} />
        </ChatEditorProvider>
      );
    },
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([newChat, thread]),
    ]),
    history: router.createMemoryHistory({ initialEntries: [startUrl] }),
    isServer: false,
  });
  await appRouter.load();
  const ui = testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <AIAvailabilityProvider>
                <router.RouterProvider router={appRouter} />
              </AIAvailabilityProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
  await ui.findByRole("textbox");
  expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u);
  expect(appRouter.state.location.pathname).not.toBe("/chat/new");
  return { ui, appRouter };
};

/** Write into the new chat's composer, whose thread id the page chose. */
const typeDraft = (server: ReturnType<typeof serve>, text: string) => {
  const [threadId, ...others] = [...server.threadIds];
  if (threadId === undefined || others.length > 0) {
    throw new Error("Expected the page to read exactly one draft thread");
  }
  typeInto(threadId, text);
};

const typeInto = (threadId: string, text: string) => {
  testing.act(() => {
    useChatDraftStore.getState().insertInlineContent(
      getChatThreadKey({
        scope: "global",
        threadId: toChatThreadId(threadId),
      }),
      [{ type: "text", text }],
    );
  });
};

const recordFailedTake = async (
  ui: Awaited<ReturnType<typeof openNewChat>>["ui"],
) => {
  const audio = await import("@/components/chat/chat-dictation-audio");
  const post = spyOn(audio, "transcribeDictationAudio")
    .mockResolvedValueOnce({ type: "error", error: new Error("Offline") })
    .mockResolvedValue({ type: "text", text: "Recovered." });
  const track = new FakeTrack();
  const mic = mock(
    async () =>
      await Promise.resolve({
        getTracks: () => [track],
        getAudioTracks: () => [track],
      }),
  );
  const devices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const recorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: mic },
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: FakeRecorder,
  });
  restoreMic = () => {
    if (devices) {
      Object.defineProperty(navigator, "mediaDevices", devices);
    } else {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
    if (recorder) {
      Object.defineProperty(globalThis, "MediaRecorder", recorder);
    } else {
      Reflect.deleteProperty(globalThis, "MediaRecorder");
    }
    FakeRecorder.made.length = 0;
  };
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.dictate }),
  );
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.dictationFinish }),
  );
  await ui.findByRole("button", { name: messages.chat.dictationSave });
  return { post, mic };
};

test.each(["Send", "Enter", "matter", "saved", "transcribing"])(
  "the first message keeps the recording in the opened chat (%s)",
  async (via) => {
    const reading = Promise.withResolvers<"read">();
    const server = serve({
      answerReads: async () =>
        via === "transcribing" ? await reading.promise : "read",
    });
    const matter = via === "matter";
    const { ui, appRouter } = await openNewChat(createClient(), {
      showsThread: true,
      matter,
    });
    const { post, mic } = await recordFailedTake(ui);
    const original = post.mock.calls[0]?.[0].audio;
    expect(await original?.text()).toBe("recorded");
    const path = appRouter.state.location.pathname;
    const field = ui.getByRole("textbox");
    if (matter) {
      expect(path).toMatch(/^\/chat\/workspaces\/[^/]+\/(?!new$)[^/]+$/u);
    } else {
      expect(path).toBe("/chat");
    }
    if (via === "saved") {
      const downloads = await import("@/lib/utils");
      const save = spyOn(downloads, "downloadFile").mockImplementation(
        () => undefined,
      );
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.chat.dictationSave }),
      );
      expect(save).toHaveBeenCalledTimes(1);
    }
    field.textContent = "First message";
    testing.fireEvent.input(field);
    const send = () =>
      ui.getByRole("button", { name: messages.chat.sendPrompt });
    await testing.waitFor(() => expect(isDisabledControl(send())).toBe(false));
    if (via === "Enter") {
      testing.fireEvent.keyDown(field, {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
      });
    } else {
      testing.fireEvent.click(send());
    }
    if (via === "transcribing") {
      post.mockImplementationOnce(async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve());
        });
        return { type: "silent" };
      });
      await pressWhenEnabled(() =>
        ui.getByRole("button", { name: messages.common.tryAgain }),
      );
      expect(post).toHaveBeenCalledTimes(2);
      reading.resolve("read");
    }
    await testing.waitFor(() => expect(server.sends).toHaveLength(1));
    if (matter) {
      expect(appRouter.state.location.pathname).toBe(path);
      expect(ui.getByRole("textbox") === field).toBe(true);
    } else {
      await testing.waitFor(() =>
        expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
      );
      await testing.waitFor(() => expect(field.isConnected).toBe(false));
    }
    await ui.findByRole("button", { name: messages.chat.dictationSave });
    expect(server.unexpected).toEqual([]);
    if (via === "saved") {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.common.delete }),
      );
      expect(ui.getByRole("alert").textContent).not.toContain(
        messages.chat.dictationUnsaved,
      );
      return;
    }
    await pressWhenEnabled(() =>
      ui.getByRole("button", { name: messages.common.tryAgain }),
    );
    await testing.waitFor(() =>
      expect(ui.getByRole("textbox").textContent).toContain("Recovered."),
    );
    expect(post.mock.calls.at(-1)?.[0].audio === original).toBe(true);
    expect(post).toHaveBeenCalledTimes(via === "transcribing" ? 3 : 2);
    expect(mic).toHaveBeenCalledTimes(1);
    expect(server.sends).toHaveLength(1);
  },
);
test.each(["save", "retry succeeds", "retry fails", "detour"])(
  "the opening chat takes the latest dictation state (%s)",
  async (change) => {
    const server = serve();
    const ready = Promise.withResolvers<undefined>();
    const opened = mock(async () => await ready.promise);
    const { ui, appRouter } = await openNewChat(createClient(), {
      showsThread: true,
      beforeThread: opened,
    });
    const { post } = await recordFailedTake(ui);
    const field = ui.getByRole("textbox");
    typeDraft(server, "A message");
    await pressWhenEnabled(() =>
      ui.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    await testing.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    expect(field.isConnected).toBe(true);
    const save = () =>
      ui.getByRole("button", { name: messages.chat.dictationSave });
    if (change === "detour") {
      const [id] = server.threadIds;
      if (!id) {
        throw new Error("Missing first thread");
      }
      const other = "00000000-0000-7000-8000-000000000022";
      const sent = server.takenWithMatters;
      server.takenWithMatters = null;
      await testing.act(async () => {
        const second = appRouter.navigate({ href: `/chat/${other}` });
        ready.resolve(undefined);
        await second;
      });
      expect(appRouter.state.location.pathname).toBe(`/chat/${other}`);
      expect(
        ui.queryByRole("button", { name: messages.chat.dictationSave }),
      ).toBeNull();
      server.takenWithMatters = sent;
      await testing.act(async () => {
        await appRouter.navigate({ href: `/chat/${id}` });
      });
    } else {
      if (change === "save") {
        const downloads = await import("@/lib/utils");
        spyOn(downloads, "downloadFile").mockImplementation(() => undefined);
        testing.fireEvent.click(save());
      } else {
        if (change === "retry fails") {
          post.mockResolvedValueOnce({ type: "silent" });
        }
        await pressWhenEnabled(() =>
          ui.getByRole("button", { name: messages.common.tryAgain }),
        );
        if (change === "retry succeeds") {
          await testing.waitFor(() =>
            expect(field.textContent).toBe("Recovered."),
          );
        } else {
          await ui.findByText(messages.chat.dictationSilent);
        }
      }
      ready.resolve(undefined);
    }
    await testing.waitFor(() => expect(field.isConnected).toBe(false));
    const shown = await ui.findByRole("textbox");
    if (change === "retry succeeds") {
      await testing.waitFor(() => expect(shown.textContent).toBe("Recovered."));
      expect(
        ui.queryByRole("button", { name: messages.chat.dictationSave }),
      ).toBeNull();
    } else {
      await testing.waitFor(() => expect(save()).toBeDefined());
      if (change === "retry fails") {
        expect(ui.getByText(messages.chat.dictationSilent)).toBeDefined();
      }
      if (change === "save") {
        testing.fireEvent.click(
          ui.getByRole("button", { name: messages.common.delete }),
        );
        expect(ui.getByRole("alert").textContent).not.toContain(
          messages.chat.dictationUnsaved,
        );
      }
    }
    expect(server.sends).toHaveLength(1);
    expect(server.unexpected).toEqual([]);
  },
);

const AUTO_LABEL = messages.chat.modelSelector.autoLabel;
/** The where chip of a chat on the member's computer, by its full name. */
const CODEX_LABEL = "Runs on: Your computer, Codex";
const CLOUD_LABEL = "Runs on: Cloud";

const chooseCodex = async (
  ui: ReturnType<typeof testing.render>,
  trigger: HTMLElement,
) => {
  await testing.act(async () => {
    testing.fireEvent.click(trigger);
  });
  const computer = await ui.findByText(messages.chat.runOn.yourComputer);
  await testing.act(async () => {
    testing.fireEvent.click(computer);
  });
  const codex = await ui.findByText("Codex");
  await testing.act(async () => {
    testing.fireEvent.click(codex);
  });
};

test("a new chat runs on the member's computer when they choose it, and its first send goes there", async () => {
  const server = serve();
  const client = createClient();
  const { ui, appRouter } = await openNewChat(client);

  // Codex recommends one model and offers only Ask on this computer.
  expect(await ui.findByRole("button", { name: AUTO_LABEL })).toBeTruthy();
  const trigger = await ui.findByRole("button", { name: CLOUD_LABEL });
  await chooseCodex(ui, trigger);

  // The choice is stored on the draft's row and reads back on the dock.
  await testing.waitFor(() =>
    expect(server.patches).toEqual([
      {
        expectedThread: "new",
        model: null,
        reasoningEffort: null,
        runTarget: CODEX,
      },
    ]),
  );
  expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
  // The model chip names the agent's model.
  expect(await ui.findByRole("button", { name: "GPT-5 Codex" })).toBeTruthy();

  typeDraft(server, "Run the tests");
  await pressWhenEnabled(() =>
    ui.getByRole("button", {
      name: messages.chat.sendPrompt,
    }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.sends.at(0)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  // The next new chat starts there.
  expect(server.choices).toContainEqual({
    lastRunOn: LAST_ON_CODEX,
    origin: "picked",
  });
  expect(server.unexpected).toEqual([]);
});

/** Type into the new chat and send; the request the page sent. */
const sendFirstTurn = async (
  server: ReturnType<typeof serve>,
  ui: ReturnType<typeof testing.render>,
) => {
  typeDraft(server, "Run the tests");
  await pressWhenEnabled(() =>
    ui.getByRole("button", {
      name: messages.chat.sendPrompt,
    }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  return server.sends.at(0);
};

test("a new chat opens on the member's last Run on choice, and its first send goes there", async () => {
  const server = serve({ start: CODEX });
  const client = createClient();
  const { ui } = await openNewChat(client);

  expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
  expect(await sendFirstTurn(server, ui)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });
  // The server knows the choice; nothing was written to start there.
  expect(new Set(server.choices)).toEqual(new Set(["offered"]));
  expect(server.patches).toEqual([]);
  expect(server.unexpected).toEqual([]);
});

test.each([
  { place: "the computer", start: CODEX },
  { place: "the cloud", start: IN_CLOUD },
])(
  "a message sent before the page knows where the chat starts waits, and goes to $place",
  async ({ start }) => {
    // The thread page answers immediately. The composer must wait for its own
    // read and the organization's approval limit before sending.
    const readiness = Promise.withResolvers<ChatLocalRunReadiness>();
    const rowRead = Promise.withResolvers<"read">();
    const reads = [rowRead.promise];
    const server = serve({
      start,
      readiness: readiness.promise,
      answerReads: async () => await (reads.shift() ?? "read"),
    });
    const { ui } = await openNewChat(createClient());
    await testing.waitFor(() => expect(server.threadIds.size).toBe(1));
    typeDraft(server, "Run the tests");
    const send = await ui.findByRole("button", {
      name: messages.chat.sendPrompt,
    });
    await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
    await testing.act(async () => {
      testing.fireEvent.click(send);
    });
    // Nothing leaves while the row's read is open.
    expect(
      await rejectionOf(
        settledWithin(server.sent, {
          timeoutMs: 500,
          description: "a send before the row's read",
        }),
      ),
    ).toBeInstanceOf(WaitTimeoutError);

    await testing.act(async () => {
      rowRead.resolve("read");
      await rowRead.promise;
    });
    // Knowing the place still leaves the organization's approval limit unread.
    expect(server.sends).toEqual([]);
    await testing.act(async () => {
      readiness.resolve({ ...READY_WITH_EFFORTS, maxApprovals: "ask" });
      await readiness.promise;
    });
    await testing.waitFor(() => expect(server.sends).toHaveLength(1));
    expect(server.sends.at(0)).toMatchObject({
      forwardedProps: { runTarget: start },
    });
    expect(server.unexpected).toEqual([]);
  },
);

test.each([
  { place: "the computer", start: CODEX, next: IN_CLOUD, expected: CODEX },
  { place: "the cloud", start: IN_CLOUD, next: CODEX, expected: NEW_CLOUD },
])(
  "a message waiting for its chat's start goes to $place that chat starts on, though /new shows another chat meanwhile",
  async ({ start, next, expected }) => {
    const firstRead = Promise.withResolvers<"read">();
    const reads = [firstRead.promise];
    let waitingId = "";
    const server = serve({
      start: (threadId) => (threadId === waitingId ? start : next),
      answerReads: async () => await (reads.shift() ?? "read"),
    });
    const { ui } = await openNewChat(createClient());
    await testing.waitFor(() => expect(server.threadIds.size).toBe(1));
    waitingId = [...server.threadIds].join(",");
    typeDraft(server, "Run the tests");
    const send = await ui.findByRole("button", {
      name: messages.chat.sendPrompt,
    });
    await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
    await testing.act(async () => {
      testing.fireEvent.click(send);
    });

    // The next chat starts elsewhere, and its read answers first.
    typeInto(waitingId, "/new");
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      );
    });
    await testing.waitFor(() => expect(server.threadIds.size).toBe(2));
    await testing.act(async () => {
      firstRead.resolve("read");
      await firstRead.promise;
    });
    await testing.waitFor(() => expect(server.sends).toHaveLength(1));
    expect(server.sends.at(0)).toMatchObject({
      threadId: waitingId,
      forwardedProps: { runTarget: expected },
    });
    expect(server.unexpected).toEqual([]);
  },
);

test("a message whose chat's start could not be read stays in the composer until the chat shows where it runs", async () => {
  let outcome: "read" | "failed" = "failed";
  const server = serve({
    start: CODEX,
    answerReads: async () => await Promise.resolve(outcome),
  });
  const { ui, appRouter } = await openNewChat(createClient());
  await testing.waitFor(() => expect(server.threadIds.size).toBe(1));
  await recordFailedTake(ui);
  const kept = ui.getByRole("button", { name: messages.chat.dictationSave });
  typeDraft(server, "Run the tests");
  const send = await ui.findByRole("button", {
    name: messages.chat.sendPrompt,
  });
  await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
  const readsBefore = server.choices.length;
  await testing.act(async () => {
    testing.fireEvent.click(send);
  });
  await testing.waitFor(() =>
    expect(server.choices.length).toBeGreaterThan(readsBefore),
  );
  await testing.waitFor(() =>
    expect(
      isDisabledControl(
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      ),
    ).toBe(false),
  );
  expect(server.sends).toEqual([]);
  expect(ui.getByRole("textbox").textContent).toContain("Run the tests");

  expect(appRouter.state.location.pathname).toBe("/chat");
  expect(kept.isConnected).toBe(true);
  // No place is claimed, least of all the cloud.
  expect(
    await ui.findByRole("button", { name: messages.chat.runOn.checkFailed }),
  ).toBeTruthy();
  expect(ui.queryByRole("button", { name: CLOUD_LABEL })).toBeNull();

  // The send that reads the place shows it, and does not go there yet.
  outcome = "read";
  const sendAgain = async () => {
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      );
    });
  };
  await sendAgain();
  expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
  await testing.waitFor(() =>
    expect(
      isDisabledControl(
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      ),
    ).toBe(false),
  );
  expect(server.sends).toEqual([]);
  expect(ui.getByRole("textbox").textContent).toContain("Run the tests");

  await sendAgain();
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.sends.at(0)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });
});

test("a choice only this browser remembered is handed to the server once, before it decides", async () => {
  const key = userStorageKey(BROWSER_CHOICES_KEY);
  browserStorage("local")?.setItem(
    key,
    JSON.stringify({
      state: {
        byOrganization: { [user.activeOrganizationId]: { kind: "cloud" } },
      },
      version: 1,
    }),
  );
  const server = serve();
  const { ui } = await openNewChat(createClient());
  expect(await ui.findByRole("button", { name: CLOUD_LABEL })).toBeTruthy();

  expect(server.choices.slice(0, 2)).toEqual([
    { lastRunOn: { kind: "cloud" }, origin: "browser" },
    "offered",
  ]);
  expect(browserStorage("local")?.getItem(key)).toBeNull();
});

/** The where chip of a new chat that started in the cloud instead of on Codex. */
const startedInCloudLabel = (state: string) =>
  `${CLOUD_LABEL}. ${messages.chat.runOn.startedInCloud
    .replace("{harness}", () => "Codex")
    .replace("{state}", () => state)}`;

test("a new chat whose remembered computer is offline starts in the cloud and says why in the where chip", async () => {
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
    () => undefined,
  );
  const server = serve({ readiness: OFFLINE, lastRunOn: LAST_ON_CODEX });
  const client = createClient();
  const { ui } = await openNewChat(client);

  expect(
    await ui.findByRole("button", {
      name: startedInCloudLabel(messages.chat.localRun.stateOffline),
    }),
  ).toBeTruthy();
  expect(await sendFirstTurn(server, ui)).toMatchObject({
    forwardedProps: { runTarget: NEW_CLOUD },
  });
  // Nothing was opened for a computer the chat does not run on.
  expect(open).not.toHaveBeenCalled();
  expect(server.unexpected).toEqual([]);
});

/** A member of an organization without a cloud model, their computer ready. */
const NO_CLOUD_MODEL = aiUnavailableResponse({ computer: { status: "ready" } });

const NEW_CHAT_PAGES = [
  { page: "/chat", open: openNewChat },
  { page: "/chat/new", open: openNewChatUrl },
] as const;

test.each(NEW_CHAT_PAGES)(
  "$page without a cloud model sends once the member picks their computer, and says what a cloud chat needs",
  async ({ open }) => {
    const server = serve({ aiAvailability: NO_CLOUD_MODEL });
    const { ui } = await open(createClient());
    const cloudNotice = () =>
      ui.queryByText(messages.ai.keyRequired.description) !== null;

    const trigger = await ui.findByRole("button", { name: CLOUD_LABEL });
    await testing.waitFor(() => expect(cloudNotice()).toBe(true));
    typeDraft(server, "Run the tests");
    const send = () =>
      ui.getByRole("button", { name: messages.chat.sendPrompt });
    await testing.waitFor(() => expect(isDisabledControl(send())).toBe(true));
    await testing.act(async () => {
      testing.fireEvent.click(send());
    });
    expect(server.sends).toEqual([]);

    await chooseCodex(ui, trigger);
    expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
    await testing.waitFor(() => expect(cloudNotice()).toBe(false));
    await pressWhenEnabled(send);
    await testing.waitFor(() => expect(server.sends).toHaveLength(1));
    expect(server.sends.at(0)).toMatchObject({
      forwardedProps: { runTarget: CODEX },
    });
    expect(server.unexpected).toEqual([]);
  },
);

test.each(NEW_CHAT_PAGES)(
  "$page without a cloud model opens ready to send on the computer the server found",
  async ({ open }) => {
    const server = serve({
      start: CODEX,
      aiAvailability: NO_CLOUD_MODEL,
    });
    const { ui } = await open(createClient());

    expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
    expect(await sendFirstTurn(server, ui)).toMatchObject({
      forwardedProps: { runTarget: CODEX },
    });
    expect(ui.queryByText(messages.ai.keyRequired.description)).toBeNull();
    expect(server.unexpected).toEqual([]);
  },
);

const CODEX_HIGH: ChatLocalRunTarget = { ...CODEX, reasoningEffort: "high" };
/** Codex ready on the computer, offering a high reasoning effort. */
const READY_WITH_EFFORTS: ChatLocalRunReadiness = {
  status: "enabled",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.9.91",
      connected: true,
      lastSeenAt: "2026-11-03T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: "0.50.0",
          capabilities: ["approvals"],
          approvalModes: ["ask", "auto"],
          models: [
            {
              id: CODEX.model,
              label: "GPT-5 Codex",
              reasoningEfforts: ["low", "high"],
            },
          ],
        },
      ],
    },
  ],
  maxApprovals: "full_auto",
};

test.each([
  { name: "no settings", search: false, changeModel: false },
  { name: "web search", search: true, changeModel: false },
  { name: "model choice", search: false, changeModel: true },
])(
  "a skill link keeps the selection until manual send with $name",
  async ({ search, changeModel }) => {
    useChatWebSearchPreferenceStore.setState({ enabledPreference: search });
    const server = serve({ webSearchAvailable: search });
    const { ui, appRouter } = await openNewChatUrl(
      createClient(),
      `/chat/new?skill=${"a".repeat(64)}`,
    );
    expect(appRouter.state.location.searchStr).toBe("");
    if (changeModel) {
      const trigger = await ui.findByRole("button", { name: CLOUD_LABEL });
      await chooseCodex(ui, trigger);
      expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
    }
    if (changeModel || search) {
      await testing.waitFor(() => expect(server.exists).toBe(true));
    }
    expect(server.sends).toHaveLength(0);
    expect(await sendFirstTurn(server, ui)).toMatchObject({
      forwardedProps: {
        activeSkill: {
          skillId: "00000000-0000-7000-8000-00000000eeee",
          skillName: "lease-review",
        },
      },
    });
    expect(server.sends).toHaveLength(1);
    expect(server.unexpected).toEqual([]);
  },
);

// Guards the path every New chat control on a thread takes: `/chat/new`
// lands on the thread page at a fresh id, which once ignored the member's
// last choice and started every such chat in the cloud.
test("New chat opened from a thread starts on the member's last Run on choice, model and effort included", async () => {
  const server = serve({ start: CODEX_HIGH, readiness: READY_WITH_EFFORTS });
  const client = createClient();
  const { ui } = await openNewChatUrl(client);

  expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
  expect(
    await ui.findByRole("button", { name: "GPT-5 Codex | High" }),
  ).toBeTruthy();
  expect(await sendFirstTurn(server, ui)).toMatchObject({
    forwardedProps: { runTarget: { ...CODEX_HIGH, approvals: "auto" } },
  });
  expect(server.patches).toEqual([]);
  expect(server.unexpected).toEqual([]);
});

test("New chat opened from a thread while the remembered computer is offline starts in the cloud and says why", async () => {
  const server = serve({ readiness: OFFLINE, lastRunOn: LAST_ON_CODEX });
  const client = createClient();
  const { ui } = await openNewChatUrl(client);

  const label = startedInCloudLabel(messages.chat.localRun.stateOffline);
  const chip = await ui.findByRole("button", { name: label });
  // The where chip's menu says it too, first, for a member who opens it.
  await testing.act(async () => {
    testing.fireEvent.click(chip);
  });
  expect(
    await ui.findByText(label.slice(`${CLOUD_LABEL}. `.length)),
  ).toBeTruthy();
  expect(server.unexpected).toEqual([]);
});

test("a new chat left on stella cloud sends its first turn without a computer", async () => {
  const server = serve();
  const client = createClient();
  const { ui } = await openNewChat(client);
  await ui.findByRole("button", { name: AUTO_LABEL });

  typeDraft(server, "Summarise the clause");
  await pressWhenEnabled(() =>
    ui.getByRole("button", {
      name: messages.chat.sendPrompt,
    }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  // Named, so the server never runs it on a computer the thread once used.
  expect(server.sends.at(0)).toMatchObject({
    forwardedProps: { runTarget: NEW_CLOUD },
  });
  expect(server.patches).toEqual([]);
  expect(server.unexpected).toEqual([]);
});

test("a new chat with web search on by default still sends its first turn to the remembered computer", async () => {
  useChatWebSearchPreferenceStore.setState({ enabledPreference: true });
  const server = serve({ start: CODEX, webSearchAvailable: true });
  const client = createClient();
  const { ui } = await openNewChat(client);

  // Turning web search on creates the draft's row before the first send.
  await testing.waitFor(() => expect(server.exists).toBe(true));
  expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
  expect(await sendFirstTurn(server, ui)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });
  expect(server.unexpected).toEqual([]);
});

const MATTERS = ["Harbour lease", "Mill sale"].map((name, index) => ({
  client: null,
  clientId: null,
  color: null,
  defaultViewId: toSafeId<"workspaceView">(
    `00000000-0000-7000-8000-00000000010${String(index)}`,
  ),
  id: toSafeId<"workspace">(
    `00000000-0000-7000-8000-00000000020${String(index)}`,
  ),
  lastActivityAt: new Date("2026-07-30T12:00:00.000Z"),
  name,
  reference: `MAT-${String(index)}`,
  status: "active" as const,
}));

const threadKeyAt = (pathname: string) =>
  getChatThreadKey({
    scope: "global",
    threadId: toChatThreadId(pathname.split("/").at(-1) ?? ""),
  });

const openNewChatWithMatters = async () => {
  const client = createClient();
  client.setQueryData(
    workspacesNavigationOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    { workspaces: MATTERS, features: { timeBilling: false } },
  );
  const { ui, appRouter } = await openNewChat(client, { showsThread: true });
  const pickMatter = async (picker: string, name: string) => {
    await testing.act(async () => {
      testing.fireEvent.click(ui.getByRole("button", { name: picker }));
    });
    const item = await ui.findByRole("menuitemcheckbox", { name });
    await testing.act(async () => {
      testing.fireEvent.click(item);
    });
  };
  return { client, ui, appRouter, pickMatter };
};

test.each([
  { member: "stays", leaves: false, addsMatter: false, storesSettings: false },
  {
    member: "left before the refusal and opens the chat again",
    leaves: true,
    addsMatter: false,
    storesSettings: false,
  },
  {
    member: "adds a matter to the waiting draft and leaves once more",
    leaves: true,
    addsMatter: true,
    storesSettings: false,
  },
  {
    // Saved settings make the chat's row, with no message and no matters.
    member: "opens a chat of which the server has only the settings",
    leaves: true,
    addsMatter: false,
    storesSettings: true,
  },
])(
  "a refused first message keeps its matters when the member $member, so sending again carries them",
  async ({ leaves, addsMatter, storesSettings }) => {
    const [matter, otherMatter] = MATTERS;
    if (matter === undefined || otherMatter === undefined) {
      throw new Error("Expected two matter fixtures");
    }
    const server = serve({ holdTurns: true, refusesTurns: true });
    server.exists = storesSettings;
    const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
    await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
    const carriesMatter = {
      forwardedProps: { contextMatterIds: [matter.id] },
    };
    expect(await sendFirstTurn(server, ui)).toMatchObject(carriesMatter);
    await testing.waitFor(() =>
      expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
    );
    await ui.findByRole("textbox");
    if (leaves) {
      await testing.act(async () => {
        await appRouter.navigate({ href: "/elsewhere" });
      });
      expect(ui.queryByRole("textbox")).toBeNull();
    }
    await testing.act(async () => server.finishTurns());
    if (leaves) {
      const openChat = await ui.findByRole("button", {
        name: messages.inspector.openChat,
      });
      await testing.act(async () => {
        testing.fireEvent.click(openChat);
      });
    }
    await testing.waitFor(() =>
      expect(ui.getByRole("textbox").textContent).toBe("Run the tests"),
    );
    if (addsMatter) {
      await pickMatter(matter.name, otherMatter.name);
      const chatHref = appRouter.state.location.href;
      await testing.act(async () => {
        await appRouter.navigate({ href: "/elsewhere" });
      });
      expect(ui.queryByRole("textbox")).toBeNull();
      await testing.act(async () => {
        await appRouter.navigate({ href: chatHref });
      });
      await testing.waitFor(() =>
        expect(ui.getByRole("textbox").textContent).toBe("Run the tests"),
      );
    }

    const send = await ui.findByRole("button", {
      name: messages.chat.sendPrompt,
    });
    await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
    const threadKey = threadKeyAt(appRouter.state.location.pathname);
    expect(readDraftMatters(threadKey)).toBeDefined();
    server.refusesTurns = false;
    await testing.act(async () => {
      testing.fireEvent.click(send);
    });
    await testing.waitFor(() => expect(server.sends).toHaveLength(2));
    expect(server.sends.at(1)).toMatchObject({
      forwardedProps: {
        contextMatterIds: addsMatter
          ? [matter.id, otherMatter.id]
          : [matter.id],
      },
    });
    // Accepted: the server has the matters now, so none wait here.
    await testing.waitFor(() =>
      expect(readDraftMatters(threadKey)).toBeUndefined(),
    );
  },
);

test("a chat the server has by the time it is opened shows and sends its own matters, not the waiting draft's", async () => {
  const [matter, otherMatter] = MATTERS;
  if (matter === undefined || otherMatter === undefined) {
    throw new Error("Expected two matter fixtures");
  }
  const server = serve({ holdTurns: true, refusesTurns: true });
  const { client, ui, appRouter, pickMatter } = await openNewChatWithMatters();
  await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  await ui.findByRole("textbox");
  const chatHref = appRouter.state.location.href;
  const threadKey = threadKeyAt(appRouter.state.location.pathname);
  await testing.act(async () => {
    await appRouter.navigate({ href: "/elsewhere" });
  });
  await testing.act(async () => server.finishTurns());
  await ui.findByRole("button", { name: messages.inspector.openChat });
  expect(readDraftMatters(threadKey)).toEqual([matter.id]);

  // The member went on with the chat on another device, and the page's last
  // read of it is out of date by the time it opens.
  server.takenWithMatters = [otherMatter.id];
  await client.invalidateQueries({
    queryKey: chatThreadOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: {
        scope: "global",
        threadId: toChatThreadId(chatHref.split("/").at(-1) ?? ""),
      },
      context: { allowMissingThread: true },
    }).queryKey,
  });
  server.refusesTurns = false;
  await testing.act(async () => {
    await appRouter.navigate({ href: chatHref });
  });
  expect(
    await ui.findByRole("button", { name: otherMatter.name }),
  ).toBeTruthy();
  expect(ui.queryByRole("button", { name: matter.name })).toBeNull();
  expect(readDraftMatters(threadKey)).toBeUndefined();

  const send = await ui.findByRole("button", {
    name: messages.chat.sendPrompt,
  });
  await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
  await testing.act(async () => {
    testing.fireEvent.click(send);
  });
  await testing.waitFor(() => expect(server.sends).toHaveLength(2));
  expect(server.sends.at(1)).toMatchObject({
    forwardedProps: { contextMatterIds: [otherMatter.id] },
  });
});

test("an open unsent chat shows and sends the matters another view of it chose since", async () => {
  const [matter, otherMatter] = MATTERS;
  if (matter === undefined || otherMatter === undefined) {
    throw new Error("Expected two matter fixtures");
  }
  const server = serve({ refusesTurns: true });
  const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
  await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(ui.getByRole("textbox").textContent).toBe("Run the tests"),
  );
  const threadKey = threadKeyAt(appRouter.state.location.pathname);
  await testing.waitFor(() =>
    expect(readDraftMatters(threadKey)).toEqual([matter.id]),
  );
  await testing.act(async () => {
    useChatDraftStore
      .getState()
      .changeDraftMatters(threadKey, [otherMatter.id]);
  });
  expect(
    await ui.findByRole("button", { name: otherMatter.name }),
  ).toBeTruthy();

  server.refusesTurns = false;
  const send = await ui.findByRole("button", {
    name: messages.chat.sendPrompt,
  });
  await testing.waitFor(() => expect(isDisabledControl(send)).toBe(false));
  await testing.act(async () => {
    testing.fireEvent.click(send);
  });
  await testing.waitFor(() => expect(server.sends).toHaveLength(2));
  expect(server.sends.at(1)).toMatchObject({
    forwardedProps: { contextMatterIds: [otherMatter.id] },
  });
});

const lastChoiceWrites = (server: ReturnType<typeof serve>) =>
  server.choices.filter((choice) => typeof choice === "object");

test.each([
  { chat: "started there", picks: false, leaves: false },
  { chat: "started there", picks: false, leaves: true },
  {
    chat: "was moved there before its start was read",
    picks: true,
    leaves: false,
  },
  {
    chat: "was moved there before its start was read",
    picks: true,
    leaves: true,
  },
])(
  "a refused first message comes back with its place when the chat $chat (picks: $picks, leaves: $leaves)",
  async ({ picks, leaves }) => {
    // The place a chat would start at changes while the message is out.
    let startNow: ChatRunTarget = picks ? IN_CLOUD : CODEX;
    let outcome: "read" | "failed" = picks ? "failed" : "read";
    const server = serve({
      start: () => startNow,
      answerReads: async () => await Promise.resolve(outcome),
      holdTurns: true,
      refusesTurns: true,
    });
    const client = createClient();
    const { ui, appRouter } = await openNewChat(client, { showsThread: true });
    if (picks) {
      const chip = await ui.findByRole("button", {
        name: messages.chat.runOn.checkFailed,
      });
      await testing.act(async () => {
        testing.fireEvent.click(chip);
      });
      const codex = await ui.findByText("Codex");
      await testing.act(async () => {
        testing.fireEvent.click(codex);
      });
      outcome = "read";
    }
    expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();
    expect(await sendFirstTurn(server, ui)).toMatchObject({
      forwardedProps: { runTarget: CODEX },
    });
    await testing.waitFor(() =>
      expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
    );
    await ui.findByRole("textbox");
    const chatHref = appRouter.state.location.href;
    const choicesBefore = lastChoiceWrites(server);
    startNow = IN_CLOUD;
    if (leaves) {
      await testing.act(async () => {
        await appRouter.navigate({ href: "/elsewhere" });
      });
    }
    await testing.act(async () => server.finishTurns());
    if (leaves) {
      await ui.findByRole("button", { name: messages.inspector.openChat });
    }
    const readsBefore = server.choices.length;
    await testing.act(async () => {
      await client.invalidateQueries({
        queryKey: chatThreadOptions({
          activeOrganizationId: user.activeOrganizationId,
          key: {
            scope: "global",
            threadId: toChatThreadId(chatHref.split("/").at(-1) ?? ""),
          },
          context: { allowMissingThread: true },
        }).queryKey,
      });
      if (leaves) {
        await appRouter.navigate({ href: chatHref });
      }
    });
    await testing.waitFor(() =>
      expect(server.choices.length).toBeGreaterThan(readsBefore),
    );
    await testing.waitFor(() => expect(client.isFetching()).toBe(0));
    await testing.waitFor(() =>
      expect(ui.getByRole("textbox").textContent).toBe("Run the tests"),
    );
    expect(await ui.findByRole("button", { name: CODEX_LABEL })).toBeTruthy();

    server.refusesTurns = false;
    await pressWhenEnabled(() =>
      ui.getByRole("button", { name: messages.chat.sendPrompt }),
    );
    await testing.waitFor(() => expect(server.sends).toHaveLength(2));
    expect(server.sends.at(1)).toMatchObject({
      forwardedProps: { runTarget: CODEX },
    });
    // The refusal and the second send chose nothing for other chats.
    expect(lastChoiceWrites(server)).toEqual(choicesBefore);
    const threadKey = threadKeyAt(chatHref);
    await testing.waitFor(() =>
      expect(readDraftPlace(threadKey)).toBeUndefined(),
    );
  },
);

test("a place the server stored since a first message was refused is shown and sent, not the one it was sent to", async () => {
  const server = serve({ start: CODEX, holdTurns: true, refusesTurns: true });
  const client = createClient();
  const { ui, appRouter } = await openNewChat(client, { showsThread: true });
  expect(await sendFirstTurn(server, ui)).toMatchObject({
    forwardedProps: { runTarget: CODEX },
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  await ui.findByRole("textbox");
  const chatHref = appRouter.state.location.href;
  await testing.act(async () => {
    await appRouter.navigate({ href: "/elsewhere" });
  });
  await testing.act(async () => server.finishTurns());
  await ui.findByRole("button", { name: messages.inspector.openChat });
  expect(readDraftPlace(threadKeyAt(chatHref))?.runTarget).toEqual(CODEX);

  // The member moved the chat on another device.
  server.exists = true;
  server.stored = IN_CLOUD;
  server.refusesTurns = false;
  await client.invalidateQueries({
    queryKey: chatThreadOptions({
      activeOrganizationId: user.activeOrganizationId,
      key: {
        scope: "global",
        threadId: toChatThreadId(chatHref.split("/").at(-1) ?? ""),
      },
      context: { allowMissingThread: true },
    }).queryKey,
  });
  await testing.act(async () => {
    await appRouter.navigate({ href: chatHref });
  });
  expect(await ui.findByRole("button", { name: CLOUD_LABEL })).toBeTruthy();
  expect(ui.queryByRole("button", { name: CODEX_LABEL })).toBeNull();
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(2));
  expect(server.sends.at(1)).toMatchObject({
    forwardedProps: { runTarget: IN_CLOUD },
  });
});

test("a refused first message sent again anonymized leaves the computer it was to run on", async () => {
  const server = serve({ start: CODEX, refusesTurns: true });
  const { ui, appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(ui.getByRole("textbox").textContent).toBe("Run the tests"),
  );
  const threadId = toChatThreadId(
    appRouter.state.location.pathname.split("/").at(-1) ?? "",
  );
  await testing.act(async () => {
    setChatAnonymized({ scope: "global", threadId }, true);
  });
  expect(await ui.findByRole("button", { name: CLOUD_LABEL })).toBeTruthy();
  server.refusesTurns = false;
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(2));
  expect(server.sends.at(1)).toMatchObject({
    forwardedProps: { runTarget: IN_CLOUD },
  });
});

test("an accepted first message leaves no matters waiting with the draft", async () => {
  const server = serve();
  const { ui, appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  await sendFirstTurn(server, ui);
  await ui.findByText(ANSWER);

  const threadKey = threadKeyAt(appRouter.state.location.pathname);
  await testing.waitFor(() =>
    expect(readDraftMatters(threadKey)).toBeUndefined(),
  );
});

const composerText = (ui: ReturnType<typeof testing.render>) =>
  ui.getByRole("textbox").textContent;

type AppRouter = Awaited<ReturnType<typeof openNewChat>>["appRouter"];

const openElsewhere = async (appRouter: AppRouter) => {
  await testing.act(async () => {
    await appRouter.navigate({ href: "/elsewhere" });
  });
  expect(testing.screen.queryByRole("textbox")).toBeNull();
};

const goBack = async (appRouter: AppRouter) => {
  await testing.act(async () => {
    appRouter.history.back();
    await appRouter.load();
  });
};

const pressNewChat = async (appRouter: AppRouter) => {
  await testing.act(async () => {
    await appRouter.navigate({ href: "/chat" });
  });
  await testing.screen.findByRole("textbox");
};

/** Adds a file to a chat's typed draft. */
const attachAnnex = (threadId: string) => {
  const threadKey = getChatThreadKey({
    scope: "global",
    threadId: toChatThreadId(threadId),
  });
  testing.act(() => {
    const { getDraft, setDraft } = useChatDraftStore.getState();
    const draft = getDraft(threadKey);
    if (draft === null) {
      throw new Error("Expected the typed draft to be stored");
    }
    setDraft(threadKey, {
      ...draft,
      attachments: [
        {
          type: "file",
          file: new File(["Annex"], "annex.txt", { type: "text/plain" }),
          filename: "annex.txt",
          id: "file-1",
          mimeType: "text/plain",
        },
      ],
    });
  });
};

test("the unsent new chat is there on every way back to it: its text, file and matters", async () => {
  const [matter] = MATTERS;
  if (matter === undefined) {
    throw new Error("Expected a matter fixture");
  }
  const server = serve();
  const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
  await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
  typeDraft(server, "Return the signed annex");
  attachAnnex([...server.threadIds].join(","));

  for (const comeBack of [goBack, pressNewChat, goBack]) {
    await openElsewhere(appRouter);
    await comeBack(appRouter);

    await testing.waitFor(() =>
      expect(composerText(ui)).toBe("Return the signed annex"),
    );
    expect(await ui.findByText("annex.txt", { exact: false })).toBeTruthy();
    expect(ui.getByRole("button", { name: matter.name })).toBeTruthy();
  }
  // The same chat, so what the server keeps for it (its model) is there too.
  expect(server.threadIds.size).toBe(1);

  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.sends.at(0)).toMatchObject({
    forwardedProps: { contextMatterIds: [matter.id] },
  });
});

test("going straight from one entry of the new chat to another keeps its text", async () => {
  const server = serve();
  const { ui, appRouter } = await openNewChat(createClient());
  typeDraft(server, "Return the signed annex");
  await openElsewhere(appRouter);
  await pressNewChat(appRouter);

  // Past the page between them, so the new-chat page is never left.
  for (const entries of [-2, 2, -2]) {
    await testing.act(async () => {
      appRouter.history.go(entries);
      await appRouter.load();
    });
    expect(composerText(ui)).toBe("Return the signed annex");
  }
  expect(server.threadIds.size).toBe(1);
});

/** Opens `/chat/new` and waits for the page of the chat it leads to. */
const openAtNewChatUrl = async (appRouter: AppRouter, search = "") => {
  await testing.act(async () => {
    appRouter.history.push(`/chat/new${search}`);
    await appRouter.load();
  });
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(
      /^\/chat\/[0-9a-f-]{36}$/u,
    ),
  );
  await testing.screen.findByRole("textbox");
  return appRouter.state.location.pathname.split("/").at(-1) ?? "";
};

test("New chat at its own address and the new-chat page open one unsent chat, with the matter picked there", async () => {
  const [matter] = MATTERS;
  if (matter === undefined) {
    throw new Error("Expected a matter fixture");
  }
  const server = serve();
  const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
  const threadId = await openAtNewChatUrl(appRouter);
  await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
  typeInto(threadId, "Return the signed annex");

  await openElsewhere(appRouter);
  await pressNewChat(appRouter);
  await testing.waitFor(() =>
    expect(composerText(ui)).toBe("Return the signed annex"),
  );
  expect(ui.getByRole("button", { name: matter.name })).toBeTruthy();

  await openElsewhere(appRouter);
  expect(await openAtNewChatUrl(appRouter)).toBe(threadId);
  expect(composerText(ui)).toBe("Return the signed annex");
  expect(ui.getByRole("button", { name: matter.name })).toBeTruthy();

  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.sends.at(0)).toMatchObject({
    forwardedProps: { contextMatterIds: [matter.id] },
  });
});

test("New chat at its own address with nothing written there is another chat each time", async () => {
  serve();
  const { appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  const first = await openAtNewChatUrl(appRouter);
  await openElsewhere(appRouter);

  expect(await openAtNewChatUrl(appRouter)).not.toBe(first);
});

test("a link that starts a chat with a skill leaves the unsent new chat alone", async () => {
  const server = serve();
  const { ui, appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  typeDraft(server, "Return the signed annex");
  await openElsewhere(appRouter);

  await openAtNewChatUrl(appRouter, `?skill=${"a".repeat(64)}`);
  expect(composerText(ui)).toBe("");

  await openElsewhere(appRouter);
  await pressNewChat(appRouter);
  await testing.waitFor(() =>
    expect(composerText(ui)).toBe("Return the signed annex"),
  );
});

test.each(["sent", "cleared"])(
  "the chat left by /new does not come back once the one after it is %s",
  async (end) => {
    const [matter] = MATTERS;
    if (matter === undefined) {
      throw new Error("Expected a matter fixture");
    }
    const server = serve();
    const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
    await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
    typeDraft(server, "/new");
    const pressSend = async () =>
      await pressWhenEnabled(() =>
        ui.getByRole("button", { name: messages.chat.sendPrompt }),
      );
    await pressSend();
    await testing.waitFor(() => expect(server.threadIds.size).toBe(2));
    if (end === "sent") {
      typeInto([...server.threadIds].at(-1) ?? "", "Return the signed annex");
      await pressSend();
      await testing.waitFor(() => expect(server.sends).toHaveLength(1));
    } else {
      // The list stays open after a choice; a second press takes it back.
      const picked = await ui.findByRole("menuitemcheckbox", {
        name: matter.name,
      });
      await testing.act(async () => {
        testing.fireEvent.click(picked);
      });
    }

    await openElsewhere(appRouter);
    await pressNewChat(appRouter);

    expect(
      await ui.findByRole("button", {
        name: messages.inspector.matterPicker.noMatter,
      }),
    ).toBeTruthy();
    expect(composerText(ui)).toBe("");
  },
);

test.each(["a matter", "a matter and a file"])(
  "/new on the page of an unsent chat with %s opens an empty chat",
  async (holds) => {
    const [matter] = MATTERS;
    if (matter === undefined) {
      throw new Error("Expected a matter fixture");
    }
    serve();
    const { ui, appRouter, pickMatter } = await openNewChatWithMatters();
    const threadId = await openAtNewChatUrl(appRouter);
    await pickMatter(messages.inspector.matterPicker.noMatter, matter.name);
    typeInto(threadId, "/new");
    if (holds === "a matter and a file") {
      attachAnnex(threadId);
      expect(await ui.findByText("annex.txt", { exact: false })).toBeTruthy();
    }
    await pressWhenEnabled(() =>
      ui.getByRole("button", { name: messages.chat.sendPrompt }),
    );

    await testing.waitFor(() =>
      expect(appRouter.state.location.pathname).toMatch(
        /^\/chat\/[0-9a-f-]{36}$/u,
      ),
    );
    await testing.waitFor(() =>
      expect(appRouter.state.location.pathname).not.toBe(`/chat/${threadId}`),
    );
    expect(
      await ui.findByRole("button", {
        name: messages.inspector.matterPicker.noMatter,
      }),
    ).toBeTruthy();
    expect(composerText(ui)).toBe("");
    expect(ui.queryByText("annex.txt", { exact: false })).toBeNull();
  },
);

test("the open new-chat page shows another person nothing of the unsent chat", async () => {
  const server = serve();
  const client = createClient();
  const stop = installUserScopedStorage(client);
  const signIn = (userId: string) =>
    client.setQueryData(
      sessionOptions.queryKey,
      memberSessionFor({ userId, locale: "en", sessionId: `s_${userId}` }),
    );
  try {
    signIn(user.id);
    const { ui, appRouter } = await openNewChat(client);
    typeDraft(server, "Return the signed annex");
    await testing.waitFor(() =>
      expect(composerText(ui)).toBe("Return the signed annex"),
    );

    signedIn = { ...user, id: "00000000-0000-7000-8000-00000000ff02" };
    await testing.act(async () => {
      signIn(signedIn.id);
      await appRouter.invalidate();
    });

    await testing.waitFor(() => expect(server.threadIds.size).toBe(2));
    expect(composerText(ui)).toBe("");
  } finally {
    stop();
    releaseUserStorage();
  }
});

test("the open new-chat page shows each organization its own unsent chat", async () => {
  const server = serve();
  const { ui, appRouter } = await openNewChat(createClient());
  typeDraft(server, "Return the signed annex");
  const switchTo = async (activeOrganizationId: string) => {
    signedIn = { ...user, activeOrganizationId };
    await testing.act(async () => {
      await appRouter.invalidate();
    });
  };

  await switchTo("00000000-0000-7000-8000-00000000ff01");
  await testing.waitFor(() => expect(composerText(ui)).toBe(""));

  await switchTo(user.activeOrganizationId);
  await testing.waitFor(() =>
    expect(composerText(ui)).toBe("Return the signed annex"),
  );
});

test("web search left off in the unsent new chat stays off, whatever is chosen elsewhere since", async () => {
  const server = serve({ webSearchAvailable: true });
  const { ui, appRouter } = await openNewChat(createClient());
  typeDraft(server, "Return the signed annex");
  await openElsewhere(appRouter);
  useChatWebSearchPreferenceStore.setState({ enabledPreference: true });

  await pressNewChat(appRouter);
  await testing.waitFor(() =>
    expect(composerText(ui)).toBe("Return the signed annex"),
  );
  // The first send waits for a setting still being stored.
  await pressWhenEnabled(() =>
    ui.getByRole("button", { name: messages.chat.sendPrompt }),
  );
  await testing.waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.webSearchEnabled).toBe(false);
});

test("a sent new chat is not the new chat any more", async () => {
  const server = serve();
  const { ui, appRouter } = await openNewChat(createClient());
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );

  await goBack(appRouter);

  await ui.findByRole("textbox");
  expect(composerText(ui)).toBe("");
  await testing.waitFor(() => expect(server.threadIds.size).toBe(2));
});

test("while a first message is on its way, its chat is not the new chat, whatever is typed there", async () => {
  const server = serve({ holdTurns: true, refusesTurns: true });
  const { ui, appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  const threadId = appRouter.state.location.pathname.split("/").at(-1) ?? "";
  await ui.findByRole("textbox");
  typeInto(threadId, "Then list the deadlines");
  await testing.waitFor(() =>
    expect(composerText(ui)).toBe("Then list the deadlines"),
  );

  await goBack(appRouter);

  await testing.waitFor(() => expect(composerText(ui)).toBe(""));
  server.finishTurns();
});

test("a first message the server refused is in the new chat again", async () => {
  const server = serve({ holdTurns: true, refusesTurns: true });
  const { ui, appRouter } = await openNewChat(createClient(), {
    showsThread: true,
  });
  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  await ui.findByRole("textbox");
  await testing.act(async () => server.finishTurns());
  await testing.waitFor(() => expect(composerText(ui)).toBe("Run the tests"));

  for (const comeBack of [goBack, pressNewChat]) {
    await openElsewhere(appRouter);
    await comeBack(appRouter);
    await testing.waitFor(() => expect(composerText(ui)).toBe("Run the tests"));
  }
  expect(appRouter.state.location.pathname).toBe("/chat");
});

test("the thread page reads the first send's target while the turn runs", async () => {
  const server = serve({ start: CODEX, holdTurns: true });
  const client = createClient();
  const { ui, appRouter } = await openNewChat(client);
  await ui.findByRole("button", { name: CODEX_LABEL });

  await sendFirstTurn(server, ui);
  await testing.waitFor(() =>
    expect(appRouter.state.location.pathname).toMatch(/^\/chat\/[^/]+$/u),
  );
  const threadId = toChatThreadId(
    appRouter.state.location.pathname.split("/").at(-1) ?? "",
  );
  // The entry the thread page reads, before the server's read reflects the
  // turn: it names the computer, not Auto on stella.
  const threadPage = chatThreadOptions({
    activeOrganizationId: user.activeOrganizationId,
    key: { scope: "global", threadId },
    context: { allowMissingThread: true },
  });
  expect(client.getQueryData(threadPage.queryKey)?.runTarget).toEqual(CODEX);

  server.finishTurns();
  expect(server.unexpected).toEqual([]);
});
