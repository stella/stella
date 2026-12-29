import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { chatRunPlaceOf } from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_STEERING } from "@stll/api-contract/chat-send-intent";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { ChatPlace, ReadChatPlace } from "@/state/chat-place";

registerDomEnvironment({ url: "http://localhost:3000/" });

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";

// The device's own modules, which only a phone has. The hook, the stream
// reader and the providers above it are the app's.
const appStateListeners = new Set<(state: string) => void>();
void mock.module("react-native", () => ({
  AppState: {
    addEventListener: (_type: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
    currentState: "active",
  },
  Platform: { OS: "ios" },
}));
void mock.module("expo", () => ({ requireOptionalNativeModule: () => null }));
void mock.module("expo-crypto", () => ({
  AESEncryptionKey: {},
  AESKeySize: {},
  AESSealedData: {},
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  aesDecryptAsync: async () => await Promise.reject(new TypeError("unused")),
  aesEncryptAsync: async () => await Promise.reject(new TypeError("unused")),
  digest: async () => await Promise.reject(new TypeError("unused")),
  digestStringAsync: async (_algorithm: string, content: string) => content,
  getRandomBytes: (size: number) => new Uint8Array(size),
  randomUUID: () => crypto.randomUUID(),
}));
class Entry {
  readonly exists = false;
  create() {
    return undefined;
  }
  write() {
    return undefined;
  }
  list() {
    return [];
  }
}
void mock.module("expo-file-system", () => ({
  Directory: Entry,
  File: Entry,
  Paths: { document: "document" },
}));
void mock.module("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  deleteItemAsync: async () => undefined,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
}));
void mock.module("expo-web-browser", () => ({
  openAuthSessionAsync: async () => ({ type: "cancel" }),
}));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-constants", () => ({
  default: { expoConfig: { extra: { variant: "development" } } },
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
}));

/** What the server answers the next send with. */
let answerSend: () => Response = () => new Response(null, { status: 500 });
/** What the hook sent, in order. */
const sent: unknown[] = [];
void mock.module("expo/fetch", () => ({
  fetch: async (_url: string, init?: { body?: string }) => {
    sent.push(JSON.parse(init?.body ?? "null"));
    return answerSend();
  },
}));
const previousFetch = globalThis.fetch;
// What is not streamed, a queued message for one, goes out by the global one.
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(await new Request(input, init).json());
    return answerSend();
  },
  { preconnect: previousFetch.preconnect },
);

const { act, Suspense } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider } = await import("@/components/changes");
const { ChatRunsOn } = await import("@/components/chat-runs-on");
const { useAppReturn, useChatPlace } =
  await import("@/components/use-chat-place");
const { useChatTurn } = await import("@/components/use-chat-turn");
const { readChatThread } = await import("@/state/chat-messages");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const session = {
  signInId: "sign-in-1",
  serverUrl: "https://stella.example.test",
  issuer: "https://stella.example.test",
  tokenEndpoint: "https://stella.example.test/oauth2/token",
  revocationEndpoint: "https://stella.example.test/oauth2/revoke",
  resource: "https://stella.example.test/v1",
  clientId: "client-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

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

let unmount: () => Promise<void> = async () => undefined;

afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
  sent.length = 0;
});

afterAll(async () => {
  globalThis.fetch = previousFetch;
  await unregisterDomEnvironment();
});

const CLOUD: ReadChatPlace = {
  type: "read",
  runTarget: { kind: "cloud", approvals: "ask" },
  source: "chat",
};

/** The hook on a thread shown in `first`, and all heard. */
const open = async (
  first: ChatPlace,
  readStart: () => Promise<ReadChatPlace | null> = async () =>
    await Promise.resolve(null),
  seat: "owner" | "cowork" = "owner",
) => {
  const heard: { refused: unknown[]; reads: number } = {
    refused: [],
    reads: 0,
  };
  const seen: { turn: ReturnType<typeof useChatTurn> | null } = { turn: null };
  const source = testSource();
  const commands = createChatCommandLedger({
    digest: async (content) => content,
  });
  const Turn = ({
    show,
  }: {
    show: (turn: ReturnType<typeof useChatTurn>) => void;
  }) => {
    const { place, readAnew } = useChatPlace({ first, readStart });
    useAppReturn(readAnew);
    const turn = useChatTurn({
      expectedThread: () => CHAT_THREAD_EXPECTATION.new,
      activeTurnId: null,
      activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
      anonymized: false,
      commands,
      matterId: undefined,
      onDraftAccepted: () => undefined,
      onSettled: async () => {
        heard.reads += 1;
        return await Promise.resolve(true);
      },
      onStartUnread: () => undefined,
      place,
      seat,
      source,
      threadId: THREAD_ID,
    });
    show(turn);
    return <ChatRunsOn place={place} seat={seat} />;
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <Suspense>
        <SessionProvider>
          <ChangesProvider>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <Turn
                show={(shown) => {
                  seen.turn = shown;
                }}
              />
            </IntlProvider>
          </ChangesProvider>
        </SessionProvider>
      </Suspense>,
    );
  });
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
  };
  const acts = async (
    does: (turn: ReturnType<typeof useChatTurn>) => unknown,
  ) => {
    await act(async () => {
      if (seen.turn === null) {
        throw new TypeError("The thread is not shown");
      }
      does(seen.turn);
    });
  };
  return {
    caption: () => container.textContent,
    does: acts,
    heard,
    send: async () => {
      await acts((turn) =>
        turn.send(
          { files: [], text: "Review the lease" },
          (refusal) => {
            heard.refused.push(refusal);
          },
          "as-thread",
        ),
      );
    },
  };
};

/** One draft sent from a thread shown in `place`, and all heard. */
const sendFrom = async (place: ChatPlace) => {
  const thread = await open(place);
  await thread.send();
  return thread.heard;
};

test("leaving a thread whose start is still read hands the draft back and sends nothing", async () => {
  const start = Promise.withResolvers<ReadChatPlace | null>();
  const heard = await sendFrom({ type: "reading", start: start.promise });
  expect(heard.refused).toEqual([]);

  await unmount();
  unmount = async () => undefined;
  await act(async () => {
    start.resolve(CLOUD);
    await start.promise;
  });
  expect(heard.refused).toEqual(["failed"]);
  expect(sent).toEqual([]);
});

test("a message refused because its chat runs elsewhere by now names the place shown, and the thread is read again", async () => {
  answerSend = () =>
    Response.json({ code: "chat_history_changed" }, { status: 409 });
  const thread = await open(CLOUD);
  await thread.send();
  expect(sent).toHaveLength(1);
  expect(sent.at(0)).toMatchObject({
    forwardedProps: { shownPlace: { kind: "cloud" } },
  });
  // The draft goes back to the composer, and can be sent from there again.
  expect(thread.heard.refused).toEqual(["failed"]);
  expect(thread.heard.reads).toBe(1);
  await thread.send();
  expect(sent).toHaveLength(2);
  expect(sent.at(1)).toMatchObject({
    forwardedProps: { shownPlace: { kind: "cloud" } },
  });
});

const CODEX: ReadChatPlace["runTarget"] = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

type Turn = ReturnType<typeof useChatTurn>;
const DRAFT = { files: [], text: "And the annex" };
/** The two ways a message is queued: at once, and when its send met a turn. */
const QUEUED_BY = [
  {
    by: "the queue button",
    asks: (turn: Turn) => turn.queue(DRAFT, () => undefined),
  },
  {
    by: "a send refused for the turn ahead of it",
    asks: (turn: Turn) => turn.send(DRAFT, () => undefined, "as-thread"),
  },
];
test.each(
  QUEUED_BY.flatMap((queued) =>
    [CLOUD.runTarget, CODEX].map((runTarget) => ({
      ...queued,
      runTarget,
      place: runTarget.kind,
    })),
  ),
)(
  "a message queued by $by names the $place its thread shows, and no level or model it does not show",
  async ({ asks, runTarget }) => {
    answerSend = () =>
      Response.json({ code: "chat_turn_running" }, { status: 409 });
    const thread = await open({ type: "read", runTarget, source: "chat" });
    await thread.does(asks);
    expect(sent.at(-1)).toMatchObject({
      send: { shownPlace: chatRunPlaceOf(runTarget) },
    });
    expect(sent.at(-1)).not.toHaveProperty("send.runTarget");
  },
);

test("a message queued in a colleague's thread names no place", async () => {
  answerSend = () => new Response(null, { status: 500 });
  const thread = await open(CLOUD, undefined, "cowork");
  await thread.does((turn) => turn.queue(DRAFT, () => undefined));
  expect(sent).toHaveLength(1);
  expect(sent.at(0)).toHaveProperty("send");
  expect(sent.at(0)).not.toHaveProperty("send.runTarget");
  expect(sent.at(0)).not.toHaveProperty("send.shownPlace");
});

/** The place of a thread as a server that names no source says it. */
const placeFromOldServer = async (page: object) => {
  const read = await readChatThread({
    fetch: async () =>
      Response.json({
        messages: [],
        olderCursor: null,
        activeTurnId: null,
        usedAnonymization: false,
        access: { type: "owner", sharing: "private" },
        authorship: { type: "owner" },
        ...page,
      }),
    matterId: undefined,
    source: testSource(),
    threadId: THREAD_ID,
  });
  return read.unwrap().place;
};

const ANSWERED = "00000000-0000-7000-8000-0000000000b1";
const ASKED = "00000000-0000-7000-8000-0000000000b2";
const TURNS_ON_OLD_SERVERS: {
  asks: (turn: Turn) => unknown;
  caption: string;
  page: object;
  what: string;
}[] = [
  {
    asks: (turn) =>
      turn.send(
        { files: [], text: "Review the lease" },
        () => undefined,
        "as-thread",
      ),
    caption: "Runs on: Cloud",
    page: {},
    what: "a new chat",
  },
  {
    asks: (turn) =>
      turn.send(
        { files: [], text: "And the annex" },
        () => undefined,
        "as-thread",
      ),
    caption: "Runs on: Your computer, Codex",
    page: { runTarget: CODEX },
    what: "a follow-up",
  },
  {
    asks: (turn) => turn.queue(DRAFT, () => undefined),
    caption: "Runs on: Your computer, Codex",
    page: { runTarget: CODEX },
    what: "a queued message",
  },
  {
    asks: (turn) =>
      turn.regenerate({ answerId: ANSWERED, messageId: ASKED, parts: [] }),
    caption: "Runs on: Your computer, Codex",
    page: { runTarget: CODEX },
    what: "an answer again",
  },
  {
    asks: (turn) =>
      turn.edit(
        {
          parts: [{ type: "text", content: "Review the annex" }],
          question: {
            id: ASKED,
            role: "user",
            createdAt: "2026-12-01T10:00:00.000Z",
            text: "Review the annex",
            blocks: [],
            files: [],
            drafts: [],
            contextNotice: null,
          },
        },
        { onAccepted: () => undefined, onRefused: () => undefined },
      ),
    caption: "Runs on: Cloud",
    page: { runTarget: { kind: "cloud", approvals: "ask" } },
    what: "an edit",
  },
];
test.each(TURNS_ON_OLD_SERVERS)(
  "$what on a server that takes no place shows where it runs and names none",
  async ({ asks, caption, page }) => {
    answerSend = () => new Response(null, { status: 500 });
    const thread = await open(await placeFromOldServer(page));
    expect(thread.caption()).toBe(caption);
    await thread.does(asks);
    expect(sent).toHaveLength(1);
    const body = JSON.stringify(sent.at(0));
    expect(body).not.toContain("shownPlace");
    expect(body).not.toContain("runTarget");
  },
);

test("a new chat left open reads its start again on return, and its first message goes where it then shows", async () => {
  answerSend = () => new Response(null, { status: 500 });
  const thread = await open(
    { type: "read", runTarget: CODEX, source: "last_choice" },
    async () =>
      await Promise.resolve({
        type: "read",
        runTarget: CLOUD.runTarget,
        source: "available",
      }),
  );
  const appIs = async (state: string) => {
    await act(async () => {
      for (const listener of appStateListeners) {
        listener(state);
      }
    });
  };
  // Covered for a moment only, by a system sheet for one.
  await appIs("inactive");
  await appIs("active");
  expect(thread.caption()).toBe("Runs on: Your computer, Codex");

  await appIs("background");
  await appIs("active");
  expect(thread.caption()).toBe("Runs on: Cloud");
  await thread.send();
  expect(sent).toHaveLength(1);
  expect(sent.at(0)).toMatchObject({
    forwardedProps: {
      runTarget: CLOUD.runTarget,
      shownPlace: { kind: "cloud" },
    },
  });
});
