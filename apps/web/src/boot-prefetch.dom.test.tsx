import { act } from "react";
import { createRoot } from "react-dom/client";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({
  url: "http://localhost:3000/chat",
  settings: {
    enableJavaScriptEvaluation: true,
    // Only the test's own marker scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
});

const {
  AUTH_REQUEST_TIMEOUT_MS,
  discardBootPrefetch,
  sessionReadUrl,
  takeBootPrefetch,
} = await import("@/boot-prefetch");
const { bootSessionScriptProps, documentBootSessionScript } =
  await import("@/boot/session-read-script");
const { fetchSession } = await import("@/lib/auth-queries");
const { browserAuthBaseUrl } = await import("@/lib/api-origins");
const { installSessionChangeListener } =
  await import("@/lib/account/session-change-listener");
const { SESSION_CHANGE, SESSION_CHANNEL_NAME, SESSION_SIGNAL_KEY } =
  await import("@/lib/account/session-signal");

/**
 * The document's early session read stands in for the auth client's own
 * request, so a stale or foreign response must never reach a session read
 * that would not have received it, and waiting on it must never cost more
 * than the read's own request would. Each guard gets a test against the real
 * auth client and the script the document runs.
 */

const HANDOFF_SCRIPT = readFileSync(
  path.join(import.meta.dir, "..", "public", "handoff-init.js"),
  "utf-8",
);
const SESSION = { session: { id: "session-1" }, user: { id: "user-1" } };
const SESSION_URL = sessionReadUrl(browserAuthBaseUrl());

type SentRequest = { url: string; init: RequestInit | undefined };

const answer = async () => await Promise.resolve(Response.json(SESSION));
/** A request that never answers, and rejects as fetch does when aborted. */
const stall = async ({ init }: SentRequest) =>
  await new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => {
      const reason: unknown = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new DOMException("The request was aborted", "AbortError"),
      );
    });
  });

let sent: SentRequest[] = [];
let respond: (request: SentRequest) => Promise<Response> = answer;

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = {
      url: input instanceof Request ? input.url : String(input),
      init,
    };
    sent.push(request);
    return await respond(request);
  },
  { preconnect: () => undefined },
);

afterEach(() => {
  discardBootPrefetch();
  // Each test is a fresh document.
  globalThis.stellaBootSession = undefined;
  globalThis.hasStellaHandoff = undefined;
  globalThis.takeStellaHandoff = undefined;
  globalThis.location.hash = "";
  sent = [];
  respond = answer;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const dataset = (props: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(props).flatMap(([name, value]) =>
      name.startsWith("data-")
        ? [
            [
              name
                .slice("data-".length)
                .replaceAll(/-([a-z])/gu, (_, letter: string) =>
                  letter.toUpperCase(),
                ),
              String(value),
            ],
          ]
        : [],
    ),
  );

/** A clock the test advances by hand: no real timer ever runs. */
const manualClock = () => {
  const armed: { ms: number; fire: () => void; cleared: boolean }[] = [];
  const setTimer = (fire: () => void, ms: number) => {
    armed.push({ ms, fire, cleared: false });
    return armed.length - 1;
  };
  const clearTimer = (handle: number | undefined) => {
    const timer = handle === undefined ? undefined : armed.at(handle);
    if (timer) {
      timer.cleared = true;
    }
  };
  return {
    armed,
    setTimer,
    clearTimer,
    /** The `startTimer` a session read takes. */
    startTimer: (fire: () => void, ms: number) => {
      const handle = setTimer(fire, ms);
      return () => clearTimer(handle);
    },
  };
};

/**
 * The document's view of other tabs: the session-change notes they send,
 * by channel or, in a browser without channels, as storage events.
 */
const otherTabs = (transport: "channel" | "storage") => {
  let listener: ((event: unknown) => void) | undefined;
  const channels: string[] = [];
  const globals =
    transport === "channel"
      ? {
          BroadcastChannel: class {
            constructor(name: string) {
              channels.push(name);
            }
            addEventListener(_type: string, onMessage: () => void) {
              listener = onMessage;
            }
            close() {
              listener = undefined;
            }
          },
        }
      : {
          addEventListener: (
            type: string,
            onStorage: (event: unknown) => void,
          ) => {
            listener = type === "storage" ? onStorage : listener;
          },
          removeEventListener: () => {
            listener = undefined;
          },
        };
  return {
    globals,
    channels,
    listening: () => listener !== undefined,
    signalSessionChange: () => {
      listener?.({ key: SESSION_SIGNAL_KEY, newValue: "{}" });
    },
  };
};

const SIGNAL_TRANSPORTS: readonly Parameters<typeof otherTabs>[0][] = [
  "channel",
  "storage",
];

type DocumentScriptOptions = {
  data?: Record<string, string | undefined>;
  clock?: ReturnType<typeof manualClock>;
  tabs?: ReturnType<typeof otherTabs>;
};

/**
 * Runs the document's inline script as the parser does, in a context that
 * holds only browser globals: a reference to a module binding would fail
 * here as it would in the document.
 */
const runDocumentScript = ({
  data = {},
  clock = manualClock(),
  tabs = otherTabs("channel"),
}: DocumentScriptOptions = {}) => {
  const props = bootSessionScriptProps({
    sessionUrl: SESSION_URL,
    acceptLanguage: "en",
  });
  runInNewContext(props.dangerouslySetInnerHTML.__html, {
    document: {
      currentScript: { dataset: { ...dataset(props), ...data } },
    },
    // The document's globals the script reads and writes.
    get stellaBootSession() {
      return globalThis.stellaBootSession;
    },
    set stellaBootSession(state) {
      globalThis.stellaBootSession = state;
    },
    get hasStellaHandoff() {
      return globalThis.hasStellaHandoff;
    },
    location: globalThis.location,
    fetch: globalThis.fetch,
    AbortController,
    DOMException,
    URLSearchParams,
    Number,
    setTimeout: clock.setTimer,
    clearTimeout: clock.clearTimer,
    ...tabs.globals,
  });
  return clock;
};

const runHandoffScript = () => {
  runInNewContext(HANDOFF_SCRIPT, { window: globalThis, URL, URLSearchParams });
};

const pendingRead = () => {
  const state = globalThis.stellaBootSession;
  return state?.status === "pending" ? state : undefined;
};

/** The early request a session read is handed; it settles as the read does. */
const earlyRequest = async (reading: ReturnType<typeof takeBootPrefetch>) => {
  const result = await reading;
  return result.type === "early"
    ? await result.request
    : panic(`The session read was told to ${result.type}`);
};

/** The parts of a request the network sees. */
const onTheWire = ({ url, init }: SentRequest) => ({
  url,
  method: init?.method ?? "GET",
  credentials: init?.credentials,
  cache: init?.cache,
  mode: init?.mode,
  redirect: init?.redirect,
  // No body either way: better-fetch passes null, the script leaves it out.
  body: init?.body ?? null,
  // A Headers iterator yields lowercased names in sorted order.
  headers: [...new Headers(init?.headers)],
});

describe("boot session read", () => {
  test("the document sends the auth client's own session request", async () => {
    runDocumentScript();
    // A later document whose script did not run: the client sends its own.
    globalThis.stellaBootSession = undefined;
    await fetchSession();

    expect(sent).toHaveLength(2);
    const [early, client] = sent.map(onTheWire);
    expect(early).toEqual(client);
    expect(early?.credentials).toBe("include");
  });

  test("the first session read takes the early response, once", async () => {
    runDocumentScript();

    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(1);
    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(2);
  });

  test("a read before the script ran sends its own request at once, and the late script sends nothing", async () => {
    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(1);

    runDocumentScript();
    expect(sent).toHaveLength(1);
    expect(pendingRead()).toBeUndefined();
  });

  test("a script React inserts on the client never runs", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const marker = "data-boot-script-ran";
    const markRun = `document.documentElement.setAttribute("${marker}", "")`;
    // The control: a script element the page inserts itself does run here.
    const inserted = document.createElement("script");
    inserted.textContent = markRun;
    document.head.append(inserted);
    expect(document.documentElement.hasAttribute(marker)).toBe(true);
    document.documentElement.removeAttribute(marker);
    inserted.remove();

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <>
          <script
            // safe-html: the test's own constant marker script.
            dangerouslySetInnerHTML={{ __html: markRun }}
          />
          <script
            {...bootSessionScriptProps({
              sessionUrl: SESSION_URL,
              acceptLanguage: "en",
            })}
          />
        </>,
      );
      await Promise.resolve();
    });

    expect(container.querySelectorAll("script")).toHaveLength(2);
    expect(document.documentElement.hasAttribute(marker)).toBe(false);
    expect(globalThis.stellaBootSession).toBeUndefined();
    expect(sent).toHaveLength(0);
    root.unmount();
    container.remove();
  });

  test.each([
    ["no language", { acceptLanguage: undefined }],
    ["an empty language", { acceptLanguage: "" }],
    ["no session URL", { sessionUrl: undefined }],
    ["no budget", { timeoutMs: undefined }],
    ["a budget that is not a number", { timeoutMs: "soon" }],
  ] as const)("the script sends nothing with %s", (_, data) => {
    runDocumentScript({ data });

    expect(sent).toHaveLength(0);
    expect(globalThis.stellaBootSession).toBeUndefined();
  });

  test("the script arms its abort timer and clears it when the request settles", async () => {
    const clock = runDocumentScript();

    expect(clock.armed.map(({ ms }) => ms)).toEqual([AUTH_REQUEST_TIMEOUT_MS]);
    expect(clock.armed.at(0)?.cleared).toBe(false);
    await pendingRead()?.outcome;
    expect(clock.armed.at(0)?.cleared).toBe(true);
  });

  test("a failed early read falls back to the session request", async () => {
    respond = async () => {
      respond = answer;
      return await Promise.reject(new TypeError("Network unavailable"));
    };
    runDocumentScript();

    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(2);
  });

  test("a stalled early read holds the session read one budget from its ask, then fails it without a second request", async () => {
    respond = stall;
    runDocumentScript();
    const early = pendingRead();
    const readClock = manualClock();

    const reading = takeBootPrefetch(SESSION_URL, {
      startTimer: readClock.startTimer,
    });
    expect(readClock.armed.map(({ ms }) => ms)).toEqual([
      AUTH_REQUEST_TIMEOUT_MS,
    ]);
    readClock.armed.at(0)?.fire();

    expect(await rejectionOf(earlyRequest(reading))).toMatchObject({
      name: "TimeoutError",
    });
    expect(early?.controller.signal.aborted).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("an early read that times out on its own fails the session read without a second request", async () => {
    respond = stall;
    const scriptClock = runDocumentScript();
    const readClock = manualClock();

    const reading = takeBootPrefetch(SESSION_URL, {
      startTimer: readClock.startTimer,
    });
    scriptClock.armed.at(0)?.fire();

    expect(await rejectionOf(earlyRequest(reading))).toMatchObject({
      name: "TimeoutError",
    });
    expect(readClock.armed.at(0)?.cleared).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("an early read that ran out of its budget before any read took it leaves the read its own request", async () => {
    respond = async (request) => {
      respond = answer;
      return await stall(request);
    };
    const scriptClock = runDocumentScript();
    scriptClock.armed.at(0)?.fire();

    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(2);
  });

  test("an aborted caller is not held by the early read", async () => {
    respond = stall;
    runDocumentScript();
    const caller = new AbortController();
    const reason = new DOMException("Navigated away", "AbortError");

    const reading = takeBootPrefetch(SESSION_URL, {
      signal: caller.signal,
      startTimer: manualClock().startTimer,
    });
    caller.abort(reason);

    expect(await rejectionOf(earlyRequest(reading))).toBe(reason);
    expect(sent).toHaveLength(1);
  });

  test("a pending handoff sends nothing, before or after handoff-init.js runs", () => {
    globalThis.location.hash = "#sh=handoff-code";
    runDocumentScript();
    runHandoffScript();
    runDocumentScript();

    expect(globalThis.hasStellaHandoff?.()).toBe(true);
    expect(sent).toHaveLength(0);
    expect(globalThis.stellaBootSession).toBeUndefined();
  });

  test("a cookie-cache bypass sends its own request and voids the early read", async () => {
    runDocumentScript();
    const early = pendingRead();

    await fetchSession({ bypassCookieCache: true });
    expect(sent).toHaveLength(2);
    expect(
      new URL(sent.at(1)?.url ?? "").searchParams.get("disableCookieCache"),
    ).toBe("true");
    expect(early?.controller.signal.aborted).toBe(true);

    await fetchSession();
    expect(sent).toHaveLength(3);
  });

  test("an auth mutation ends a session read's wait on the early response at once", async () => {
    respond = stall;
    runDocumentScript();
    const readClock = manualClock();

    // Taking the slot is synchronous; the read then waits on the response.
    const reading = takeBootPrefetch(SESSION_URL, {
      startTimer: readClock.startTimer,
    });
    discardBootPrefetch();

    expect(await reading).toEqual({ type: "send" });
    expect(readClock.armed.at(0)?.cleared).toBe(true);
  });

  test("an auth mutation before the script runs keeps it from sending", () => {
    discardBootPrefetch();
    runDocumentScript();

    expect(sent).toHaveLength(0);
  });

  test("a session change before the first read sends a fresh request", async () => {
    runDocumentScript();
    const early = pendingRead();
    let signalChange = () => {};
    let freshRead: (request: SentRequest) => void = () => {};
    const fresh = new Promise<SentRequest>((resolve) => {
      freshRead = resolve;
    });
    respond = async (request) => {
      freshRead(request);
      return await answer();
    };
    installSessionChangeListener(new QueryClient(), {
      endPage: () => undefined,
      listen: (onSignal) => {
        signalChange = () => {
          onSignal(SESSION_CHANGE.updated);
        };
        return () => {};
      },
      onRestore: () => () => {},
      isHidden: () => false,
      onVisible: () => () => {},
      reloadDocument: () => {},
    });

    signalChange();

    expect((await fresh).url).toBe(SESSION_URL);
    expect(sent).toHaveLength(2);
    expect(early?.controller.signal.aborted).toBe(true);
  });

  test.each(SIGNAL_TRANSPORTS)(
    "another tab's session change before the application listens closes the early read (%s)",
    async (transport) => {
      const tabs = otherTabs(transport);
      runDocumentScript({ tabs });
      const early = pendingRead();

      tabs.signalSessionChange();

      expect(pendingRead()).toBeUndefined();
      expect(early?.controller.signal.aborted).toBe(true);
      expect(tabs.listening()).toBe(false);
      expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
      expect(sent).toHaveLength(2);
    },
  );

  test("the script listens on the application's session channel until the read is taken", async () => {
    const tabs = otherTabs("channel");
    runDocumentScript({ tabs });

    expect(tabs.channels).toEqual([SESSION_CHANNEL_NAME]);
    expect(tabs.listening()).toBe(true);
    await fetchSession();
    expect(tabs.listening()).toBe(false);
  });

  test("public documents and a cross-origin auth API start no read", () => {
    expect(
      documentBootSessionScript({ pathname: "/law", acceptLanguage: "en" }),
    ).toBeUndefined();
    // The test deployment calls the API on its own origin, not the app's.
    expect(
      documentBootSessionScript({ pathname: "/chat", acceptLanguage: "en" }),
    ).toBeUndefined();
  });
});
