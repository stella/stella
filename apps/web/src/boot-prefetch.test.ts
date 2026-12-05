import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

const {
  bootSessionScriptProps,
  discardBootPrefetch,
  documentBootSessionScript,
  sessionReadUrl,
  takeBootPrefetch,
} = await import("@/boot-prefetch");
const { fetchSession } = await import("@/lib/auth-queries");
const { browserAuthBaseUrl } = await import("@/lib/api-origins");

/**
 * The document's early session read stands in for the auth client's own
 * request, so a stale or foreign response must never reach a session read
 * that would not have received it. Each guard gets a test against the real
 * auth client and the script the document runs.
 */

const SCRIPT = readFileSync(
  path.join(import.meta.dir, "..", "public", "session-prefetch-init.js"),
  "utf-8",
);
const SESSION = { session: { id: "session-1" }, user: { id: "user-1" } };

type SentRequest = { url: string; init: RequestInit | undefined };

let sent: SentRequest[] = [];
let respond: (request: SentRequest) => Promise<Response> = async () =>
  await Promise.resolve(Response.json(SESSION));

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
  respond = async () => await Promise.resolve(Response.json(SESSION));
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const dataset = (props: Record<string, string>) =>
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
              value,
            ],
          ]
        : [],
    ),
  );

const HANDOFF_SCRIPT = readFileSync(
  path.join(import.meta.dir, "..", "public", "handoff-init.js"),
  "utf-8",
);

type DocumentReadyState = "loading" | "interactive" | "complete";

/**
 * Runs the document's async script as the browser would: during parsing at
 * boot, or after the document has loaded when React inserts it on a client
 * navigation.
 */
const runDocumentScript = (readyState: DocumentReadyState = "loading") => {
  runInNewContext(SCRIPT, {
    window: globalThis,
    document: {
      readyState,
      currentScript: {
        dataset: dataset(
          bootSessionScriptProps({
            sessionUrl: sessionReadUrl(browserAuthBaseUrl()),
            acceptLanguage: "en",
          }),
        ),
      },
    },
    fetch: globalThis.fetch,
    AbortController,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  });
};

const runHandoffScript = () => {
  runInNewContext(HANDOFF_SCRIPT, { window: globalThis, URL, URLSearchParams });
};

const pendingRead = () => {
  const state = globalThis.stellaBootSession;
  return state?.status === "pending" ? state : undefined;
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

  test("the script inserted again on a client navigation sends nothing", async () => {
    runDocumentScript();
    await fetchSession();
    expect(sent).toHaveLength(1);

    runDocumentScript("complete");
    runDocumentScript("interactive");
    expect(sent).toHaveLength(1);
  });

  test("the script sends nothing once parsing has ended, even before any read", () => {
    runDocumentScript("interactive");

    expect(sent).toHaveLength(0);
    expect(globalThis.stellaBootSession).toBeUndefined();
  });

  test("a failed early read falls back to the session request", async () => {
    respond = async () => {
      respond = async () => await Promise.resolve(Response.json(SESSION));
      return await Promise.reject(new TypeError("Network unavailable"));
    };
    runDocumentScript();

    expect((await fetchSession())?.user.id).toBe(SESSION.user.id);
    expect(sent).toHaveLength(2);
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

  test("an auth mutation voids a session read waiting on the early response", async () => {
    let answerEarly: ((response: Response) => void) | undefined;
    respond = async () =>
      await new Promise<Response>((resolve) => {
        answerEarly = resolve;
      });
    runDocumentScript();

    // Taking the slot is synchronous; the read then waits on the response.
    const reading = takeBootPrefetch(sessionReadUrl(browserAuthBaseUrl()));
    discardBootPrefetch();
    answerEarly?.(Response.json(SESSION));

    expect(await reading).toBeNull();
  });

  test("an auth mutation before the script runs keeps it from sending", () => {
    discardBootPrefetch();
    runDocumentScript();

    expect(sent).toHaveLength(0);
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
