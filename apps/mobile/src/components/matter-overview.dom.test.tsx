import type { ReactNode } from "react";

import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";

registerDomEnvironment({ url: "http://localhost:3000/" });

type NativeProps = {
  children?: ReactNode;
  onPress?: () => void;
};
const Shown = ({ children }: NativeProps) => <div>{children}</div>;
const Pressed = ({ children, onPress }: NativeProps) => (
  <button onClick={onPress} type="button">
    {children}
  </button>
);
const Nothing = () => null;
const unused = async () => await Promise.reject(new TypeError("unused"));

class NoEntry {
  readonly exists = false;
}

const opened: unknown[] = [];

// The phone's bundler picks the native list behind this name; bun, the web's.
plugin({
  name: "native-list",
  setup: (build) => {
    build.onResolve({ filter: /^@stll\/ui\/list$/u }, () => ({
      path: fileURLToPath(
        new URL(
          "../../../../packages/ui/src/components/list.native.tsx",
          import.meta.url,
        ),
      ),
    }));
  },
});

// The device's own modules, which only a phone has; the overview and all it
// shows are the app's.
void mock.module("react-native", () => ({
  ActivityIndicator: Nothing,
  Alert: {},
  Animated: { Value: NoEntry, View: Shown },
  AppState: {
    addEventListener: () => ({ remove: () => undefined }),
    currentState: "active",
  },
  I18nManager: { isRTL: false },
  Image: Nothing,
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values["ios"],
  },
  Pressable: Pressed,
  RefreshControl: Nothing,
  ScrollView: Shown,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: Shown,
  View: Shown,
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 400 }),
}));
void mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
void mock.module("react-native-screens", () => ({}));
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
void mock.module("expo-file-system", () => ({
  Directory: NoEntry,
  File: NoEntry,
  FileMode: {},
  Paths: { cache: "cache", document: "document" },
}));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
}));
void mock.module("expo-router", () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  Link: Object.assign(Shown, {
    Menu: Nothing,
    MenuAction: Nothing,
    Preview: Nothing,
    Trigger: Shown,
  }),
  Stack: { Screen: Nothing },
  useGlobalSearchParams: () => ({}),
  useRouter: () => ({ push: (place: unknown) => opened.push(place) }),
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
const { ChangesProvider } = await import("@/components/changes");
const { RoleProvider } = await import("@/components/role");
const { SelectionProvider } = await import("@/components/selection");
const { MatterOverview } = await import("@/components/matter-overview");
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
  opened.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const task = (name: string, dueDate: string | null) => ({
  dueDate,
  id: name,
  matterId: "m1",
  matterName: "Harbour lease",
  name,
  status: "open",
  updatedAt: "2026-10-01T08:00:00.000Z",
});

const DOCUMENT = {
  createdAt: "2026-10-01T08:00:00.000Z",
  entityId: "lease",
  fields: [
    {
      content: { fileName: "Lease.pdf", mimeType: PDF_MIME_TYPE, type: "file" },
      propertyId: "files",
    },
  ],
  kind: "document",
  name: "Lease.pdf",
  updatedAt: "2026-10-20T08:00:00.000Z",
};

/** The overview of a matter whose server answers with these. */
const showOverview = async ({
  documents,
  tasks,
}: {
  documents: Response;
  tasks: Response;
}) => {
  const answer = (url: string) => {
    if (url.includes("/v1/tasks")) {
      return tasks.clone();
    }
    if (url.includes("/v1/properties/")) {
      return Response.json([
        { content: { type: "file" }, id: "files", name: "File" },
      ]);
    }
    return documents.clone();
  };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) =>
      answer(input instanceof Request ? input.url : String(input)),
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
        <RoleProvider>
          <SelectionProvider>
            <ChangesProvider>
              <IntlProvider locale="en" messages={messages} timeZone="UTC">
                <MatterOverview source={source} workspaceId="m1" />
              </IntlProvider>
            </ChangesProvider>
          </SelectionProvider>
        </RoleProvider>
      </SessionProvider>,
    );
  });
  return container;
};

/** What a person reads: a file's name carries unseen marks of where it breaks. */
const shownText = (container: HTMLElement): string =>
  container.textContent.replaceAll("\u200B", "");

const items = (list: unknown[]) =>
  Response.json({ items: list, nextCursor: null });

const press = async (container: HTMLElement, label: string, index: number) => {
  const button = [...container.querySelectorAll("button")]
    .filter(({ textContent }) => textContent === label)
    .at(index);
  await act(async () => {
    button?.click();
  });
};

const TASKS = {
  pathname: "/matter/[workspaceId]/tasks",
  params: { workspaceId: "m1" },
};
const FILES = {
  pathname: "/matter/[workspaceId]/files",
  params: { filter: "documents", workspaceId: "m1" },
};

test("the next deadline leads, then the other tasks and the documents", async () => {
  const shown = await showOverview({
    documents: items([DOCUMENT]),
    tasks: items([
      task("File the defence", "2026-10-28"),
      task("Collect the annexes", null),
    ]),
  });
  const text = shownText(shown);
  const order = [
    "File the defence",
    messages.matter.tasks,
    "Collect the annexes",
    messages.matter.recentDocuments,
    "Lease.pdf",
  ].map((part) => text.indexOf(part));
  expect(order).not.toContain(-1);
  expect(order).toEqual(order.toSorted((a, b) => a - b));
});

test.each([
  ["no open task", []],
  ["one task, shown large", [task("File the defence", "2026-10-28")]],
])("all tasks and all files stay one tap away: %s", async (_name, tasks) => {
  const shown = await showOverview({
    documents: items([]),
    tasks: items(tasks),
  });
  expect(shownText(shown)).toContain(messages.matter.noDocuments);
  expect(shown.textContent.includes(messages.tasks.emptyTitle)).toBe(
    tasks.length === 0,
  );
  await press(shown, messages.matter.showAll, 0);
  await press(shown, messages.matter.showAll, 1);
  expect(opened).toEqual([TASKS, FILES]);
});

const refused = () => Response.json({ message: "no" }, { status: 500 });

test("failed tasks say so and leave the documents and both ways on", async () => {
  const shown = await showOverview({
    documents: items([DOCUMENT]),
    tasks: refused(),
  });
  expect(shownText(shown)).toContain(messages.matter.loadFailed);
  expect(shownText(shown)).not.toContain(messages.tasks.emptyTitle);
  expect(shownText(shown)).toContain("Lease.pdf");
  await press(shown, messages.matter.showAll, 0);
  await press(shown, messages.matter.showAll, 1);
  expect(opened).toEqual([TASKS, FILES]);
});

test("nothing loaded is one failure, said once", async () => {
  const shown = await showOverview({ documents: refused(), tasks: refused() });
  expect(shown.textContent.split(messages.matter.loadFailed)).toHaveLength(2);
  expect(shownText(shown)).not.toContain(messages.matter.noDocuments);
});
