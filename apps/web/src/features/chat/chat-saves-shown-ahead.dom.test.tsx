import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider, QueryObserver } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { getRealtimeRefreshScheduler } =
  await import("@/lib/workspaces/realtime-refresh");
const { chatKeys } = await import("@/features/chat/chat-query-contract");
const { chatThreadTitleOptions } = await import("@/features/chat/queries");
const { useRenameChatThread } =
  await import("@/features/chat/hooks/use-rename-chat-thread");
const { useSetChatWebSearch } =
  await import("@/features/chat/components/chat-web-search-toggle");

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

const THREAD_ID = toChatThreadId("00000000-0000-7000-8000-0000000000c1");
const threadRef = { scope: "global", threadId: THREAD_ID } as const;

const TITLE = {
  name: "a chat's new title",
  queryKey: chatThreadTitleOptions({
    activeOrganizationId: user.activeOrganizationId,
    key: { threadId: THREAD_ID, workspaceId: undefined },
    persistedThread: undefined,
  }).queryKey,
  before: "Limitation period",
  after: "Unpaid invoices",
  useSave: () => {
    const { mutate } = useRenameChatThread(threadRef);
    return () => {
      mutate("Unpaid invoices");
    };
  },
};
const WEB_SEARCH = {
  name: "a chat's web search",
  queryKey: chatKeys.threadPrefix(user.activeOrganizationId, threadRef),
  before: { webSearchEnabled: false },
  after: { webSearchEnabled: true },
  useSave: () => {
    const setWebSearch = useSetChatWebSearch(threadRef);
    return () => {
      setWebSearch(true);
    };
  },
};
const SAVES = [TITLE, WEB_SEARCH];

const cleanups: (() => void)[] = [];
afterEach(() => {
  testing.cleanup();
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  globalThis.fetch = previousFetch;
});
afterAll(async () => await unregisterDomEnvironment());

/** An open chat with the save sent and not answered yet. */
const saveUnderWay = async ({
  after,
  before,
  queryKey,
  useSave,
}: (typeof SAVES)[number]) => {
  const answer = Promise.withResolvers<Response>();
  let saves = 0;
  globalThis.fetch = Object.assign(
    async () => {
      saves += 1;
      return await answer.promise;
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  /** What the server holds; while `null`, it leaves a read unanswered. */
  let stored: { value: unknown } | null = { value: before };
  const unanswered = Promise.withResolvers<unknown>();
  let reads = 0;
  // Counts and answers the reads for the assertions; none of it is part of the
  // query's identity.
  const queryFn = async () => {
    reads += 1;
    return stored === null
      ? await unanswered.promise
      : await Promise.resolve(stored.value);
  };
  const closeChat = new QueryObserver<unknown>(client, {
    queryKey,
    queryFn,
  }).subscribe(() => undefined);
  const hook = testing.renderHook(useSave, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            {children}
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  cleanups.push(() => {
    closeChat();
    unanswered.resolve(before);
    client.clear();
  });
  const shown = () => client.getQueryData<unknown>(queryKey);
  await testing.waitFor(() => expect(shown()).toEqual(before));
  testing.act(() => {
    hook.result.current();
  });
  await testing.waitFor(() => expect(saves).toBe(1));
  return {
    answer: async (response: Response) => {
      await testing.act(async () => {
        answer.resolve(response);
        await answer.promise;
      });
      await testing.waitFor(() => expect(client.isMutating()).toBe(0));
    },
    liveEvent: async () => {
      await testing.act(async () => {
        getRealtimeRefreshScheduler(client).refresh(queryKey);
        await Promise.resolve();
      });
      await testing.waitFor(() => expect(client.isFetching()).toBe(0));
    },
    reads: () => reads,
    store: (next: typeof stored) => {
      stored = next;
    },
    after,
    before,
    client,
    shown,
  };
};

for (const save of SAVES) {
  describe(save.name, () => {
    test("shows at once and stays through a live event", async () => {
      const chat = await saveUnderWay(save);
      expect(chat.shown()).toEqual(chat.after);

      await chat.liveEvent();
      expect(chat.shown()).toEqual(chat.after);
      expect(chat.reads()).toBe(1);

      chat.store({ value: chat.after });
      await chat.answer(Response.json({}));
      await testing.waitFor(() => expect(chat.reads()).toBeGreaterThan(1));
      expect(chat.shown()).toEqual(chat.after);
    });

    test("gives way to the earlier value when the save fails", async () => {
      const chat = await saveUnderWay(save);
      expect(chat.shown()).toEqual(chat.after);

      // No read answers any more, so only the save itself can put it back.
      chat.store(null);
      await chat.answer(
        Response.json({ message: "Server error" }, { status: 500 }),
      );
      expect(chat.shown()).toEqual(chat.before);
    });
  });
}

test("a web search save holds back only what shows the switch", async () => {
  const chat = await saveUnderWay(WEB_SEARCH);
  let reads = 0;
  // Counts the reads for the assertion.
  const queryFn = async () => {
    reads += 1;
    return await Promise.resolve({ suggestions: [] });
  };
  cleanups.push(
    new QueryObserver<unknown>(chat.client, {
      queryKey: [
        ...chatKeys.threadPrefix(user.activeOrganizationId, threadRef),
        "suggestions",
      ],
      queryFn,
    }).subscribe(() => undefined),
  );
  await testing.waitFor(() => expect(reads).toBe(1));
  await testing.waitFor(() => expect(chat.client.isFetching()).toBe(0));

  await chat.liveEvent();
  await testing.waitFor(() => expect(reads).toBe(2));
  expect(chat.reads()).toBe(1);
  expect(chat.shown()).toEqual(chat.after);
  await chat.answer(Response.json({}));
});
