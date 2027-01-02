import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import type { ReasoningEffort } from "@stll/ai-catalog";
import {
  CHAT_RUN_TARGET_SOURCE,
  type ChatLastRunOn,
  type ChatLocalRunReadiness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
  chatRunTargetSchema,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";
import { CHAT_SEND_INTENT } from "@stll/api-contract/chat-send-intent";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";

import type { StoredChoiceState } from "./chat-model-options-menu";
import type { ChatComposerModels } from "./use-chat-composer-models";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const previousFetch = globalThis.fetch;

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  queryOptions,
  useQuery,
} = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { startChatThread } = await import("@/features/chat/chat-started-here");
const { useChatDraftStore } = await import("@/lib/chat-draft-store");
const { getChatThreadKey, toChatThreadId } =
  await import("@/lib/chat-thread-ref");
const { setChatAnonymized } = await import("@/lib/chat-anonymized-store");
const { chatThreadOptions, fileChatThreadOptions, localRunnersOptions } =
  await import("@/features/chat/queries");
const { queryView } = await import("@/lib/query-view.logic");
const { holdQueryRead } = await import("@/lib/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { useChatComposerModels } = await import("./use-chat-composer-models");
const desktopBridge = await import("@/lib/desktop-bridge");
const { getDesktopLaunch } = await import("@/features/chat/desktop-launch");
const { DESKTOP_PING_URL } =
  await import("@/features/chat/desktop-launch.logic");

afterEach(() => {
  cleanup();
  useChatDraftStore.getState().dropDraftPlace(getChatThreadKey(threadRef));
  setChatAnonymized(threadRef, false);
  globalThis.fetch = previousFetch;
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
const threadRef = {
  scope: "global",
  threadId: toChatThreadId("00000000-0000-7000-8000-00000000c0de"),
} as const;

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};
const LAST_ON_CODEX: ChatLastRunOn = {
  kind: "local",
  harness: "codex",
  model: CODEX.model,
  reasoningEffort: null,
};
const CLOUD_MODEL = "openai::gpt-5";

const patchBodySchema = v.object({
  model: v.nullable(v.string()),
  reasoningEffort: v.nullable(v.string()),
  runTarget: v.optional(chatRunTargetSchema),
});

/**
 * The server: each model PATCH is held until the test releases it, so a test
 * can act while a write is still in flight.
 */
const serve = ({
  computers,
}: {
  /** The member's computers as the API reads them now; unread otherwise. */
  computers?: () => ChatLocalRunReadiness | Promise<ChatLocalRunReadiness>;
} = {}) => {
  const patches: v.InferOutput<typeof patchBodySchema>[] = [];
  /** The thread each of them named. */
  const patched: (string | undefined)[] = [];
  const held: PromiseWithResolvers<undefined>[] = [];
  /** The member's last choices, as the server was told them. */
  const choices: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/model") && request.method === "PATCH") {
        const body = v.parse(patchBodySchema, await request.json());
        patches.push(body);
        patched.push(pathname.split("/").at(-2));
        const release = Promise.withResolvers<undefined>();
        held.push(release);
        await release.promise;
        return Response.json(body);
      }
      if (pathname.endsWith("/organization-settings/my-chat-run-on")) {
        choices.push(await request.json());
        return Response.json({ lastRunOn: null });
      }
      if (pathname.endsWith("/chat/local-runners") && computers) {
        return Response.json(await computers());
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  /** Release the oldest held write once it has arrived. */
  const releaseNext = async () => {
    await waitFor(() => expect(held.length).toBeGreaterThan(0));
    held.shift()?.resolve(undefined);
  };
  /** Lose the oldest held write's connection once it has arrived. */
  const loseNext = async () => {
    await waitFor(() => expect(held.length).toBeGreaterThan(0));
    held.shift()?.reject(new TypeError("Failed to fetch"));
  };
  return { choices, loseNext, patched, patches, releaseNext };
};

/** What a thread stores about its turns, as the composer reads it. */
type StoredChoice = {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  runTarget: ChatRunTarget;
  runTargetSource: ChatRunTargetSource;
  lastRunOn?: ChatLastRunOn | null;
};

/** A thread that runs on stella with Auto. */
const AUTO_ON_STELLA: StoredChoice = {
  model: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "chat",
};

/** A chat that stores no place, as the server's read starts it. */
const startsOn = (
  runTarget: ChatRunTarget,
  runTargetSource: ChatRunTargetSource = "last_choice",
  lastRunOn: ChatLastRunOn | null = null,
): StoredChoice => ({
  ...AUTO_ON_STELLA,
  runTarget,
  runTargetSource,
  lastRunOn,
});

const IN_CLOUD: ChatRunTarget = { kind: "cloud", approvals: "ask" };
const NEW_CLOUD: ChatRunTarget = { kind: "cloud", approvals: "full_auto" };
const NEW_CODEX: ChatLocalRunTarget = { ...CODEX, approvals: "auto" };
const NEW_TARGETS = [
  [CODEX, NEW_CODEX],
  [IN_CLOUD, NEW_CLOUD],
] as const;

/** Each composer's first read of its stored choice, by the id in its key. */
const storedReads = new Map<string, Promise<StoredChoice>>();

/** The composer over a thread whose stored choice the query reads. */
const renderComposer = (
  initial: Promise<StoredChoice> = Promise.resolve(AUTO_ON_STELLA),
  {
    onRender,
  }: {
    onRender?: (composer: ChatComposerModels) => void;
  } = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const readId = Bun.randomUUIDv7();
  storedReads.set(readId, initial);
  // Like a page's own read: cancelled, and dropped, once nothing observes it.
  const storedOf = ({ threadId }: ChatThreadRef) =>
    queryOptions({
      queryKey: ["composer-models-test", threadId, readId] as const,
      gcTime: 0,
      queryFn: async ({ queryKey, signal }): Promise<StoredChoice> => {
        // Any other chat the page shows meanwhile runs on stella.
        const read = await ((threadId === threadRef.threadId
          ? storedReads.get(queryKey[2])
          : Promise.resolve(startsOn(IN_CLOUD))) ??
          Promise.resolve(AUTO_ON_STELLA));
        signal.throwIfAborted();
        return read;
      },
    });
  const view = renderHook(
    ({ shownRef }: { shownRef: ChatThreadRef }) => {
      const stored = storedOf(shownRef);
      const storedQuery = useQuery(stored);
      const composer = useChatComposerModels({
        activeOrganizationId: ORGANIZATION_ID,
        threadRef: shownRef,
        stored: queryView(storedQuery),
        queryKey: stored.queryKey,
        holdRead: (client) => holdQueryRead(stored, client),
      });
      onRender?.(composer);
      return composer;
    },
    {
      initialProps: { shownRef: threadRef },
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  return Object.assign(view, {
    queryClient,
    queryKey: storedOf(threadRef).queryKey,
  });
};

/**
 * A new chat's composer, on whichever surface opened it (the new-chat page, a
 * thread page at a fresh id, an inspector tab), as the server starts it.
 */
const renderNewChat = (start: StoredChoice) =>
  renderComposer(Promise.resolve(start));

/** The member's one computer, connected, with Codex ready on `CODEX.model`. */
const CODEX_READY: ChatLocalRunReadiness = {
  status: "enabled",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.9.91",
      connected: true,
      lastSeenAt: "2026-11-12T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: "0.50.0",
          capabilities: ["approvals"],
          approvalModes: ["ask", "auto", "full_auto"],
          models: [
            {
              id: CODEX.model,
              label: "GPT-5 Codex",
              isDefault: true,
              reasoningEfforts: ["low", "high"],
            },
          ],
        },
      ],
    },
  ],
  maxApprovals: "full_auto",
};
const codexReady = () => CODEX_READY;

/** The same computer, not connected now: its last report still names Codex. */
const codexOffline = (): ChatLocalRunReadiness => ({
  ...CODEX_READY,
  runners: CODEX_READY.runners.map((runner) => ({
    ...runner,
    connected: false,
  })),
});

/** A turn can run wherever the composer says. */
const canRunAnywhere = async () => await Promise.resolve(true);

/** The composer once its stored choice is read. */
const renderReadyComposer = async () => {
  const view = renderComposer();
  await waitFor(() =>
    expect(view.result.current.models.state).toEqual({ type: "ready" }),
  );
  return view;
};

test("the menus stay disabled, and nothing is written, until the stored choice is read", async () => {
  const server = serve();
  const read = Promise.withResolvers<StoredChoice>();
  const { result } = renderComposer(read.promise);
  expect(result.current.models.state).toEqual({ type: "loading" });
  act(() => {
    result.current.models.selectModel({
      model: CLOUD_MODEL,
      reasoningEffort: null,
    });
  });
  expect(server.patches).toEqual([]);

  read.resolve({
    model: CLOUD_MODEL,
    reasoningEffort: null,
    runTarget: IN_CLOUD,
    runTargetSource: "chat",
  });
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  expect(result.current.models.selectedModel).toBe(CLOUD_MODEL);
});

test("a send right after choosing the computer carries it, once the choice is stored", async () => {
  const server = serve();
  const { result } = await renderReadyComposer();
  const { models, awaitRunTarget } = result.current;
  const runOn = models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }

  act(() => {
    runOn.select(CODEX);
  });
  const sent = awaitRunTarget(canRunAnywhere);
  await server.releaseNext();

  expect(await sent).toEqual(CODEX);
});

test("a send after a lost write shows the place the server holds, and goes there only once it was shown", async () => {
  const server = serve();
  const { queryKey, result } = await renderReadyComposer();
  const readsAs = (read: Promise<StoredChoice>) => {
    storedReads.set(queryKey[2], read);
  };
  // The read that follows the lost write fails too.
  const unread = Promise.reject(new TypeError("Failed to fetch"));
  // swallow-ok: the query that reads it reports the failure
  unread.catch(() => undefined);
  readsAs(unread);
  act(() => {
    result.current.models.selectModel({
      model: CLOUD_MODEL,
      reasoningEffort: null,
    });
  });
  const lost = result.current.awaitRunTarget(canRunAnywhere);
  await server.loseNext();
  expect(await lost).toBeNull();
  expect(result.current.runTarget).toEqual(IN_CLOUD);

  readsAs(Promise.resolve({ ...AUTO_ON_STELLA, runTarget: CODEX }));
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toBeNull();
  await waitFor(() => expect(result.current.runTarget).toEqual(CODEX));
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(CODEX);
});

test("a send right after the connection is back does not go where the lost write left the composer", async () => {
  const server = serve();
  const { queryKey, result } = await renderReadyComposer();
  act(() => {
    result.current.models.selectModel({
      model: CLOUD_MODEL,
      reasoningEffort: null,
    });
  });
  const lost = result.current.awaitRunTarget(canRunAnywhere);
  onlineManager.setOnline(false);
  try {
    await server.loseNext();
    expect(await lost).toBeNull();
  } finally {
    onlineManager.setOnline(true);
  }

  // The answer comes only once the send asked for it.
  const stored = Promise.withResolvers<StoredChoice>();
  storedReads.set(queryKey[2], stored.promise);
  const next = result.current.awaitRunTarget(canRunAnywhere);
  stored.resolve({ ...AUTO_ON_STELLA, runTarget: CODEX });
  expect(await next).toBeNull();
  await waitFor(() => expect(result.current.runTarget).toEqual(CODEX));
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(CODEX);
});

test("a model chosen just before the computer is kept by the write that follows", async () => {
  const server = serve();
  const { result } = await renderReadyComposer();
  const { models, awaitPendingSelection } = result.current;
  const runOn = models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }

  act(() => {
    models.selectModel({ model: CLOUD_MODEL, reasoningEffort: null });
    runOn.select(CODEX);
  });
  await server.releaseNext();
  await server.releaseNext();
  (await awaitPendingSelection()).unwrap();

  expect(server.patches).toEqual([
    {
      model: CLOUD_MODEL,
      reasoningEffort: null,
      runTarget: { kind: "cloud", approvals: "ask" },
    },
    { model: CLOUD_MODEL, reasoningEffort: null, runTarget: CODEX },
  ]);
});

test("choices still being stored land in the chat they were made in, though /new shows another", async () => {
  const server = serve();
  const { result, rerender } = await renderReadyComposer();
  const { models, awaitPendingSelection } = result.current;
  const runOn = models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }
  act(() => {
    models.selectModel({ model: CLOUD_MODEL, reasoningEffort: null });
    runOn.select(CODEX);
  });

  rerender({
    shownRef: {
      scope: "global",
      threadId: toChatThreadId("00000000-0000-7000-8000-00000000d1ff"),
    },
  });
  await server.releaseNext();
  await server.releaseNext();
  (await awaitPendingSelection()).unwrap();

  expect(server.patched).toEqual([threadRef.threadId, threadRef.threadId]);
});

test("a menu opened while the computer is being written shows the computer", async () => {
  const server = serve();
  const { result } = await renderReadyComposer();
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }
  act(() => {
    runOn.select(CODEX);
  });
  // The write is still held: what a menu opened now reads.
  const pending = result.current.models.runTarget;
  expect(pending.type === "choice" && pending.selected).toEqual(CODEX);
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();
});

test("a held draft retries with the permission carried by its first send", async () => {
  serve({ computers: codexReady });
  for (const runTarget of [IN_CLOUD, CODEX]) {
    useChatDraftStore.getState().holdDraftPlace(getChatThreadKey(threadRef), {
      runTarget,
      runTargetSource: "available",
      lastRunOn: null,
    });
    const { result, unmount } = renderNewChat(startsOn(runTarget));
    await waitFor(() => expect(result.current.runTarget).toEqual(runTarget));
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(
      runTarget,
    );
    unmount();
  }
});

test("a quick send waits for the permission ceiling before using the automatic default", async () => {
  const read = Promise.withResolvers<ChatLocalRunReadiness>();
  serve({ computers: async () => await read.promise });
  const { result } = renderNewChat(startsOn(IN_CLOUD));
  await waitFor(() => expect(result.current.runTarget).toEqual(IN_CLOUD));
  const asked: ChatRunTarget[] = [];
  const sending = result.current.awaitRunTarget(async (target) => {
    asked.push(target);
    return true;
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(asked).toEqual([]);
  read.resolve({ ...CODEX_READY, maxApprovals: "ask" });
  expect(await sending).toEqual(IN_CLOUD);
  expect(asked).toEqual([IN_CLOUD]);
});

test("a new cloud chat respects the organization's permission ceiling", async () => {
  const server = serve({
    computers: () => ({ ...CODEX_READY, maxApprovals: "auto" }),
  });
  const { result } = renderNewChat(startsOn(IN_CLOUD));
  const limited = {
    kind: "cloud",
    approvals: "auto",
  } as const satisfies ChatRunTarget;
  await waitFor(() => expect(result.current.runTarget).toEqual(limited));
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(limited);
  act(() =>
    result.current.models.selectModel({
      model: CLOUD_MODEL,
      reasoningEffort: null,
    }),
  );
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();
  expect(server.patches).toEqual([
    { model: CLOUD_MODEL, reasoningEffort: null, runTarget: limited },
  ]);
});

test("a new chat starts where the server's read says, and a send carries it", async () => {
  const server = serve({ computers: codexReady });
  const { result } = renderNewChat(startsOn(CODEX));
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));

  (await result.current.awaitPendingSelection()).unwrap();
  expect(result.current.getRunTarget()).toEqual(NEW_CODEX);
  // Nothing is written to start there: the first send carries the target.
  expect(server.patches).toEqual([]);
});

test("a send before the first read waits for it, and goes where it says", async () => {
  for (const [start, expected] of NEW_TARGETS) {
    serve({ computers: codexReady });
    const read = Promise.withResolvers<StoredChoice>();
    const { result, unmount } = renderComposer(read.promise);
    expect(result.current.models.state).toEqual({ type: "loading" });
    const order: string[] = [];
    const waiting = result.current
      .awaitRunTarget(canRunAnywhere)
      .then((sentTo) => {
        order.push("sent");
        return sentTo;
      });
    // Waiting flushes what is due, so a send that did not wait is seen.
    await waitFor(() =>
      expect(result.current.models.state).toEqual({ type: "loading" }),
    );
    order.push("read");

    read.resolve(startsOn(start));
    expect(await waiting).toEqual(expected);
    expect(order).toEqual(["read", "sent"]);
    unmount();
  }
});

const otherRef: ChatThreadRef = {
  scope: "global",
  threadId: toChatThreadId(Bun.randomUUIDv7()),
};

test.each([
  { page: "is gone", during: "read" },
  { page: "is gone", during: "question" },
  { page: "shows another chat", during: "read" },
  { page: "shows another chat", during: "question" },
] as const)(
  "a send waiting on a $during goes where its chat starts though its page $page",
  async ({ page, during }) => {
    serve({ computers: codexReady });
    const read = Promise.withResolvers<StoredChoice>();
    const { queryClient, queryKey, rerender, result, unmount } = renderComposer(
      read.promise,
    );
    const observers = () =>
      queryClient.getQueryCache().find({ queryKey, exact: true })?.observers
        .length ?? 0;
    const leave = async () => {
      if (page === "is gone") {
        unmount();
      } else {
        rerender({ shownRef: otherRef });
        await waitFor(() =>
          expect(result.current.runTarget).toEqual(NEW_CLOUD),
        );
      }
      // Only the waiting send observes it now.
      expect(observers()).toBe(1);
    };
    const asked: ChatRunTarget[] = [];
    const waiting = result.current.awaitRunTarget(async (target) => {
      asked.push(target);
      if (during === "question") {
        await leave();
      }
      return true;
    });
    if (during === "read") {
      await leave();
    }
    read.resolve(startsOn(CODEX));

    expect(await waiting).toEqual(NEW_CODEX);
    expect(asked).toEqual([NEW_CODEX]);
    // Released with the send: nothing is held once it has gone.
    expect(observers()).toBe(0);
  },
);

test("a send whose chat's start could not be read is held until its place is shown", async () => {
  const told = spyOn(stellaToast, "add").mockReturnValue("notice");
  for (const [start, expected] of NEW_TARGETS) {
    serve({ computers: codexReady });
    const { queryKey, result, unmount } = renderComposer(
      Promise.reject(new Error("Not read")),
    );
    await waitFor(() =>
      expect(result.current.models.state.type).toBe("failed"),
    );
    expect(result.current.runTarget).toBeNull();
    expect(result.current.models.runTarget.type).toBe("unread");
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toBeNull();
    await waitFor(() =>
      expect(result.current.models.state.type).toBe("failed"),
    );

    // The read that failed again was said once.
    expect(told).toHaveBeenCalledTimes(1);
    told.mockClear();

    // The send that reads it shows where, which is all it says; only the next
    // one goes there.
    storedReads.set(queryKey[2], Promise.resolve(startsOn(start)));
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toBeNull();
    await waitFor(() => expect(result.current.runTarget).toEqual(expected));
    expect(told).not.toHaveBeenCalled();
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(
      expected,
    );
    unmount();
  }
});

test("the cloud picked where no place could be read is the member's choice of it", async () => {
  const server = serve({ computers: codexReady });
  const { result } = renderComposer(Promise.reject(new Error("Not read")));
  await waitFor(() => expect(result.current.models.state.type).toBe("failed"));
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "unread") {
    throw new Error("The composer shows a place nobody read");
  }
  act(() => {
    runOn.select(IN_CLOUD);
  });
  expect(result.current.runTarget).toEqual(IN_CLOUD);
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(IN_CLOUD);
  await waitFor(() =>
    expect(server.choices).toEqual([
      { lastRunOn: { kind: "cloud" }, origin: "picked" },
    ]),
  );
});

test("a place picked while a send asks whether its turn can run there is asked about too, and carried", async () => {
  const server = serve();
  const { result } = await renderReadyComposer();
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }
  const asked: ChatRunTarget[] = [];
  const sent = result.current.awaitRunTarget(async (target) => {
    asked.push(target);
    if (asked.length === 1) {
      act(() => {
        runOn.select(CODEX);
      });
    }
    return await Promise.resolve(true);
  });
  await server.releaseNext();

  expect(await sent).toEqual(CODEX);
  expect(asked).toEqual([IN_CLOUD, CODEX]);
});

test("a last choice whose model is gone starts on the model the chip names", async () => {
  serve({ computers: codexReady });
  const { result } = renderNewChat(
    startsOn(CODEX, "available", { ...LAST_ON_CODEX, model: "gpt-gone" }),
  );
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));
  // The model chip reads its model off this target.
  expect(result.current.models.runTarget).toMatchObject({
    selected: { model: CODEX.model },
  });
  expect(result.current.getRunTarget()).toEqual(NEW_CODEX);
});

test("a model picked on a new chat stores the remembered target with it, and the chat keeps it", async () => {
  const server = serve({ computers: codexReady });
  const { result } = renderNewChat(startsOn(CODEX));
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));

  act(() => {
    result.current.models.selectModel({
      model: CLOUD_MODEL,
      reasoningEffort: null,
    });
  });
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();

  expect(server.patches).toEqual([
    { model: CLOUD_MODEL, reasoningEffort: null, runTarget: NEW_CODEX },
  ]);
  expect(result.current.runTarget).toEqual(NEW_CODEX);
  expect(result.current.getRunTarget()).toEqual(NEW_CODEX);
});

test("a new chat with no choice made before starts on the computer the server found, and sends there", async () => {
  const server = serve();
  const { result } = renderNewChat(startsOn(CODEX, "available"));
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );

  expect(result.current.runTarget).toEqual(CODEX);
  expect(result.current.getRunTarget()).toEqual(CODEX);
  expect(result.current.models.runTarget).toMatchObject({
    startedInCloud: null,
  });
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(CODEX);
  expect(server.patches).toEqual([]);
});

test("an anonymized new chat never starts on a computer, which would refuse it", async () => {
  serve({ computers: codexReady });
  setChatAnonymized(threadRef, true);
  for (const source of [
    CHAT_RUN_TARGET_SOURCE.available,
    CHAT_RUN_TARGET_SOURCE.lastChoice,
  ]) {
    const { result, unmount } = renderNewChat(startsOn(CODEX, source));
    await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));
    expect(result.current.runTarget).toEqual(NEW_CLOUD);
    expect(result.current.getRunTarget()).toEqual(NEW_CLOUD);
    unmount();
  }
});

test("a chat that has started runs where it stores, not where it started", async () => {
  serve({ computers: codexReady });
  const { result, queryClient, queryKey } = renderNewChat(
    startsOn(CODEX, "available"),
  );
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));

  act(() => {
    queryClient.setQueryData(queryKey, startsOn(CODEX_HIGH, "chat"));
  });

  await waitFor(() => expect(result.current.runTarget).toEqual(CODEX_HIGH));
  expect(result.current.getRunTarget()).toEqual(CODEX_HIGH);
});

test("a chat the server holds runs where it stored, whatever the member chose last", async () => {
  serve();
  const { result } = renderComposer(Promise.resolve(AUTO_ON_STELLA));
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );

  expect(result.current.runTarget).toEqual({ kind: "cloud", approvals: "ask" });
  expect(result.current.getRunTarget()).toEqual({
    kind: "cloud",
    approvals: "ask",
  });
});

const FULL_AUTO: ChatLocalRunTarget = { ...CODEX, approvals: "full_auto" };

test("a Run on pick is remembered as the member's last choice", async () => {
  const server = serve();
  const { result } = await renderReadyComposer();
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }
  act(() => {
    runOn.select(FULL_AUTO);
  });
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();

  // Where it runs and on which model; the permission stays with the chat.
  expect(server.choices).toEqual([
    { lastRunOn: LAST_ON_CODEX, origin: "picked" },
  ]);
});

test("a permission changed on a chat the server started in the cloud is no choice of the cloud", async () => {
  const server = serve({ computers: codexOffline });
  const { result } = renderNewChat(
    startsOn(IN_CLOUD, "available", LAST_ON_CODEX),
  );
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }
  act(() => {
    runOn.select({ kind: "cloud", approvals: "auto" });
  });
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();

  expect(result.current.getRunTarget()).toEqual({
    kind: "cloud",
    approvals: "auto",
  });
  expect(server.choices).toEqual([]);
});

test("on the computer, a permission is no choice, a model adjusts the agent's, and another agent is one", async () => {
  const server = serve({ computers: codexReady });
  const { result } = renderNewChat(startsOn(CODEX, "available"));
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  const pick = async (target: ChatRunTarget) => {
    const runOn = result.current.models.runTarget;
    if (runOn.type !== "choice") {
      throw new Error("The composer offers no Run on choice");
    }
    act(() => {
      runOn.select(target);
    });
    await server.releaseNext();
    (await result.current.awaitPendingSelection()).unwrap();
  };
  await pick(FULL_AUTO);
  expect(server.choices).toEqual([]);

  await pick(CODEX_HIGH);
  const adjusted = {
    lastRunOn: { ...LAST_ON_CODEX, reasoningEffort: "high" },
    origin: "adjusted",
  };
  expect(server.choices).toEqual([adjusted]);

  await pick({ ...CODEX, harness: "claude-code" });
  expect(server.choices).toEqual([
    adjusted,
    {
      lastRunOn: { ...LAST_ON_CODEX, harness: "claude-code" },
      origin: "picked",
    },
  ]);
});

test("a new chat keeps its start until its first send, whatever a later read would decide", async () => {
  serve({ computers: codexReady });
  const { result, queryClient, queryKey } = renderNewChat(
    startsOn(CODEX, "available"),
  );
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));

  // Web search turned on creates the row, which is read again; the computer
  // has gone offline since, so the server would start the chat elsewhere.
  act(() => {
    queryClient.setQueryData(queryKey, startsOn(IN_CLOUD, "available"));
  });

  expect(result.current.runTarget).toEqual(NEW_CODEX);
  expect(result.current.getRunTarget()).toEqual(NEW_CODEX);
});

/** Has the first read out of date before the first render that holds it. */
const outdateFirstRead = ({
  queryClient,
}: Pick<ReturnType<typeof renderComposer>, "queryClient">) => {
  const unsubscribe = queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.state.data !== undefined && !query.state.isInvalidated) {
      unsubscribe();
      query.invalidate();
    }
  });
};

test.each([
  { name: "before it is read again", isReadAgain: false },
  { name: "after reading it again failed", isReadAgain: true },
])(
  "a model picked on an anonymized new chat whose read is out of date, $name, keeps it on stella",
  async ({ isReadAgain }) => {
    const server = serve({ computers: codexReady });
    setChatAnonymized(threadRef, true);
    const { result, queryClient, queryKey } = renderNewChat(startsOn(CODEX));
    outdateFirstRead({ queryClient });
    await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));
    if (isReadAgain) {
      const failed = Promise.reject(new TypeError("Failed to fetch"));
      storedReads.set(queryKey[2], failed);
      await act(async () => {
        await queryClient.refetchQueries({ queryKey, exact: true });
      });
      expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
    }

    act(() => {
      result.current.models.selectModel({
        model: CLOUD_MODEL,
        reasoningEffort: null,
      });
    });
    expect(result.current.runTarget).toEqual(NEW_CLOUD);
    await server.releaseNext();
    (await result.current.awaitPendingSelection()).unwrap();

    expect(server.patches).toEqual([
      { model: CLOUD_MODEL, reasoningEffort: null, runTarget: NEW_CLOUD },
    ]);
    expect(result.current.getRunTarget()).toEqual(NEW_CLOUD);
  },
);

test("a new chat opened on a read from before its settings changed starts where the new read says", async () => {
  serve({ computers: codexReady });
  const { result, queryClient, queryKey } = renderNewChat(
    startsOn(CODEX, "available"),
  );
  outdateFirstRead({ queryClient });
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CODEX));

  act(() => {
    queryClient.setQueryData(queryKey, startsOn(IN_CLOUD, "available"));
  });
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));
  expect(result.current.getRunTarget()).toEqual(NEW_CLOUD);

  // Read anew, it stands as any start does.
  act(() => {
    queryClient.setQueryData(queryKey, startsOn(CODEX, "available"));
  });
  expect(result.current.runTarget).toEqual(NEW_CLOUD);
});

const CODEX_HIGH: ChatLocalRunTarget = { ...CODEX, reasoningEffort: "high" };

test("a new chat whose remembered computer is offline starts in the cloud and says why", async () => {
  const server = serve({ computers: codexOffline });
  const { result } = renderNewChat(
    startsOn(IN_CLOUD, "available", LAST_ON_CODEX),
  );
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));

  expect(result.current.runTarget).toEqual(NEW_CLOUD);
  expect(result.current.getRunTarget()).toEqual(NEW_CLOUD);
  await waitFor(() =>
    expect(result.current.models.runTarget).toMatchObject({
      startedInCloud: {
        harness: "codex",
        why: {
          type: "unavailable",
          state: {
            type: "harness",
            option: { harness: "codex", state: "offline" },
          },
        },
      },
    }),
  );
  // The member's choice stays theirs: the next chat checks the computer again.
  expect(server.choices).toEqual([]);
  expect(server.patches).toEqual([]);
});

test("a new chat whose computers cannot be read starts in the cloud and says so", async () => {
  serve();
  const { result } = renderNewChat(
    startsOn(IN_CLOUD, "available", LAST_ON_CODEX),
  );
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );

  expect(result.current.getRunTarget()).toEqual(IN_CLOUD);
  await waitFor(() =>
    expect(result.current.models.runTarget).toMatchObject({
      startedInCloud: { harness: "codex", why: { type: "check_failed" } },
    }),
  );
});

test("picking a place on a chat that started in the cloud drops the reason", async () => {
  const server = serve({ computers: codexOffline });
  const { result } = renderNewChat(
    startsOn(IN_CLOUD, "available", LAST_ON_CODEX),
  );
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }

  act(() => {
    runOn.select({ kind: "cloud", approvals: "ask" });
  });
  await server.releaseNext();
  (await result.current.awaitPendingSelection()).unwrap();

  const picked = result.current.models.runTarget;
  expect(picked.type === "choice" && picked.startedInCloud).toBeNull();
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(IN_CLOUD);
});

/** A composer's stored choice as its read stands. */
const STORED_READS = {
  pending: {
    read: async () => await Promise.withResolvers<StoredChoice>().promise,
    state: "loading",
  },
  failed: {
    read: async () => await Promise.reject(new Error("Not read")),
    state: "failed",
  },
  "a new chat the server starts in the cloud": {
    read: async () =>
      await Promise.resolve(startsOn(IN_CLOUD, "available", LAST_ON_CODEX)),
    state: "ready",
  },
  "a new chat the server starts on the computer": {
    read: async () => await Promise.resolve(startsOn(CODEX_HIGH, "available")),
    state: "ready",
  },
  "a chat in the cloud": {
    read: async () => await Promise.resolve(AUTO_ON_STELLA),
    state: "ready",
  },
  "a chat on the computer": {
    read: async () =>
      await Promise.resolve({ ...AUTO_ON_STELLA, runTarget: CODEX_HIGH }),
    state: "ready",
  },
} as const satisfies Record<
  string,
  { read: () => Promise<StoredChoice>; state: StoredChoiceState["type"] }
>;
const COMPUTERS = {
  ready: codexReady,
  offline: codexOffline,
  unread: undefined,
};
for (const [name, { read, state }] of Object.entries(STORED_READS)) {
  for (const [computer, computers] of Object.entries(COMPUTERS)) {
    test(`a send runs where the composer says: ${name}, computer ${computer}`, async () => {
      serve(computers === undefined ? {} : { computers });
      const targets: {
        shown: ChatRunTarget | null;
        sent: ChatRunTarget;
        isRead: boolean;
      }[] = [];
      const { result } = renderComposer(read(), {
        onRender: ({ models, runTarget, getRunTarget }) => {
          targets.push({
            shown: runTarget,
            sent: getRunTarget(),
            isRead: models.state.type === "ready",
          });
        },
      });
      await waitFor(() => expect(result.current.models.state.type).toBe(state));
      expect(targets.length).toBeGreaterThan(0);
      for (const { isRead, shown, sent } of targets) {
        // No place is shown before it is read, and a send waits until then.
        expect(shown).toEqual(isRead ? sent : null);
      }
    });
  }
}

test("where turns run can be picked after the stored choice could not be read, and stands once it is", async () => {
  const server = serve({ computers: codexReady });
  const { result, queryClient, queryKey } = renderComposer(
    Promise.reject(new Error("Not read")),
  );
  await waitFor(() => expect(result.current.models.state.type).toBe("failed"));
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "unread") {
    throw new Error("The composer shows a place nobody read");
  }

  act(() => {
    runOn.select(CODEX_HIGH);
  });
  expect(result.current.runTarget).toEqual(CODEX_HIGH);
  expect(result.current.getRunTarget()).toEqual(CODEX_HIGH);
  // A write would name the model too, which nobody has read.
  (await result.current.awaitPendingSelection()).unwrap();
  expect(server.patches).toEqual([]);

  // Read after all: the chat's own model shows, on the place just picked.
  act(() => {
    queryClient.setQueryData(queryKey, {
      ...AUTO_ON_STELLA,
      model: CLOUD_MODEL,
    });
  });
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  expect(result.current.models.selectedModel).toBe(CLOUD_MODEL);
  expect(result.current.getRunTarget()).toEqual(CODEX_HIGH);
});

/**
 * The member's one computer, connected only once stella desktop was opened:
 * opening it is what connects it, as on a real machine.
 */
const computerConnectingOnOpen = () => {
  const computer = (connected: boolean): ChatLocalRunReadiness => ({
    status: "enabled",
    runners: [
      {
        desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
        appVersion: "0.9.91",
        connected,
        lastSeenAt: "2026-11-12T10:00:00.000Z",
        harnesses: [],
        linkedFolders: [],
      },
    ],
    maxApprovals: "full_auto",
  });
  let opened = false;
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(() => {
    opened = true;
  });
  return { open, computers: () => computer(opened) };
};

test("a new chat whose remembered computer is not connected opens nothing, and its send runs in the cloud", async () => {
  const desktop = computerConnectingOnOpen();
  serve({ computers: desktop.computers });
  const { result } = renderNewChat(
    startsOn(IN_CLOUD, "available", LAST_ON_CODEX),
  );
  await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));

  act(() => {
    result.current.openDesktopForSend(CHAT_SEND_INTENT.start);
  });

  expect(result.current.getRunTarget()).toEqual(NEW_CLOUD);
  expect(desktop.open).not.toHaveBeenCalled();
});

test("a send before the first read opens stella desktop once the read names the computer, ahead of its message", async () => {
  // Until a computer reports a ready agent, its server-provided Ask remains in force.
  for (const [start, expected] of [
    [CODEX, CODEX],
    [IN_CLOUD, NEW_CLOUD],
  ] as const) {
    const desktop = computerConnectingOnOpen();
    serve({ computers: desktop.computers });
    const read = Promise.withResolvers<StoredChoice>();
    const { result, queryClient, unmount } = renderComposer(read.promise);
    await queryClient.query(localRunnersOptions(ORGANIZATION_ID));

    result.current.openDesktopForSend(CHAT_SEND_INTENT.start);
    const sent = result.current.awaitRunTarget(canRunAnywhere);
    expect(desktop.open).not.toHaveBeenCalled();

    read.resolve(startsOn(start));
    expect(await sent).toEqual(expected);
    expect(desktop.open).toHaveBeenCalledTimes(start.kind === "local" ? 1 : 0);
    await getDesktopLaunch().pending()?.outcome;
    unmount();
    mock.restore();
  }
});

test("a send on stella, or on a computer that is connected, opens nothing", async () => {
  const desktop = computerConnectingOnOpen();
  serve({ computers: desktop.computers });
  const { result } = await renderReadyComposer();

  act(() => {
    result.current.openDesktopForSend(CHAT_SEND_INTENT.start);
  });

  expect(desktop.open).not.toHaveBeenCalled();
});

test("a message for a turn already running on the computer never opens stella desktop, even when the last read found it disconnected", async () => {
  // The read the page holds says disconnected while the computer's turn
  // still runs on it (the computer reconnecting after a relinked account).
  const desktop = computerConnectingOnOpen();
  serve({ computers: desktop.computers });
  const { result, queryClient } = renderComposer(
    Promise.resolve({ ...AUTO_ON_STELLA, runTarget: CODEX }),
  );
  await waitFor(() =>
    expect(result.current.models.state).toEqual({ type: "ready" }),
  );
  await queryClient.query(localRunnersOptions(ORGANIZATION_ID));
  expect(result.current.getRunTarget()).toEqual(CODEX);

  // Steered into the running turn, or queued behind it: neither starts a
  // run on the computer, so neither has a reason to open it.
  act(() => {
    result.current.openDesktopForSend(CHAT_SEND_INTENT.steer);
    result.current.openDesktopForSend(CHAT_SEND_INTENT.queue);
  });
  expect(desktop.open).not.toHaveBeenCalled();
  expect(getDesktopLaunch().pending()).toBeNull();

  // A message that starts the next turn there does open it.
  act(() => {
    result.current.openDesktopForSend(CHAT_SEND_INTENT.start);
  });
  const launching = getDesktopLaunch().pending();
  expect(desktop.open).toHaveBeenCalledTimes(1);
  expect(desktop.open).toHaveBeenCalledWith(DESKTOP_PING_URL);
  expect(await launching?.outcome).toBe("connected");
});

test("choosing the computer while none is connected opens stella desktop on that pick, once", async () => {
  const desktop = computerConnectingOnOpen();
  const server = serve({ computers: desktop.computers });
  const { result, queryClient } = await renderReadyComposer();
  await queryClient.query(localRunnersOptions(ORGANIZATION_ID));
  const runOn = result.current.models.runTarget;
  if (runOn.type !== "choice") {
    throw new Error("The composer offers no Run on choice");
  }

  act(() => {
    runOn.select(CODEX);
  });
  const launching = getDesktopLaunch().pending();

  expect(desktop.open).toHaveBeenCalledTimes(1);
  expect(desktop.open).toHaveBeenCalledWith(DESKTOP_PING_URL);
  expect(await launching?.outcome).toBe("connected");
  await server.releaseNext();
  expect(desktop.open).toHaveBeenCalledTimes(1);
});

const FILE = {
  entityId: "018f0000-0000-7000-8000-0000000000e1",
  fieldId: "018f0000-0000-7000-8000-0000000000e2",
  userId: "user-1",
  workspaceId: "018f0000-0000-7000-8000-0000000000e3",
};

type FilePlace = Pick<
  StoredChoice,
  "lastRunOn" | "runTarget" | "runTargetSource"
>;

type ServeFileChatOptions = {
  /** The chat the file's lookup finds; `null` before its first send. */
  mapped: string | null;
  /** Where the file's lookup says its chat runs. */
  lookup: FilePlace;
  /** Where the general read of a chat says it runs. */
  read: FilePlace;
};

/** The server of a saved document's chat: the member's Codex is ready. */
const serveFileChat = ({ mapped, lookup, read }: ServeFileChatOptions) => {
  const patches: unknown[] = [];
  const thread = {
    activeTurnId: null,
    attachedFiles: { fileCount: 0, files: [] },
    messages: [],
    olderCursor: null,
    contextMatterIds: [],
    lastActivityAt: null,
    usedAnonymization: false,
    webSearchAvailable: false,
    webSearchEnabled: false,
    model: null,
    reasoningEffort: null,
    context: null,
  };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/model")) {
        const body: unknown = await request.json();
        patches.push(body);
        return Response.json(body);
      }
      if (pathname.endsWith("/tool-grants")) {
        return Response.json({ grants: [] });
      }
      if (pathname.endsWith("/chat/local-runners")) {
        return Response.json(CODEX_READY);
      }
      if (pathname.endsWith("/organization-settings/my-chat-run-on")) {
        return Response.json({ lastRunOn: null });
      }
      if (pathname.endsWith("/file-thread")) {
        return Response.json({ ...thread, threadId: mapped, ...lookup });
      }
      return pathname.endsWith("/messages")
        ? Response.json({
            ...thread,
            access: { type: "owner", sharing: "private" },
            authorship: { type: "owner" },
            activeSkill: null,
            activeTurnSteering: "not_steerable",
            forkProvenance: { type: "none" },
            threadRevision: null,
            threadExists: false,
            ...read,
          })
        : Response.json({ message: "Unexpected request" }, { status: 500 });
    },
    { preconnect: previousFetch.preconnect },
  );
  return { patches };
};

/** A fresh page: nothing the member chose before is in memory. */
const freshPage = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const lookUpFile = async (queryClient: InstanceType<typeof QueryClient>) =>
  await queryClient.query({
    ...fileChatThreadOptions({
      activeOrganizationId: ORGANIZATION_ID,
      key: FILE,
      hasDocxEditSurface: true,
    }),
    staleTime: 0,
  });

const fileChatOptions = (threadId: ChatThreadRef["threadId"]) => {
  const fileRef = {
    scope: "workspace",
    threadId,
    workspaceId: FILE.workspaceId,
  } as const;
  const options = chatThreadOptions({
    activeOrganizationId: ORGANIZATION_ID,
    context: {
      allowMissingThread: true,
      getDocxSuggestionSurface: () => "file-overlay",
    },
    key: fileRef,
  });
  return { fileRef, options };
};

/** The composer beside the saved document, on `threadId`. */
const renderFileComposer = (
  queryClient: InstanceType<typeof QueryClient>,
  threadId: ChatThreadRef["threadId"],
) => {
  const { fileRef, options } = fileChatOptions(threadId);
  return renderHook(
    () =>
      useChatComposerModels({
        activeOrganizationId: ORGANIZATION_ID,
        threadRef: fileRef,
        stored: queryView(useQuery(options)),
        queryKey: options.queryKey,
        holdRead: (client) => holdQueryRead(options, client),
        runOn: "choice_from_cloud",
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
};

const CLOUD_START: FilePlace = {
  runTarget: IN_CLOUD,
  runTargetSource: "available",
};

test("a file's chat reopened after a reload shows the computer and sends there", async () => {
  const onComputer: FilePlace = { runTarget: CODEX, runTargetSource: "chat" };
  serveFileChat({
    mapped: "018f0000-0000-7000-8000-0000000000f1",
    lookup: onComputer,
    read: onComputer,
  });
  const queryClient = freshPage();
  const { threadId } = await lookUpFile(queryClient);
  const { result } = renderFileComposer(queryClient, threadId);
  expect(result.current.runTarget).toEqual(CODEX);
  expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(CODEX);
});

/** Opens a chat the document has none of yet, as the member comes to it. */
const newFileChats = {
  "New thread": async () => await Promise.resolve(startChatThread()),
  "the document reopened after its draft was read again": async (
    queryClient: InstanceType<typeof QueryClient>,
  ) => {
    const { threadId } = await lookUpFile(queryClient);
    await queryClient.query({
      ...fileChatOptions(threadId).options,
      staleTime: 0,
    });
    return (await lookUpFile(queryClient)).threadId;
  },
};

test.each([
  ["New thread", "last_choice"],
  ["New thread", "available"],
  ["the document reopened after its draft was read again", "last_choice"],
  ["the document reopened after its draft was read again", "available"],
] as const)(
  "a new chat beside a saved document starts on stella until the member chooses otherwise: %s, %s",
  async (opened, runTargetSource) => {
    const { patches } = serveFileChat({
      mapped: null,
      lookup: CLOUD_START,
      read: { runTarget: CODEX, runTargetSource, lastRunOn: LAST_ON_CODEX },
    });
    const queryClient = freshPage();
    const { result } = renderFileComposer(
      queryClient,
      await newFileChats[opened](queryClient),
    );
    await waitFor(() => expect(result.current.runTarget).toEqual(NEW_CLOUD));
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(
      NEW_CLOUD,
    );
    const runOn = result.current.models.runTarget;
    if (runOn.type !== "choice") {
      throw new Error("The composer offers no Run on choice");
    }
    expect(runOn.startedInCloud).toBeNull();

    act(() => {
      runOn.select(CODEX);
    });
    expect(await result.current.awaitRunTarget(canRunAnywhere)).toEqual(CODEX);
    expect(patches).toEqual([
      {
        expectedThread: "new",
        model: null,
        reasoningEffort: null,
        runTarget: CODEX,
      },
    ]);
  },
);
