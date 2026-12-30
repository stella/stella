import type { ReactNode } from "react";

import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import type {
  LawSuggestionComputerState,
  LawSuggestionComputerStore,
} from "@/state/law-suggestion-computer";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const Shown = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const unused = async () => await Promise.reject(new TypeError("unused"));

// Read the same text roles as the phone, including its settings sizes.
plugin({
  name: "settings-native-text",
  setup(build) {
    build.onResolve({ filter: /^@stll\/ui\/text$/u }, () => ({
      path: fileURLToPath(
        new URL(
          "../../../../packages/ui/src/components/text.native.tsx",
          import.meta.url,
        ),
      ),
    }));
  },
});

// The device's own modules, which only a phone has; the setting, its store and
// its changes are the app's. Tests load the web build of the shared parts,
// whose button takes no press, so a button's work is asked of the store.
void mock.module("react-native", () => ({
  AppState: {
    addEventListener: () => ({ remove: () => undefined }),
    currentState: "active",
  },
  Platform: { OS: "ios" },
  ScrollView: Shown,
  Text: Shown,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: Shown,
  useColorScheme: () => "light",
}));
void mock.module("expo", () => ({ requireOptionalNativeModule: () => null }));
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
  Paths: { document: "document" },
}));
void mock.module("expo-linking", () => ({
  createURL: (path: string) => `stella://${path}`,
}));
void mock.module("expo-notifications", () => ({
  setNotificationHandler: () => undefined,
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
const { LawSuggestionsOnComputerSetting } =
  await import("@/components/law-suggestions-on-computer-setting");
const { createLawSuggestionComputerStore } =
  await import("@/state/law-suggestion-computer");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");

const answerBody = v.object({
  answer: v.string(),
  revision: v.optional(v.nullable(v.string())),
});

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const SETTINGS = "/v1/organization-settings";
const text = messages.lawSuggestionsOnComputer;
const ORGANIZATION_OFF = messages.chat.localRun.stateOrganizationOff;
const AGENTS_OFF = messages.settings.betaRequiresFeatures.replace(
  "{features}",
  () => messages.settings.betaLocalAgents,
);

type ServerOptions = {
  state?: Partial<LawSuggestionComputerState>;
  /**
   * `missing`: a server from before the routes. `refused`: one that has them
   * and does not open them to the phone yet.
   */
  reads?: "answered" | "broken" | "missing" | "read-only" | "refused";
};

/** How the server refuses the phone a route that is not on its list. */
const refused = () =>
  new Response(null, {
    status: 403,
    headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope"' },
  });
const ANSWER_PATHS = ["/my-law-suggestions", "/my-law-suggestions/stop"];

/** The server's rules: agreeing names the last revision, stopping an agreement. */
const createServer = ({ state, reads = "answered" }: ServerOptions) => {
  const stored: {
    reads: NonNullable<ServerOptions["reads"]>;
    state: LawSuggestionComputerState;
    /** What happens once a write is stored, before its answer arrives. */
    onStored: () => void;
  } = {
    onStored: () => undefined,
    reads,
    state: {
      organization: "on",
      agentsOnComputer: "on",
      answer: "never_asked",
      pausedUntil: null,
      running: "idle",
      revision: null,
      ...state,
    },
  };
  const writes: { path: string; body: unknown }[] = [];
  const save = (changed: Partial<LawSuggestionComputerState>) => {
    stored.state = {
      ...stored.state,
      ...changed,
      revision: `revision-${writes.length}`,
    };
    const answer = Response.json(stored.state);
    stored.onStored();
    return answer;
  };
  const conflict = () =>
    Response.json({ code: API_VERSION_CONFLICT_ERROR_CODE }, { status: 409 });
  const fetch: Fetch = async (input, init) => {
    const path = input.replace(`${SESSION.serverUrl}${SETTINGS}`, "");
    if (stored.reads === "refused" || !ANSWER_PATHS.includes(path)) {
      return refused();
    }
    if (stored.reads === "missing") {
      return Response.json({ message: "Not found" }, { status: 404 });
    }
    if (
      stored.reads === "broken" ||
      (stored.reads === "read-only" && init?.method === "POST")
    ) {
      return Response.json({ message: "Unavailable" }, { status: 500 });
    }
    if (init?.method !== "POST") {
      return Response.json(stored.state);
    }
    if (path === "/my-law-suggestions/stop") {
      writes.push({ path, body: init.body });
      return stored.state.answer === "agreed"
        ? save({ running: "idle", pausedUntil: "2126-11-04T00:00:00.000Z" })
        : conflict();
    }
    const body = v.parse(answerBody, await new Request(input, init).json());
    writes.push({ path, body });
    if (body.answer === "declined") {
      return save({ answer: "declined", running: "idle" });
    }
    return body.revision === stored.state.revision
      ? save({ answer: "agreed", pausedUntil: null })
      : conflict();
  };
  return { fetch, stored, writes };
};

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** What the user stream does once it says the state changed. */
const Stream = () => {
  const changed = useChanged();
  return (
    <button
      data-stream
      onClick={() => changed("lawSuggestions")}
      type="button"
    />
  );
};

/** Opens the setting as the settings screen does, on a fresh store. */
const open = async (options: ServerOptions = {}) => {
  await unmount();
  const server = createServer(options);
  const sessions = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const source = createAccessTokenSource({
    fetch: server.fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: sessions.generation(),
    store: sessions,
  });
  const created = createLawSuggestionComputerStore({
    fetch: server.fetch,
    source,
  });
  /** What the setting asked of the store and is still on its way. */
  const asked: Promise<void>[] = [];
  const track = async (work: Promise<void>) => {
    asked.push(work);
    await work;
  };
  const store: LawSuggestionComputerStore = {
    ...created,
    change: async (change) => await track(created.change(change)),
    refresh: async () => await track(created.refresh()),
    retry: async () => await track(created.retry()),
  };
  const settle = async () =>
    await act(async () => {
      await Promise.all(asked.splice(0));
    });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <SessionProvider>
          <ChangesProvider>
            <Stream />
            <LawSuggestionsOnComputerSetting store={store} />
          </ChangesProvider>
        </SessionProvider>
      </IntlProvider>,
    );
  });
  await settle();
  const control = () => container.querySelector<HTMLElement>('[role="switch"]');
  const click = async (element: HTMLElement | null | undefined) => {
    expect(element).toBeTruthy();
    await act(async () => {
      element?.click();
    });
    await settle();
  };
  const stream = () => container.querySelector<HTMLElement>("[data-stream]");
  return {
    ...server,
    announce: async () => await click(stream()),
    /** Announces it while the phone is in the middle of something. */
    announceNow: () => stream()?.click(),
    shown: () => container.textContent,
    isOn: () => control()?.getAttribute("aria-checked"),
    isDisabled: () =>
      control()?.hasAttribute("disabled") === true ||
      control()?.getAttribute("aria-disabled") === "true",
    press: async () => await click(control()),
    /** The button is there, and what it asks of the store is done. */
    pressButton: async (label: string, ask: "retry" | "stop") => {
      expect(
        [...container.querySelectorAll("button")].map(
          (button) => button.textContent,
        ),
      ).toContain(label);
      await act(
        async () =>
          await (ask === "retry" ? store.retry() : store.change("stop")),
      );
    },
  };
};

test("the phone turns it on with the revision it read, off, and on again", async () => {
  const phone = await open();
  expect(phone.shown()).toContain(text.title);
  expect(phone.shown()).toContain(text.description);
  expect(phone.isOn()).toBe("false");

  await phone.press();
  expect(phone.isOn()).toBe("true");
  await phone.press();
  expect(phone.isOn()).toBe("false");
  const { revision } = phone.stored.state;
  await phone.press();
  expect(phone.isOn()).toBe("true");
  expect(phone.writes).toEqual([
    {
      path: "/my-law-suggestions",
      body: { answer: "agreed", revision: null },
    },
    { path: "/my-law-suggestions", body: { answer: "declined" } },
    { path: "/my-law-suggestions", body: { answer: "agreed", revision } },
  ]);
});

test("a suggestion that begins while the settings are open can be stopped", async () => {
  const phone = await open({
    state: { answer: "agreed", revision: "stored" },
  });
  expect(phone.shown()).not.toContain(text.running);

  phone.stored.state = { ...phone.stored.state, running: "running" };
  await phone.announce();
  expect(phone.shown()).toContain(text.running);

  await phone.pressButton(messages.chat.stop, "stop");
  expect(phone.shown()).not.toContain(text.running);
  expect(phone.shown()).toContain(text.stopped);
  expect(phone.isOn()).toBe("true");
});

test.each<{
  name: string;
  options: ServerOptions;
  declined: "shown" | "left out";
  reason: string;
}>([
  {
    name: "the organization turned suggestions off",
    options: { state: { organization: "off" } },
    declined: "left out",
    reason: ORGANIZATION_OFF,
  },
  {
    name: "the organization keeps AI off members' computers",
    options: { state: { agentsOnComputer: "organization_off" } },
    declined: "left out",
    reason: ORGANIZATION_OFF,
  },
  {
    name: "agents on the computer are off",
    options: { state: { agentsOnComputer: "off" } },
    declined: "shown",
    reason: AGENTS_OFF,
  },
])(
  "while $name it can be turned off, not on",
  async ({ declined, options, reason }) => {
    const off = await open({
      ...options,
      state: { ...options.state, answer: "declined" },
    });
    if (declined === "left out") {
      expect(off.shown()).not.toContain(text.title);
    } else {
      expect(off.shown()).toContain(reason);
      expect(off.isDisabled()).toBe(true);
    }

    const agreed = await open({
      ...options,
      state: { ...options.state, answer: "agreed", revision: "stored" },
    });
    expect(agreed.shown()).toContain(reason);
    expect(agreed.isDisabled()).toBe(false);
    await agreed.press();
    expect(agreed.stored.state.answer).toBe("declined");
  },
);

test("a server that does not say what is off claims nothing and stops nothing", async () => {
  const phone = await open({
    state: { agentsOnComputer: undefined, organization: undefined },
  });
  expect(phone.shown()).not.toContain(AGENTS_OFF);
  expect(phone.shown()).not.toContain(ORGANIZATION_OFF);
  await phone.press();
  expect(phone.isOn()).toBe("true");
});

test("an answer changed in the browser is shown instead of overwritten", async () => {
  const phone = await open();
  phone.stored.state = {
    ...phone.stored.state,
    answer: "declined",
    revision: "from-the-browser",
  };
  await phone.press();
  expect(phone.isOn()).toBe("false");
  expect(phone.stored.state.revision).toBe("from-the-browser");
  expect(phone.shown()).not.toContain(
    messages.notifications.preferences.saveFailed,
  );
});

test("a failed read says so and can be tried again; a failed change says so and keeps the switch", async () => {
  const phone = await open({ reads: "broken" });
  expect(phone.shown()).toContain(messages.chat.localRun.output.loadFailed);
  phone.stored.reads = "answered";
  await phone.pressButton(messages.errors.reload, "retry");
  expect(phone.isOn()).toBe("false");

  phone.stored.reads = "read-only";
  await phone.press();
  expect(phone.isOn()).toBe("false");
  expect(phone.shown()).toContain(
    messages.notifications.preferences.saveFailed,
  );
});

test.each(["missing", "refused"] as const)(
  "a server whose routes are %s shows nothing",
  async (reads) => {
    const phone = await open({ reads });
    expect(phone.shown()).toBe("");
  },
);

test("a suggestion that begins before the answer to a change arrives is shown", async () => {
  const phone = await open();
  phone.stored.onStored = () => {
    phone.stored.state = { ...phone.stored.state, running: "running" };
    phone.announceNow();
  };
  await phone.press();
  expect(phone.isOn()).toBe("true");
  expect(phone.shown()).toContain(text.running);
});

test("a change whose answer was lost, but which the server stored, is no failure", async () => {
  const phone = await open();
  phone.stored.onStored = () => {
    throw new TypeError("Network request failed");
  };
  await phone.press();
  expect(phone.isOn()).toBe("true");
  expect(phone.shown()).not.toContain(
    messages.notifications.preferences.saveFailed,
  );

  phone.stored.state = { ...phone.stored.state, running: "running" };
  await phone.announce();
  await phone.pressButton(messages.chat.stop, "stop");
  expect(phone.shown()).toContain(text.stopped);
  expect(phone.shown()).not.toContain(
    messages.notifications.preferences.saveFailed,
  );
});

test("a pause whose time has passed is not shown", async () => {
  const phone = await open({
    state: {
      answer: "agreed",
      pausedUntil: "2026-11-04T00:00:00.000Z",
      revision: "stored",
    },
  });
  expect(phone.isOn()).toBe("true");
  expect(phone.shown()).not.toContain(text.stopped);
});
