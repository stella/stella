import type { ReactNode } from "react";

import { afterAll, afterEach, expect, mock, test } from "bun:test";

import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { useMountEffect } from "@stll/ui/effects";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";

registerDomEnvironment({ url: "http://localhost:3000/" });

const THREAD_ID = "00000000-0000-7000-8000-0000000000a1";

const Shown = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const Nothing = () => null;
const unused = async () => await Promise.reject(new TypeError("unused"));

// The device's own modules, which only a phone has; the thread and all it
// shows are the app's.
const appStateListeners = new Set<(state: string) => void>();
void mock.module("react-native", () => ({
  ActionSheetIOS: {},
  Alert: {},
  AppState: {
    addEventListener: (_type: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
    currentState: "active",
  },
  FlatList: Nothing,
  Image: Nothing,
  Linking: {},
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values["ios"],
  },
  RefreshControl: Nothing,
  ScrollView: Shown,
  Share: {},
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: Shown,
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ height: 800, width: 400 }),
}));
void mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
void mock.module("react-native-svg", () => ({
  default: Nothing,
  Circle: Nothing,
  ClipPath: Nothing,
  Defs: Nothing,
  Ellipse: Nothing,
  G: Nothing,
  Line: Nothing,
  LinearGradient: Nothing,
  Path: Nothing,
  Polygon: Nothing,
  Polyline: Nothing,
  RadialGradient: Nothing,
  Rect: Nothing,
  Stop: Nothing,
  Svg: Nothing,
}));
void mock.module("@expo/vector-icons/createIconSet", () => ({
  default: () => Nothing,
}));
void mock.module("expo", () => ({
  requireNativeView: () => Nothing,
  requireOptionalNativeModule: () => null,
}));
void mock.module("expo-asset", () => ({ Asset: {} }));
void mock.module("expo-audio", () => ({
  AudioQuality: {},
  IOSOutputFormat: {},
  requestRecordingPermissionsAsync: unused,
  setAudioModeAsync: unused,
  useAudioRecorder: () => ({}),
  useAudioRecorderState: () => ({ isRecording: false }),
}));
void mock.module("expo-constants", () => ({
  default: { expoConfig: { extra: { variant: "development" } } },
}));
void mock.module("expo-crypto", () => ({
  AESEncryptionKey: {},
  AESKeySize: {},
  AESSealedData: {},
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  aesDecryptAsync: unused,
  aesEncryptAsync: unused,
  digest: unused,
  digestStringAsync: async (_algorithm: string, content: string) => content,
  getRandomBytes: (size: number) => new Uint8Array(size),
  randomUUID: () => crypto.randomUUID(),
}));
void mock.module("expo-document-picker", () => ({ getDocumentAsync: unused }));
/** A device that keeps no file yet. */
class NoEntry {
  readonly exists = false;
  create() {
    return undefined;
  }
  list() {
    return [];
  }
  write() {
    return undefined;
  }
}
void mock.module("expo-file-system", () => ({
  Directory: NoEntry,
  File: NoEntry,
  FileMode: {},
  Paths: { cache: "cache", document: "document" },
}));
void mock.module("expo-glass-effect", () => ({ GlassView: Shown }));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
}));
void mock.module("expo-router", () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  Stack: { Screen: Nothing },
  useGlobalSearchParams: () => ({}),
  useRouter: () => ({}),
  useSegments: () => [],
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
void mock.module("expo/fetch", () => ({ fetch: unused }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionProvider } = await import("@/connection/session-provider");
const { ChangesProvider, useChanged } = await import("@/components/changes");
const { ChatThreadView } = await import("@/components/chat-thread-view");
const {
  EarlierVersionComments,
  MessageComments,
  ThreadCommentsProvider,
  ThreadCommentsStatus,
} = await import("@/components/thread-comments");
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

test("a new chat left open shows where it starts by now once the app is back", async () => {
  const server: { runTarget: ChatRunTarget } = { runTarget: CODEX };
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        messages: [],
        olderCursor: null,
        activeTurnId: null,
        usedAnonymization: false,
        access: { type: "owner", sharing: "private" },
        authorship: { type: "owner" },
        runTarget: server.runTarget,
        runTargetSource: "last_choice",
      }),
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
            <ChatThreadView
              dictated={undefined}
              fresh
              matterId={undefined}
              shareId={undefined}
              source={source}
              threadId={THREAD_ID}
            />
          </IntlProvider>
        </ChangesProvider>
      </SessionProvider>,
    );
  });
  expect(container.textContent).toContain("Runs on: Your computer, Codex");

  server.runTarget = { kind: "cloud", approvals: "ask" };
  for (const state of ["background", "active"]) {
    await act(async () => {
      for (const listener of appStateListeners) {
        listener(state);
      }
    });
  }
  expect(container.textContent).toContain("Runs on: Cloud");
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
