import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
} from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_STEERING } from "@stll/api-contract/chat-send-intent";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract/error";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { ReadChatPlace } from "@/state/chat-place";
import { ALL_ANNOUNCED_FIELDS } from "@/test-support/request-fields";

registerDomEnvironment({ url: "http://localhost:3000/" });

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";
const STORED_PLACE: ReadChatPlace = {
  type: "read",
  runTarget: CHAT_CLOUD_RUN_TARGET,
  source: CHAT_RUN_TARGET_SOURCE.chat,
};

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
/** The last body posted. */
let posted: unknown;
void mock.module("expo/fetch", () => ({
  fetch: async (_url: string, init: { body?: string }) => {
    posted = JSON.parse(init.body ?? "null");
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

const pageFetch = globalThis.fetch;

afterEach(async () => {
  await unmount();
  globalThis.fetch = pageFetch;
  unmount = async () => undefined;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const openTurn = async (
  onSettled: () => Promise<boolean>,
  expectedThread: ChatThreadExpectation = CHAT_THREAD_EXPECTATION.new,
) => {
  const seen: { turn: ReturnType<typeof useChatTurn> | null } = { turn: null };
  const calls = { accepted: 0 };
  const source = { ...testSource(), requestFields: ALL_ANNOUNCED_FIELDS };
  const commands = createChatCommandLedger({
    digest: async (content) => content,
  });
  const Turn = ({
    show,
  }: {
    show: (turn: ReturnType<typeof useChatTurn>) => void;
  }) => {
    const turn = useChatTurn({
      expectedThread: () => expectedThread,
      onStartUnread: () => undefined,
      place: STORED_PLACE,
      seat: "owner",
      activeTurnId: null,
      activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
      anonymized: false,
      commands,
      matterId: undefined,
      onDraftAccepted: () => {
        calls.accepted += 1;
      },
      onSettled,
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
  const turn = () => {
    if (seen.turn === null) {
      throw new TypeError("Expected the hook to have rendered");
    }
    return seen.turn;
  };
  return { calls, turn };
};

const holdNextSend = () => {
  answerSend = () =>
    Response.json(
      {
        queued: true,
        item: { position: 1 },
        hold: { reason: "computer-away" },
      },
      { status: 202 },
    );
};

for (const reload of [
  { name: "is read again", answers: true, shown: undefined },
  // The screen has no other copy of the message until the next read.
  { name: "cannot be read again", answers: false, shown: "Run later" },
]) {
  test(`a send the server queued shows no answer, and its message until the thread has it, when the thread ${reload.name}`, async () => {
    holdNextSend();
    const statuses: (string | undefined)[] = [];
    const refused: unknown[] = [];
    const { calls, turn } = await openTurn(async () => {
      statuses.push(turn().live?.answer.status);
      return reload.answers;
    });

    await act(async () => {
      expect(
        turn().send(
          { files: [], text: "Run later" },
          (refusal) => {
            refused.push(refusal);
          },
          "as-thread",
        ),
      ).toBe("taken");
    });

    expect(statuses).toHaveLength(1);
    expect(statuses).not.toContain("failed");
    const { live } = turn();
    if (reload.shown === undefined) {
      expect(live).toBeNull();
    } else {
      expect(live?.question?.text).toBe(reload.shown);
      expect(live?.answer).toMatchObject({ parts: [], status: "finished" });
    }
    expect(turn().busy).toBe(false);
    expect(turn().sendError).toBeUndefined();
    expect(refused).toEqual([]);
    expect(calls.accepted).toBe(1);
  });
}

test("a send to a chat the server no longer finds hands the draft back and reads the chat again", async () => {
  answerSend = () =>
    Response.json(
      {
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        message: "Chat thread not found",
      },
      { status: 404 },
    );
  let reads = 0;
  const refused: unknown[] = [];
  const { calls, turn } = await openTurn(async () => {
    reads += 1;
    return await Promise.resolve(false);
  }, CHAT_THREAD_EXPECTATION.stored);

  await act(async () => {
    turn().send(
      { files: [], text: "Run now" },
      (refusal) => {
        refused.push(refusal);
      },
      "as-thread",
    );
  });

  expect(posted).toMatchObject({
    forwardedProps: { expectedThread: CHAT_THREAD_EXPECTATION.stored },
  });
  expect(refused).toHaveLength(1);
  expect(reads).toBe(1);
  expect(calls.accepted).toBe(0);
});

test("a send whose stream names no turn still shows a failed answer", async () => {
  answerSend = () => new Response("", { status: 200 });
  const { turn } = await openTurn(async () => false);

  await act(async () => {
    turn().send({ files: [], text: "Run now" }, () => undefined, "as-thread");
  });

  expect(turn().live?.answer.status).toBe("failed");
});

test.each([
  { name: "the person stops it", lose: "stop" },
  { name: "its stream breaks", lose: "break" },
] as const)(
  "a turn whose agent went silent no longer reads as silent once $name",
  async ({ lose }) => {
    const stream =
      Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    answerSend = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            stream.resolve(controller);
          },
        }),
        {
          headers: {
            "Content-Type": "text/event-stream",
            [CHAT_RESPONSE_HEADER.turnId]:
              "00000000-0000-7000-8000-0000000000b1",
          },
        },
      );
    // The server answers neither the stop nor where the turn stands yet.
    const unanswered = Promise.withResolvers<Response>();
    globalThis.fetch = Object.assign(async () => await unanswered.promise, {
      preconnect: () => undefined,
    });
    const { turn } = await openTurn(async () => false);
    await act(async () => {
      turn().send({ files: [], text: "Run now" }, () => undefined, "as-thread");
    });
    const controller = await stream.promise;
    const saySilent = (id: number, localRunNotices: readonly unknown[]) => {
      const silent = {
        type: "TEXT_MESSAGE_START",
        messageId: "answer",
        role: "assistant",
        metadata: { localRunNotices, localRunSilence: "silent" },
      };
      controller.enqueue(
        new TextEncoder().encode(
          `id: ${String(id)}\ndata: ${JSON.stringify(silent)}\n\n`,
        ),
      );
    };
    await act(async () => {
      saySilent(1, []);
    });
    expect(turn().live?.answer.localRunSilent).toBe(true);

    await act(async () => {
      if (lose === "stop") {
        turn().stop();
      } else {
        controller.close();
      }
    });
    expect(turn().live?.answer).toMatchObject({
      localRunSilent: false,
      status: "streaming",
    });
    if (lose === "break") {
      return;
    }

    // Already on its way when Stop was pressed: its notices still count.
    const notice = { kind: "config_warning" };
    await act(async () => {
      saySilent(2, [notice]);
    });
    expect(turn().live?.answer).toMatchObject({
      localRunNotices: [notice],
      localRunSilent: false,
      status: "streaming",
    });

    // A stop the server did not take leaves the run as it was.
    await act(async () => {
      unanswered.resolve(new Response(null, { status: 503 }));
    });
    await act(async () => {
      saySilent(3, [notice]);
    });
    expect(turn().live?.answer.localRunSilent).toBe(true);
  },
);
