import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryKey, QueryMeta } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";

import {
  chatQueueChangedRealtimeEvent,
  chatRunsChangedRealtimeEvent,
  chatThreadsChangedRealtimeEvent,
  lawSuggestionComputerChangedRealtimeEvent,
  newNotificationRealtimeEvent,
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
  timersChangedRealtimeEvent,
} from "@stll/api-contract";
import { CHAT_THREAD_ACCESS_TYPE } from "@stll/api-contract/chat-thread-shares";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceMemberPreview } from "@/lib/workspaces/queries/workspace-member-previews";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });

/** One fake stream per `new EventSource`, so a test can push frames into it. */
class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static readonly opened: FakeEventSource[] = [];
  readyState = 1;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeEventSource.opened.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  /** The browser lost the connection and is retrying on its own. */
  drop() {
    this.readyState = 0;
    this.dispatchEvent(new Event("error"));
  }
  /** The server refused the connection, and the browser gave up on it. */
  refuse() {
    this.readyState = FakeEventSource.CLOSED;
    this.dispatchEvent(new Event("error"));
  }
  push(data: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(data) }),
    );
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}
Object.assign(globalThis, { EventSource: FakeEventSource });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, QueryObserver } =
  await import("@tanstack/react-query");
const { activeChatRunsOptions } = await import("@/features/chat/active-runs");
const { setChatConsult, takeChatConsult } =
  await import("@/features/chat/chat-consult-store");
const { chatKeys } = await import("@/features/chat/chat-query-contract");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { groupedChatThreadsOptions } =
  await import("@/features/chat/grouped-threads-query");
const { lawSuggestionComputerOptions } =
  await import("@/features/law-suggestions/law-suggestion-computer-query");
const { timeTimersOptions } = await import("@/features/time-timers/queries");
const { contactsKeys } = await import("@/lib/contacts/queries");
const { notificationsOptions, taskMuteStateOptions } =
  await import("@/lib/notifications/notification-queries");
const { useUserEventRefreshes } = await import("./user-events-sse");
const { taskDetailOptions, taskKeys } =
  await import("@/lib/workspaces/queries/tasks");
const { workspaceMemberPreviewsOptions } =
  await import("@/lib/workspaces/queries/workspace-member-previews");
const { timeApprovalPendingOptions } =
  await import("@/lib/workspaces/queries/time-approvals");
const { timeEntrySummaryOptions } =
  await import("@/lib/workspaces/queries/time-entries");
const { resourceQueryOptions } =
  await import("@/lib/workspaces/resource-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { readQueryResult } = await import("@/lib/errors/query-result");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { claimPage, isChoosingOrganization, readSessionForPage, setPageHost } =
  await import("@/lib/account/page-document");
const { testPageHost } =
  await import("@/lib/account/page-document.test-fixtures");
const { pageNotices } = await import("@/lib/account/page-notices");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");

const originalFetch = globalThis.fetch;
afterEach(() => {
  restoreRealTimers();
  cleanup();
  globalThis.fetch = originalFetch;
  FakeEventSource.opened.length = 0;
});
afterAll(async () => await unregisterDomEnvironment());

const ORGANIZATION = "organization-one";
const USER = "user-one";
const STREAM_SESSION = {
  ...MEMBER_SESSION,
  user: { ...MEMBER_SESSION.user, id: USER },
  session: {
    ...MEMBER_SESSION.session,
    userId: USER,
    activeOrganizationId: ORGANIZATION,
  },
};
const createStreamClient = (
  options?: ConstructorParameters<typeof QueryClient>[0],
) => {
  const client = new QueryClient(options);
  client.setQueryData(sessionOptions.queryKey, STREAM_SESSION);
  return client;
};

const mount = () => {
  const queryClient = createStreamClient();
  const contactsList = contactsKeys.list(ORGANIZATION, { q: "" });
  const otherFirmContacts = contactsKeys.lists("organization-two");
  const notifications = notificationsOptions({
    organizationId: ORGANIZATION,
    userId: USER,
  }).queryKey;
  const activeRuns = activeChatRunsOptions({
    activeOrganizationId: ORGANIZATION,
    userId: USER,
  });
  // The history's pinned section: any grouped list of the reader's chats.
  const chatThreads = groupedChatThreadsOptions({
    activeOrganizationId: ORGANIZATION,
    pinState: "pinned",
    userId: USER,
  });
  // One open chat's queue.
  const chatQueue = chatKeys.queue(ORGANIZATION, USER, "thread-one");
  const taskMuteState = taskMuteStateOptions({
    organizationId: ORGANIZATION,
    taskId: "task-one",
    userId: USER,
    workspaceId: "matter-one",
  }).queryKey;
  queryClient.setQueryData(taskMuteState, { muteState: "unmuted" });
  // What people said in one open chat.
  const chatComments = [
    ...chatKeys.commentLists(ORGANIZATION, USER),
    "thread-one",
  ];
  for (const key of [
    chatComments,
    chatQueue,
    contactsList,
    otherFirmContacts,
  ]) {
    queryClient.setQueryData(key, { seeded: true });
  }
  // The floating timer, a matter's time totals and the approver's count.
  const timers = timeTimersOptions(ORGANIZATION, USER);
  const matterTime = timeEntrySummaryOptions(
    "matter-one",
    USER,
    "2026-10-01",
    "2026-10-31",
  );
  const pendingApprovals = timeApprovalPendingOptions(ORGANIZATION, USER);
  const lawSuggestionComputer = lawSuggestionComputerOptions({
    organizationId: ORGANIZATION,
    userId: USER,
  });
  // Each query keeps its own `meta`: it names the owner a refresh must match.
  for (const { queryKey, meta } of [
    activeRuns,
    chatThreads,
    lawSuggestionComputer,
    timers,
    matterTime,
    pendingApprovals,
  ]) {
    queryClient.getQueryCache().build(queryClient, { queryKey, meta });
    // The placeholder is no real answer, so the key's data type is set aside.
    const placeholderKey: QueryKey = queryKey;
    queryClient.setQueryData(placeholderKey, { seeded: true });
  }
  // The notification refresh trims an infinite list to its first page.
  queryClient.setQueryData(notifications, {
    pages: [{ items: [], nextCursor: null, limit: 20, unreadCount: 0 }],
    pageParams: [undefined],
  });
  renderHook(
    () => useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
  const isStale = (key: readonly unknown[]) =>
    queryClient.getQueryState(key)?.isInvalidated === true;
  return {
    activeRuns: activeRuns.queryKey,
    chatComments,
    chatQueue,
    chatThreads: chatThreads.queryKey,
    contactsList,
    isStale,
    lawSuggestionComputer: lawSuggestionComputer.queryKey,
    matterTime: matterTime.queryKey,
    notifications,
    otherFirmContacts,
    pendingApprovals: pendingApprovals.queryKey,
    queryClient,
    taskMuteState,
    timers: timers.queryKey,
  };
};

test("the app shell opens exactly one user stream", () => {
  mount();
  expect(FakeEventSource.opened).toHaveLength(1);
  expect(FakeEventSource.opened.at(0)?.url).toEndWith("/notifications/events");
});

test("an organization contact change refreshes that firm's contacts only", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened
      .at(0)
      ?.push(resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.CONTACT));
  });

  expect(view.isStale(view.contactsList)).toBe(true);
  expect(view.isStale(view.otherFirmContacts)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
});

test("a notification event refreshes the notifications and the mute of the open task", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.push(newNotificationRealtimeEvent());
  });

  expect(view.isStale(view.notifications)).toBe(true);
  expect(view.isStale(view.taskMuteState)).toBe(true);
  expect(view.isStale(view.contactsList)).toBe(false);
});

test("a chat run change refreshes the active runs, the chat lists, whose rows turn unread, and the queues a turn takes from or holds", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.push(chatRunsChangedRealtimeEvent());
  });

  expect(view.isStale(view.activeRuns)).toBe(true);
  expect(view.isStale(view.chatThreads)).toBe(true);
  expect(view.isStale(view.chatQueue)).toBe(true);
  expect(view.isStale(view.notifications)).toBe(false);
  expect(view.isStale(view.contactsList)).toBe(false);
});

/** Answers the member's law suggestions, and counts how often they are read. */
const lawSuggestionReads = () => {
  let reads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith("/organization-settings/my-law-suggestions")) {
        reads += 1;
      }
      return Response.json({ running: "running" });
    },
    { preconnect: () => undefined },
  );
  return () => reads;
};

test("a change of the member's law suggestions reads their answer only", async () => {
  const reads = lawSuggestionReads();
  const view = mount();
  await act(async () => {
    FakeEventSource.opened
      .at(0)
      ?.push(lawSuggestionComputerChangedRealtimeEvent());
  });

  // Nothing on the page asks for it.
  await waitFor(() =>
    expect(
      view.queryClient.getQueryData(view.lawSuggestionComputer),
    ).toMatchObject({ running: "running" }),
  );
  expect(reads()).toBe(1);
  expect(view.isStale(view.notifications)).toBe(false);
  expect(view.isStale(view.chatThreads)).toBe(false);
});

test("the member's law suggestions are read on their own event only, also as the first word of them", async () => {
  const reads = lawSuggestionReads();
  const client = createStreamClient();
  const { queryKey } = lawSuggestionComputerOptions({
    organizationId: ORGANIZATION,
    userId: USER,
  });
  renderHook(
    () => useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const stream = FakeEventSource.opened.at(0);
  const elsewhere = async () =>
    await act(async () => {
      stream?.open();
      for (const resource of [RESOURCE_TYPE.ORGANIZATION, RESOURCE_TYPE.USER]) {
        stream?.push(resourceSetUpdatedRealtimeEvent(resource));
      }
      stream?.drop();
      stream?.open();
    });
  await elsewhere();
  expect(client.getQueryState(queryKey)).toBeUndefined();

  await act(async () => {
    stream?.push(lawSuggestionComputerChangedRealtimeEvent());
  });
  await waitFor(() =>
    expect(client.getQueryState(queryKey)?.status).toBe("success"),
  );
  await elsewhere();
  expect(reads()).toBe(1);
});

test("a chat read or pin change refreshes the chat lists only", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.push(chatThreadsChangedRealtimeEvent());
  });

  expect(view.isStale(view.chatThreads)).toBe(true);
  expect(view.isStale(view.activeRuns)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
  expect(view.isStale(view.contactsList)).toBe(false);
});

test("a chat-threads change refreshes active shared chats, skips already-ended ones, drops inactive shared chat caches without wiping their drafts or consult state, and leaves owned chats fresh", async () => {
  const view = mount();
  const openSharedId = toChatThreadId("shared-open");
  const endedSharedId = toChatThreadId("shared-ended");
  const closedSharedId = toChatThreadId("shared-closed");
  const ownedId = toChatThreadId("owned-open");

  const openSharedKey = chatKeys.thread(ORGANIZATION, {
    scope: "global",
    threadId: openSharedId,
    allowMissingThread: true,
    contextKind: "active-file",
  });
  const endedSharedKey = chatKeys.thread(ORGANIZATION, {
    scope: "global",
    threadId: endedSharedId,
    allowMissingThread: true,
    contextKind: "plain",
  });
  const closedSharedRef = {
    scope: "global" as const,
    threadId: closedSharedId,
  };
  const closedSharedKey = chatKeys.thread(ORGANIZATION, {
    ...closedSharedRef,
    allowMissingThread: true,
    contextKind: "plain",
  });
  const closedThreadKey = getChatThreadKey(closedSharedRef);
  const closedSiblingKeys = [
    chatKeys.messageRewrite(ORGANIZATION, closedSharedRef, "m-2", "rw-1"),
    chatKeys.recap(ORGANIZATION, closedSharedRef, "m-2"),
    chatKeys.suggestedPrompts(ORGANIZATION, closedSharedRef, "m-2"),
    chatKeys.shares(ORGANIZATION, closedSharedRef),
    chatKeys.draftMeta(ORGANIZATION, closedSharedRef),
    chatKeys.answerSnapshot({
      activeOrganizationId: ORGANIZATION,
      userId: USER,
      threadId: closedSharedId,
      messageId: "m-2",
      revision: 1,
    }),
    chatKeys.answerHistory({
      activeOrganizationId: ORGANIZATION,
      userId: USER,
      threadId: closedSharedId,
      messageId: "m-2",
      revision: 1,
    }),
    chatKeys.threadTitle(ORGANIZATION, { threadId: closedSharedId }),
    chatKeys.limitReminder(ORGANIZATION, USER, closedThreadKey),
    chatKeys.queue(ORGANIZATION, USER, closedSharedId),
    chatKeys.backgroundTasks(ORGANIZATION, USER, closedSharedId),
    chatKeys.toolGrants(ORGANIZATION, USER, closedSharedId),
    chatKeys.localFilesUndo(ORGANIZATION, USER, closedSharedId, "m-2"),
    chatKeys.localRunStepOutput({
      activeOrganizationId: ORGANIZATION,
      userId: USER,
      threadId: closedSharedId,
      callId: "call-1",
    }),
  ];
  const ownedKey = chatKeys.thread(ORGANIZATION, {
    scope: "global",
    threadId: ownedId,
    allowMissingThread: true,
    contextKind: "plain",
  });

  view.queryClient.setQueryData(openSharedKey, {
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: true,
    messages: [{ id: "m-1" }],
  });
  view.queryClient.setQueryData(endedSharedKey, {
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: false,
    messages: [],
  });
  view.queryClient.setQueryData(closedSharedKey, {
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: true,
    messages: [{ id: "m-2" }],
  });
  for (const siblingKey of closedSiblingKeys) {
    view.queryClient.setQueryData(siblingKey, { cached: true });
  }
  setChatConsult(closedSharedRef, { workers: [] });
  const attachment = {
    type: "file" as const,
    id: "att-1",
    file: new File(["x"], "brief.docx"),
    filename: "brief.docx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
  useChatDraftStore.getState().setDraft(closedThreadKey, {
    attachments: [attachment],
    doc: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "My unsent draft note" }],
        },
      ],
    },
    updatedAt: 1,
  });
  view.queryClient.setQueryData(ownedKey, {
    access: { type: CHAT_THREAD_ACCESS_TYPE.owner },
    threadExists: true,
    messages: [{ id: "m-3" }],
  });

  const openQueryFn = mock(async () => ({
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: false,
    messages: [],
  }));
  const endedQueryFn = mock(async () => ({
    access: { type: CHAT_THREAD_ACCESS_TYPE.participant, role: "view" },
    threadExists: false,
    messages: [],
  }));
  const openObserver = new QueryObserver(view.queryClient, {
    queryKey: openSharedKey,
    queryFn: openQueryFn,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const endedObserver = new QueryObserver(view.queryClient, {
    queryKey: endedSharedKey,
    queryFn: endedQueryFn,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const unsubOpen = openObserver.subscribe(() => undefined);
  const unsubEnded = endedObserver.subscribe(() => undefined);
  try {
    await act(async () => {
      FakeEventSource.opened.at(0)?.push(chatThreadsChangedRealtimeEvent());
    });

    expect(openQueryFn).toHaveBeenCalledTimes(1);
    expect(endedQueryFn).toHaveBeenCalledTimes(0);
    expect(view.isStale(ownedKey)).toBe(false);
    // All server-fetched cache entries for the inactive shared thread are
    // dropped so reopening re-reads the server, while drafts, attachments, and
    // consult state stay intact because a generic chat-threads event does not
    // confirm sharing ended.
    expect(view.queryClient.getQueryData(closedSharedKey)).toBeUndefined();
    for (const siblingKey of closedSiblingKeys) {
      expect(view.queryClient.getQueryData(siblingKey)).toBeUndefined();
    }
    expect(takeChatConsult(closedSharedRef)).toEqual({ workers: [] });
    const preservedDraft = useChatDraftStore
      .getState()
      .getDraft(closedThreadKey);
    expect(preservedDraft?.attachments).toEqual([attachment]);
    expect(preservedDraft?.doc).toEqual({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "My unsent draft note" }],
        },
      ],
    });
  } finally {
    unsubOpen();
    unsubEnded();
    setChatConsult(closedSharedRef, null);
    useChatDraftStore.getState().clearDraft(closedThreadKey);
  }
});

test("a queue change refreshes the open chats' queues only", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.push(chatQueueChangedRealtimeEvent());
  });

  expect(view.isStale(view.chatQueue)).toBe(true);
  expect(view.isStale(view.activeRuns)).toBe(false);
  expect(view.isStale(view.chatThreads)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
});

test("a timer changed on another device refreshes the timers only", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.push(timersChangedRealtimeEvent());
  });

  expect(view.isStale(view.timers)).toBe(true);
  expect(view.isStale(view.matterTime)).toBe(false);
  expect(view.isStale(view.pendingApprovals)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
});

test("time reviewed across matters refreshes a matter's totals and the approver's count", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened
      .at(0)
      ?.push(resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.TIME_ENTRY));
  });

  expect(view.isStale(view.matterTime)).toBe(true);
  expect(view.isStale(view.pendingApprovals)).toBe(true);
  expect(view.isStale(view.timers)).toBe(false);
  expect(view.isStale(view.contactsList)).toBe(false);
});

test("the first open re-reads nothing: the queries were just fetched", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened.at(0)?.open();
  });

  expect(view.isStale(view.activeRuns)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
  expect(view.isStale(view.contactsList)).toBe(false);
});

test("a reopen after a drop re-reads everything the stream keeps fresh", async () => {
  const view = mount();
  const stream = FakeEventSource.opened.at(0);
  await act(async () => {
    stream?.open();
    stream?.drop();
    stream?.open();
  });

  expect(view.isStale(view.activeRuns)).toBe(true);
  expect(view.isStale(view.chatThreads)).toBe(true);
  expect(view.isStale(view.chatQueue)).toBe(true);
  expect(view.isStale(view.chatComments)).toBe(true);
  expect(view.isStale(view.notifications)).toBe(true);
  expect(view.isStale(view.taskMuteState)).toBe(true);
  expect(view.isStale(view.contactsList)).toBe(true);
  expect(view.isStale(view.lawSuggestionComputer)).toBe(true);
  expect(view.isStale(view.timers)).toBe(true);
  expect(view.isStale(view.otherFirmContacts)).toBe(false);
});

/** Longer than any wait before the page asks for its session. */
const PAST_THE_WAIT_MS = 20_000;

const nobody = (headers?: Record<string, string>) =>
  Response.json(null, headers === undefined ? undefined : { headers });
const endedSession = () =>
  nobody({ [SESSION_REFUSED_HEADER]: SESSION_REFUSED });

/** The page asks half-way through the time the pages spread over. */
const TURN = 0.5;
const TURN_MS = 2500;

/** A member's page whose session read gets `answer`. */
const mountWithSession = (
  answer: () => Response | Promise<Response>,
  turn = TURN,
) => {
  let reads = 0;
  const chance = spyOn(Math, "random").mockReturnValue(turn);
  const report = spyOn(getAnalytics(), "captureError");
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith("/get-session")) {
        reads += 1;
        return await answer();
      }
      return Response.json({});
    },
    { preconnect: () => undefined },
  );
  jest.useFakeTimers();
  const client = createStreamClient();
  const stopNotice = installSessionExpiredNotice(client);
  const { unmount } = renderHook(
    () => useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const wait = async (ms: number) => {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      for (let step = 0; step < 20; step += 1) {
        // Each step lets one more answer through.
        await Promise.resolve();
      }
    });
  };
  return {
    client,
    [Symbol.dispose]: () => {
      stopNotice();
      chance.mockRestore();
      report.mockRestore();
    },
    newest: () =>
      FakeEventSource.opened.at(-1) ?? panic("the page opened no stream"),
    notice: () => pageNotices.getState().expired,
    reads: () => reads,
    reports: () => report.mock.calls.length,
    unmount,
    wait,
  };
};

test("a stream the server ended for good asks for the session once and tells that it ended", async () => {
  using page = mountWithSession(endedSession);
  await act(async () => {
    page.newest().open();
    page.newest().refuse();
  });
  expect(page.reads()).toBe(0);
  for (let refusals = 0; refusals < 4; refusals += 1) {
    await page.wait(PAST_THE_WAIT_MS);
    await act(async () => page.newest().refuse());
  }
  expect(FakeEventSource.opened.length).toBeGreaterThan(3);
  expect(page.reads()).toBe(1);
  expect(page.notice()?.compact).toBe(true);
  // The page keeps its member, so nothing on it goes.
  expect(page.client.getQueryData(sessionOptions.queryKey)).toEqual(
    STREAM_SESSION,
  );
});

test.each([
  ["nobody, without saying that the session ended", () => nobody()],
  ["the same member", () => Response.json(STREAM_SESSION)],
  ["an outage", () => new Response(null, { status: 502 })],
  [
    "no answer",
    async () => await Promise.reject(new TypeError("Failed to fetch")),
  ],
  [
    "no answer in time",
    async () =>
      await Promise.reject(new DOMException("Timed out", "TimeoutError")),
  ],
])(
  "a session read that finds %s changes nothing and is not reported",
  async (_name, answer) => {
    using page = mountWithSession(answer);
    await act(async () => {
      page.newest().open();
      page.newest().refuse();
    });
    await page.wait(PAST_THE_WAIT_MS);
    expect(page.reads()).toBe(1);
    expect(page.notice()).toBeNull();
    expect(page.reports()).toBe(0);
    expect(page.client.getQueryData(sessionOptions.queryKey)).toEqual(
      STREAM_SESSION,
    );
  },
);

test.each([
  { chance: 0, turnMs: 0 },
  { chance: 0.9998, turnMs: 4999 },
])(
  "pages ask spread over five seconds: $chance is asked after $turnMs ms",
  async ({ chance, turnMs }) => {
    using page = mountWithSession(endedSession, chance);
    await act(async () => {
      page.newest().open();
      page.newest().refuse();
    });
    if (turnMs > 0) {
      await page.wait(turnMs - 1);
    }
    expect(page.reads()).toBe(0);
    await page.wait(1);
    expect(page.reads()).toBe(1);
  },
);

test.each(["the stream is open again", "the page has left"])(
  "an answer that comes once %s tells nothing",
  async (meanwhile) => {
    const answer = Promise.withResolvers<Response>();
    using page = mountWithSession(async () => await answer.promise);
    await act(async () => {
      page.newest().open();
      page.newest().refuse();
    });
    await page.wait(TURN_MS);
    expect(page.reads()).toBe(1);
    if (meanwhile === "the page has left") {
      page.unmount();
    } else {
      await act(async () => page.newest().open());
    }
    answer.resolve(endedSession());
    await page.wait(0);
    expect(page.notice()).toBeNull();
  },
);

test("a stream that opens again takes back what the page told, and no other notice", async () => {
  using page = mountWithSession(endedSession);
  const endAndTell = async () => {
    await act(async () => page.newest().refuse());
    await page.wait(TURN_MS);
    expect(page.notice()?.compact).toBe(true);
  };
  await act(async () => page.newest().open());
  await endAndTell();
  await act(async () => page.newest().open());
  expect(page.notice()).toBeNull();

  await endAndTell();
  const other = { title: "Another sign-in", description: undefined };
  pageNotices.setState({ expired: other });
  await act(async () => page.newest().open());
  expect(page.notice()).toBe(other);

  // One that is there already is not replaced either, so it is never taken back.
  await act(async () => page.newest().refuse());
  await page.wait(TURN_MS);
  expect(page.reads()).toBe(3);
  expect(page.notice()).toBe(other);
});

test.each(["on a sign-in page", "while the person chooses an organization"])(
  "nothing is told %s",
  async (where) => {
    using page = mountWithSession(endedSession);
    if (where === "on a sign-in page") {
      window.history.replaceState(null, "", "/auth");
    } else {
      setPageHost(testPageHost({ isTypedTextHeld: () => true }));
      claimPage({ userId: USER, organizationId: ORGANIZATION });
      const withoutOrganization = {
        ...STREAM_SESSION,
        session: { ...STREAM_SESSION.session, activeOrganizationId: null },
      };
      await readSessionForPage({
        read: async () => await Promise.resolve(withoutOrganization),
        shown: () => null,
      });
      expect(isChoosingOrganization()).toBe(true);
    }
    try {
      await act(async () => {
        page.newest().open();
        page.newest().refuse();
      });
      await page.wait(TURN_MS);
      expect(page.reads()).toBe(1);
      expect(page.notice()).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/contacts");
      setPageHost(null);
    }
  },
);

test("a stream that opens again before its turn never asks for the session, and the next gap asks anew", async () => {
  using page = mountWithSession(endedSession);
  await act(async () => {
    page.newest().open();
    page.newest().refuse();
  });
  await page.wait(1000);
  expect(FakeEventSource.opened).toHaveLength(2);
  await act(async () => page.newest().open());
  await page.wait(PAST_THE_WAIT_MS);
  expect(page.reads()).toBe(0);

  await act(async () => page.newest().refuse());
  await page.wait(PAST_THE_WAIT_MS);
  expect(page.reads()).toBe(1);
});

test("stays as today: a stream that only dropped, never opened or left with its page asks for no session", async () => {
  using page = mountWithSession(endedSession);
  await act(async () => page.newest().refuse());
  await page.wait(PAST_THE_WAIT_MS);
  await act(async () => {
    page.newest().open();
    page.newest().drop();
  });
  await page.wait(PAST_THE_WAIT_MS);
  await act(async () => page.newest().refuse());
  page.unmount();
  await page.wait(PAST_THE_WAIT_MS);
  expect(page.reads()).toBe(0);
});

test("a frame that is no known event refreshes nothing", async () => {
  const view = mount();
  await act(async () => {
    FakeEventSource.opened
      .at(0)
      ?.push({ type: "not-a-user-event", data: null });
  });

  expect(view.isStale(view.activeRuns)).toBe(false);
  expect(view.isStale(view.notifications)).toBe(false);
  expect(view.isStale(view.contactsList)).toBe(false);
});

test.each(["event", "reconnect"])(
  "organization user projections refresh exact owner queries on %s",
  async (delivery) => {
    const client = createStreamClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const base = taskDetailOptions({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      taskId: "00000000-0000-4000-8000-000000000002",
      organizationId: ORGANIZATION,
    });
    let name = "Before";
    const subscriptions: (() => void)[] = [];
    const observe = (options: {
      queryKey: readonly unknown[];
      meta: QueryMeta;
    }) => {
      const observer = new QueryObserver(client, {
        ...options,
        initialData: "Before",
        queryFn: async () => name,
      });
      subscriptions.push(observer.subscribe(() => undefined));
      return () => observer.getCurrentResult().data;
    };
    const own = observe(base);
    const wrongOrganization = observe(
      resourceQueryOptions(
        {
          queryKey: [
            ...taskKeys.detail(
              "00000000-0000-4000-8000-000000000001",
              "00000000-0000-4000-8000-000000000002",
            ),
            "other-organization",
          ],
        },
        {
          resources: [RESOURCE_TYPE.ENTITY],
          scope: { type: "workspace", workspaceId: "same-workspace" },
          organizationReads: {
            organizationId: "organization-two",
            resources: [RESOURCE_TYPE.USER],
          },
        },
      ),
    );
    const contactProjection = observe(
      resourceQueryOptions(
        {
          queryKey: [
            ...taskKeys.detail(
              "00000000-0000-4000-8000-000000000001",
              "00000000-0000-4000-8000-000000000002",
            ),
            "other-resource",
          ],
        },
        {
          resources: [RESOURCE_TYPE.ENTITY],
          scope: { type: "workspace", workspaceId: "same-workspace" },
          organizationReads: {
            organizationId: ORGANIZATION,
            resources: [RESOURCE_TYPE.CONTACT],
          },
        },
      ),
    );
    const view = renderHook(
      ({ userId }) =>
        useUserEventRefreshes({ organizationId: ORGANIZATION, userId }),
      {
        initialProps: { userId: USER },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    try {
      const stream = FakeEventSource.opened.at(0);
      name = "After";
      await act(async () => {
        stream?.open();
        if (delivery === "event") {
          stream?.push(resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.USER));
        } else {
          stream?.drop();
          stream?.open();
        }
        await Promise.all(
          client
            .getQueryCache()
            .findAll()
            .map(async (query) => await query.promise),
        );
      });
      expect(own()).toBe("After");
      expect(wrongOrganization()).toBe("Before");
      expect(contactProjection()).toBe(
        delivery === "event" ? "Before" : "After",
      );
      await act(async () => {
        view.rerender({ userId: "new-user" });
      });
      expect(stream?.readyState).toBe(FakeEventSource.CLOSED);
      name = "Wrong old user";
      await act(async () => {
        stream?.push(resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.USER));
        stream?.open();
        await Promise.all(
          client
            .getQueryCache()
            .findAll()
            .map(async (query) => await query.promise),
        );
      });
      expect(own()).toBe("After");
    } finally {
      view.unmount();
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
      client.clear();
    }
  },
);

test.each(["event", "reconnect"])(
  "the existing user stream refreshes organization member previews on %s without fetching inactive identities",
  async (delivery) => {
    const client = createStreamClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const subscriptions: (() => void)[] = [];
    let revision = 0;
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const observe = ({
      organizationId,
      userId,
      workspaceIds,
      active,
    }: {
      organizationId: string;
      userId: string;
      workspaceIds: readonly string[];
      active: boolean;
    }) => {
      const options = workspaceMemberPreviewsOptions({
        organizationId,
        userId,
        workspaceIds,
      });
      let reads = 0;
      const response = (
        total: number,
      ): { previews: WorkspaceMemberPreview[] } => ({
        previews: workspaceIds.map((id) => ({
          workspaceId: toSafeId<"workspace">(id),
          total,
          members:
            total === 0
              ? []
              : [
                  {
                    userId: toSafeId<"user">(userId),
                    name: "Member",
                    email: "member@example.test",
                    image: null,
                  },
                ],
        })),
      });
      // Model the server's changing answer; the real option factory owns identity.
      const read = async () => {
        reads += 1;
        return response(revision);
      };
      const owned = {
        queryKey: options.queryKey,
        meta: options.meta,
        initialData: response(0),
        staleTime: Infinity,
        queryFn: read,
      };
      if (active) {
        const observer = new QueryObserver(client, owned);
        subscriptions.push(observer.subscribe(() => undefined));
      } else {
        client.getQueryCache().build(client, owned);
      }
      return {
        data: () =>
          client.getQueryData(options.queryKey)?.previews.at(0)?.total,
        stale: () => client.getQueryState(options.queryKey)?.isInvalidated,
        reads: () => reads,
      };
    };
    const own = observe({
      organizationId: ORGANIZATION,
      userId: USER,
      workspaceIds: [workspaceId],
      active: true,
    });
    // Organization events intentionally have no workspace ID: every active batch refreshes.
    const otherBatch = observe({
      organizationId: ORGANIZATION,
      userId: USER,
      workspaceIds: ["00000000-0000-4000-8000-000000000002"],
      active: true,
    });
    const oldUser = observe({
      organizationId: ORGANIZATION,
      userId: "previous-user",
      workspaceIds: [workspaceId],
      active: false,
    });
    const otherOrganization = observe({
      organizationId: "organization-two",
      userId: USER,
      workspaceIds: [workspaceId],
      active: true,
    });
    const view = renderHook(
      () =>
        useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    try {
      expect(FakeEventSource.opened).toHaveLength(1);
      const stream =
        FakeEventSource.opened.at(0) ?? panic("Missing user stream");
      expect(stream.url).toEndWith("/notifications/events");
      revision = 1;
      await act(async () => {
        stream.open();
        if (delivery === "event") {
          stream.push(resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.WORKSPACE));
        } else {
          stream.drop();
          stream.open();
        }
        await Promise.all(
          client
            .getQueryCache()
            .findAll()
            .map(async (query) => await query.promise),
        );
      });
      expect(own.data()).toBe(1);
      expect(own.reads()).toBe(1);
      expect(otherBatch.data()).toBe(1);
      expect(otherBatch.reads()).toBe(1);
      expect(oldUser.data()).toBe(0);
      expect(oldUser.stale()).toBe(true);
      expect(oldUser.reads()).toBe(0);
      expect(otherOrganization.data()).toBe(0);
      expect(otherOrganization.stale()).toBe(false);
      expect(otherOrganization.reads()).toBe(0);
    } finally {
      view.unmount();
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
      client.clear();
    }
  },
);

test.each([
  { name: "confirmed" },
  { name: "recovering" },
  { name: "unobserved" },
])(
  "a %s first subscription reconciles only a deferred-authority gap",
  async ({ name: initialSession }) => {
    const client = createStreamClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    let reads = 0;
    const read = async () => ++reads;
    const options = resourceQueryOptions(
      {
        queryKey: ["stream-recovery", ORGANIZATION, USER],
        initialData: 0,
        staleTime: Infinity,
        queryFn: read,
      },
      {
        resources: [RESOURCE_TYPE.ENTITY],
        scope: {
          type: "organization",
          organizationId: ORGANIZATION,
          userId: USER,
        },
      },
    );
    const observer = new QueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => undefined);
    if (initialSession !== "confirmed") {
      // The retained-owner case models a previously installed app guard.
      if (initialSession === "recovering") {
        const { observeAuthQueryOwner } =
          await import("@/lib/account/auth-query-owner");
        observeAuthQueryOwner(client);
      }
      const outcome = await client
        .query({
          ...sessionOptions,
          staleTime: 0,
          queryFn: async () =>
            readQueryResult(Result.err(new Error("Session read failed"))),
        })
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Error);
      expect(client.getQueryState(sessionOptions.queryKey)?.status).toBe(
        "error",
      );
    }
    const view = renderHook(
      () =>
        useUserEventRefreshes({ organizationId: ORGANIZATION, userId: USER }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    try {
      expect(FakeEventSource.opened).toHaveLength(
        initialSession === "confirmed" ? 1 : 0,
      );
      if (initialSession !== "confirmed") {
        expect(reads).toBe(0);
        await act(async () => {
          client.setQueryData(sessionOptions.queryKey, STREAM_SESSION);
        });
      }
      const live = FakeEventSource.opened.filter(
        (stream) => stream.readyState !== FakeEventSource.CLOSED,
      );
      expect(live).toHaveLength(1);
      await act(async () => {
        for (const stream of FakeEventSource.opened.filter(
          (candidate) => candidate.readyState === FakeEventSource.CLOSED,
        )) {
          stream.dispatchEvent(new Event("open"));
        }
      });
      expect(reads).toBe(0);
      await act(async () => {
        live.at(0)?.open();
        await Promise.all(
          client
            .getQueryCache()
            .findAll()
            .map(async (query) => await query.promise),
        );
      });
      expect(reads).toBe(initialSession === "confirmed" ? 0 : 1);
    } finally {
      view.unmount();
      unsubscribe();
      client.clear();
    }
  },
);
