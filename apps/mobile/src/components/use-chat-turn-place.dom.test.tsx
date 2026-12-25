import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_TURN_STEERING } from "@stll/api-contract/chat-send-intent";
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
const subscription = { remove: () => undefined };
void mock.module("react-native", () => ({
  AppState: { addEventListener: () => subscription, currentState: "active" },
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

const { act, Suspense } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider } = await import("@/components/changes");
const { useChatTurn } = await import("@/components/use-chat-turn");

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
  await unregisterDomEnvironment();
});

const CLOUD: ReadChatPlace = {
  type: "read",
  runTarget: { kind: "cloud", approvals: "ask" },
  source: "chat",
};

/** The hook on a thread shown in `place`, one draft sent from it, and all heard. */
const sendFrom = async (place: ChatPlace) => {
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
    const turn = useChatTurn({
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
      source,
      threadId: THREAD_ID,
    });
    show(turn);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <Suspense>
        <SessionProvider>
          <ChangesProvider>
            <Turn
              show={(shown) => {
                seen.turn = shown;
              }}
            />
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
  await act(async () => {
    seen.turn?.send(
      { files: [], text: "Review the lease" },
      (refusal) => {
        heard.refused.push(refusal);
      },
      "as-thread",
    );
  });
  return heard;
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
  const heard = await sendFrom(CLOUD);
  expect(sent).toHaveLength(1);
  expect(sent.at(0)).toMatchObject({
    forwardedProps: { shownPlace: { kind: "cloud" } },
  });
  expect(heard.refused).toEqual(["failed"]);
  expect(heard.reads).toBe(1);
});
