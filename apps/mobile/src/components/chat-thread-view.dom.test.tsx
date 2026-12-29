import type { ReactNode } from "react";

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import type { ChatBackgroundTasks } from "@stll/api-contract/chat-background-tasks";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { useMountEffect } from "@stll/ui/effects";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider, useChanged } = await import("@/components/changes");
const { useBackgroundTasksStop } =
  await import("@/components/use-background-tasks-stop");
const { getChatDrafts } = await import("@/native/chat-drafts");
const { ChatThreadView } = await import("@/components/chat-thread-view");
const {
  EarlierVersionComments,
  MessageComments,
  SoughtComment,
  ThreadCommentsProvider,
  ThreadCommentsStatus,
} = await import("@/components/thread-comments");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const signIn = {
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  revocationEndpoint: "https://stella.example.test/oauth2/revoke",
  resource: "https://stella.example.test/v1",
  clientId: "client-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
// What the phone holds of its chats goes with the sign-in, and every test
// opens the same chat, so each signs in anew.
let signIns = 0;
let session = { ...signIn, signInId: "" };
beforeEach(() => {
  signIns += 1;
  session = { ...signIn, signInId: `sign-in-${String(signIns)}` };
});

const testSource = () => {
  const store = createSessionStore({
    read: async () => session,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => new Response(null, { status: 500 }),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session,
    store,
    generation: store.generation(),
  });
};

const previousFetch = globalThis.fetch;
let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CODEX: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

/** The first page of a chat of the member's own that holds no message. */
const emptyChat = (runTarget: ChatRunTarget) => ({
  messages: [],
  olderCursor: null,
  activeTurnId: null,
  usedAnonymization: false,
  access: { type: "owner", sharing: "private" },
  authorship: { type: "owner" },
  runTarget,
  runTargetSource: "last_choice",
});

const show = async (
  answer: (url: URL) => unknown,
  shown: (source: ReturnType<typeof testSource>) => ReactNode,
) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const answered = await answer(
        new URL(input instanceof Request ? input.url : input.toString()),
      );
      return answered instanceof Response ? answered : Response.json(answered);
    },
    { preconnect: () => undefined },
  );
  const source = testSource();
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {shown(source)}
          </IntlProvider>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  return container;
};

const openChat = async (
  answer: (url: URL) => unknown,
  { fresh }: { fresh: boolean },
) =>
  await show(answer, (source) => (
    <ChatThreadView
      dictated={undefined}
      fresh={fresh}
      matterId={undefined}
      shareId={undefined}
      source={source}
      threadId={THREAD_ID}
    />
  ));

test("a new chat left open shows where it starts by now once the app is back", async () => {
  const server: { runTarget: ChatRunTarget } = { runTarget: CODEX };
  const container = await openChat(() => emptyChat(server.runTarget), {
    fresh: true,
  });
  expect(container.textContent).toContain("Runs on: Your computer, Codex");

  server.runTarget = { kind: "cloud", approvals: "ask" };
  for (const state of ["background", "active"]) {
    await act(async () => {
      for (const listener of device.appStateListeners) {
        listener(state);
      }
    });
  }
  expect(container.textContent).toContain("Runs on: Cloud");
});

const chatNotFound = () =>
  Response.json(
    {
      code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
      message: "Chat thread not found",
    },
    { status: 404 },
  );

test("a chat that can no longer be opened says so, with no retry", async () => {
  const container = await openChat(chatNotFound, { fresh: false });
  expect(container.textContent).toContain(messages.chat.noLongerAvailable);
  expect(container.textContent).not.toContain(messages.chat.threadLoadFailed);
  expect(container.textContent).not.toContain(messages.chat.retry);
});

test("a chat still being read is not called gone", async () => {
  const read = Promise.withResolvers<unknown>();
  const container = await openChat(async () => await read.promise, {
    fresh: false,
  });
  expect(container.textContent).not.toContain(messages.chat.noLongerAvailable);
  await act(async () => {
    read.resolve(emptyChat({ kind: "cloud", approvals: "ask" }));
    await read.promise;
  });
  expect(container.textContent).not.toContain(messages.chat.noLongerAvailable);
});

test("what was not sent to a chat deleted elsewhere stays, in place of the chat", async () => {
  const words = "Which leases end this year?";
  let deleted = false;
  const heard = new EventTarget();
  const ChangeProbe = () => {
    const changed = useChanged();
    useMountEffect(() => {
      heard.addEventListener("shares", () => {
        changed("chatShares");
      });
    });
    return null;
  };
  const container = await show(
    (url) =>
      deleted && url.pathname.includes(THREAD_ID)
        ? chatNotFound()
        : {
            ...emptyChat({ kind: "cloud", approvals: "ask" }),
            messages: [
              {
                id: "00000000-0000-7000-8000-0000000000c1",
                role: "user",
                parts: [{ type: "text", content: "Hello" }],
                createdAt: "2026-01-01T10:00:00.000Z",
              },
            ],
          },
    (source) => (
      <>
        <ChangeProbe />
        <ChatThreadView
          dictated={undefined}
          fresh={false}
          matterId={undefined}
          shareId={undefined}
          source={source}
          threadId={THREAD_ID}
        />
      </>
    ),
  );
  expect(container.textContent).not.toContain(messages.chat.noLongerAvailable);

  await act(async () => {
    getChatDrafts()
      .open({ fresh: false, matterId: undefined, session, threadId: THREAD_ID })
      .snapshot()
      ?.drafts.setText(words);
  });
  deleted = true;
  await act(async () => {
    heard.dispatchEvent(new Event("shares"));
  });

  expect(container.textContent).toContain(messages.chat.noLongerAvailable);
  expect(container.textContent).toContain(words);
});

/** Opens a new chat whose reads `answer` serves, and reads it again as after a
 *  share of it changed. */
const openNewChatReadAgain = async (answer: (url: URL) => unknown) => {
  const heard = new EventTarget();
  const ChangeProbe = () => {
    const changed = useChanged();
    useMountEffect(() => {
      heard.addEventListener("shares", () => {
        changed("chatShares");
      });
    });
    return null;
  };
  const container = await show(answer, (source) => (
    <>
      <ChangeProbe />
      <ChatThreadView
        dictated={undefined}
        fresh
        matterId={undefined}
        shareId={undefined}
        source={source}
        threadId={THREAD_ID}
      />
    </>
  ));
  return {
    container,
    readAgain: async () => {
      await act(async () => {
        heard.dispatchEvent(new Event("shares"));
      });
    },
  };
};

test("a new chat read before its first message was accepted is not gone once that message is taken back", async () => {
  let takenBack = false;
  const { container, readAgain } = await openNewChatReadAgain((url) =>
    takenBack && url.pathname.includes(THREAD_ID)
      ? chatNotFound()
      : emptyChat({ kind: "cloud", approvals: "ask" }),
  );
  await readAgain();
  takenBack = true;
  await readAgain();
  expect(container.textContent).not.toContain(messages.chat.noLongerAvailable);
  expect(
    getChatDrafts().isStartedHere({
      fresh: true,
      session,
      threadId: THREAD_ID,
    }),
  ).toBe(true);
});

test("a new chat whose first message a read shows is the server's, and gone once it finds it no more", async () => {
  let deleted = false;
  const { container, readAgain } = await openNewChatReadAgain((url) =>
    deleted && url.pathname.includes(THREAD_ID)
      ? chatNotFound()
      : {
          ...emptyChat({ kind: "cloud", approvals: "ask" }),
          messages: [
            {
              id: "00000000-0000-7000-8000-0000000000c1",
              role: "user",
              parts: [{ type: "text", content: "Hello" }],
              createdAt: "2026-01-01T10:00:00.000Z",
            },
          ],
        },
  );
  await readAgain();
  deleted = true;
  await readAgain();
  expect(container.textContent).toContain(messages.chat.noLongerAvailable);
});

test("a chat's comments stand at their own message, and a failed read says so until they are read again", async () => {
  let readable = false;
  const heard = new EventTarget();
  // What the phone hears when someone comments, and what Try again calls.
  const ChangeProbe = () => {
    const changed = useChanged();
    useMountEffect(() => {
      heard.addEventListener("comments", () => {
        changed("chatComments");
      });
    });
    return null;
  };
  const comment = (
    id: string,
    { after = null, on = null }: { after?: string | null; on?: string | null },
    body: string,
  ) => ({
    id,
    messageId: on,
    afterMessageId: after,
    authorId: "user-2",
    authorImage: null,
    authorName: "Eva Nova",
    body,
    createdAt: "2026-01-01T10:00:00.000Z",
    editedAt: null,
    mentions: [],
    mine: false,
  });
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const { pathname } = new URL(new Request(input).url);
      return readable && pathname === `/v1/chat/threads/${THREAD_ID}/comments`
        ? Response.json({
            items: [
              comment("c1", { on: "answer-1" }, "Check the date"),
              comment("c2", { on: "answer-2" }, "Looks right"),
              comment("c3", { after: "answer-3" }, "Too short"),
              comment("c4", {}, "Which court?"),
            ],
            nextCursor: null,
          })
        : Response.json({}, { status: 409 });
    },
    { preconnect: () => undefined },
  );
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <ThreadCommentsProvider
              loaded={{ hasOlder: false, messageIds: ["answer-1", "answer-3"] }}
              sought={undefined}
              source={testSource()}
              stored
              threadId={THREAD_ID}
            >
              {["answer-1", "answer-3"].map((id) => (
                <section data-message={id} key={id}>
                  <MessageComments messageId={id} />
                  <EarlierVersionComments afterMessageId={id} />
                </section>
              ))}
              <ThreadCommentsStatus />
              <ChangeProbe />
            </ThreadCommentsProvider>
          </IntlProvider>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  const at = (id: string) =>
    container.querySelector(`[data-message="${id}"]`) ?? container;
  expect(container.textContent).toContain(messages.tasks.comments.loadFailed);
  readable = true;
  await act(async () => {
    heard.dispatchEvent(new Event("comments"));
  });
  expect(container.textContent).not.toContain(
    messages.tasks.comments.loadFailed,
  );
  expect(at("answer-1").textContent).toContain("Check the date");
  // A message nobody commented on says nothing, and a comment on a message
  // that is not loaded stands nowhere else.
  expect(at("answer-3").textContent).not.toContain("Check the date");
  expect(container.textContent).not.toContain("Looks right");
  // One whose answer was replaced stays where the chat was cut, or at its end.
  expect(at("answer-3").textContent).toContain(
    messages.chat.comments.earlierVersion,
  );
  expect(at("answer-3").textContent).toContain("Too short");
  expect(at("answer-1").textContent).not.toContain("Which court?");
  expect(container.textContent).toContain("Which court?");
});

test("a page further up that cannot be read is asked for again only by the reader", async () => {
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        items: [
          {
            id: "c1",
            messageId: "answer-0",
            afterMessageId: null,
            authorId: "user-2",
            authorImage: null,
            authorName: "Eva Nova",
            body: "Check the date",
            createdAt: "2026-01-01T10:00:00.000Z",
            editedAt: null,
            mentions: [],
            mine: false,
          },
        ],
        nextCursor: null,
      }),
    { preconnect: () => undefined },
  );
  let asked = 0;
  const revealed: (string | null)[] = [];
  const Transcript = () => {
    const [older, setOlder] = useState<"failed" | "idle" | "loading">("idle");
    const loadOlder = async () => {
      asked += 1;
      setOlder("loading");
      await Promise.resolve();
      setOlder("failed");
    };
    return (
      <>
        <SoughtComment
          loadOlder={() => {
            void loadOlder();
          }}
          older={older}
          reveal={(messageId) => {
            revealed.push(messageId);
          }}
        />
        <button
          onClick={() => {
            void loadOlder();
          }}
          type="button"
        >
          {older}
        </button>
      </>
    );
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  await act(async () => {
    root.render(
      <SessionProvider>
        <ChangesProvider>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <ThreadCommentsProvider
              loaded={{ hasOlder: true, messageIds: ["answer-1"] }}
              sought="c1"
              source={testSource()}
              stored
              threadId={THREAD_ID}
            >
              <Transcript />
            </ThreadCommentsProvider>
          </IntlProvider>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  const retry = container.querySelector("button");
  expect(retry?.textContent).toBe("failed");
  expect(asked).toBe(1);
  await act(async () => {
    retry?.click();
  });
  expect(asked).toBe(2);
  expect(revealed).toEqual([]);
});

/** A chat an agent worked in: one without messages shows its start instead. */
const ANSWER = {
  id: "m1",
  role: "assistant",
  createdAt: "2026-01-01T00:00:00.000Z",
  parts: [{ type: "text", content: "The preview runs." }],
};

/** The path of the chat's background work under a server that holds `tasks`. */
const backgroundServer = (tasks: ChatBackgroundTasks) => {
  const server = { tasks, stops: 0 };
  const answer = ({ pathname }: URL) => {
    if (pathname.endsWith("/background-tasks/stop")) {
      server.stops += 1;
      server.tasks = { ...server.tasks, stop: "stopping" };
    }
    return pathname.includes("/background-tasks")
      ? server.tasks
      : { ...emptyChat(CODEX), messages: [ANSWER] };
  };
  return { answer, server };
};
const buttonNamed = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("button")].find(
    ({ textContent }) => textContent === name,
  );

/** The press on its own: the phone's button takes none here. */
const Stop = ({ source }: { source: ReturnType<typeof testSource> }) => {
  const { asked, stop } = useBackgroundTasksStop({
    loadedAt: 1,
    source,
    threadId: THREAD_ID,
  });
  return (
    <button onClick={stop} type="button">
      {asked ? "asked" : "Stop"}
    </button>
  );
};

test("two presses of Stop ask the computer once, and show as asked", async () => {
  const { answer, server } = backgroundServer({ count: 2, stop: "available" });
  const container = await show(answer, (source) => <Stop source={source} />);
  const stop = buttonNamed(container, "Stop");
  await act(async () => {
    stop?.click();
    stop?.click();
  });
  expect(server.stops).toBe(1);
  expect(buttonNamed(container, "asked")).toBeDefined();
});

test.each([
  { stop: "available", says: "2 background tasks running", action: "Stop" },
  {
    stop: "stopping",
    says: "Stopping 2 background tasks…",
    action: null,
  },
  { stop: "unavailable", says: "2 background tasks running", action: null },
  {
    stop: "failed",
    says: "Couldn't stop 2 background tasks",
    action: "Try again",
  },
  {
    stop: "undelivered",
    says: "Your computer went offline before it confirmed the stop. 2 background tasks may still be running there.",
    action: null,
  },
] as const)(
  "a stop that is $stop says so, and offers only what can reach the computer",
  async ({ action, says, stop }) => {
    const { answer } = backgroundServer({ count: 2, stop });
    const container = await openChat(answer, { fresh: false });
    expect(container.textContent).toContain(says);
    const offered = ["Stop", "Try again"].filter(
      (name) => buttonNamed(container, name) !== undefined,
    );
    expect(offered).toEqual(action === null ? [] : [action]);
  },
);
